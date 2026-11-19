// Shelfwise — MV3 service worker.
// All chrome.* listeners are registered synchronously at top level so they
// survive service-worker restarts. Organize-all does NOT run here (it lives in
// the organize page) because the worker can be terminated at any time.

import {
  getSettings,
  listRecentSaves,
  updateRecentSave,
  removeRecentSave,
} from "./lib/storage.js";
import { smartSave } from "./lib/classifier.js";
import { moveBookmark, getFolderPaths } from "./lib/bookmarks.js";
import { extractFirstUrl, isHttpUrl, splitPath, joinPath } from "./lib/util.js";

const MENU_LINK = "smart-save-link";
const MENU_PAGE = "smart-save-page";
const MENU_SELECTION = "smart-save-selection";

const OFFSCREEN_PATH = "src/offscreen/offscreen.html";
const CLIPBOARD_TIMEOUT_MS = 5000;
const CONTEXT_MAX = 1000;
const NEW_PATH_MAX_DEPTH = 2;
const NEW_PATH_SEGMENT_MAX = 60;

const NOTIFY_SETTINGS_PREFIX = "sbm-settings-";
const NOTIFY_INFO_PREFIX = "sbm-info-";

const BADGE_COLORS = {
  busy: "#6366F1",
  ok: "#16A34A",
  error: "#DC2626",
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Error carrying an LLMError-like `kind` so callers can react uniformly. */
class SaveError extends Error {
  constructor(message, kind = "bad_response") {
    super(message);
    this.name = "SaveError";
    this.kind = kind;
  }
}

function errorKind(err) {
  return (err && typeof err.kind === "string" && err.kind) || "unknown";
}

function errorMessage(err) {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  return err.message || String(err);
}

/** JSON-serializable error response. */
function errorResponse(err) {
  return { ok: false, error: errorMessage(err), kind: errorKind(err) };
}

/**
 * Error response for content scripts (sender.tab set): never expose raw error
 * text (may contain provider error bodies) to a web page's process.
 */
function contentErrorResponse(res) {
  if (!res || res.ok !== false) return res;
  return { ok: false, kind: res.kind || "unknown", error: "Couldn't save this post" };
}

/** "host/path" fallback title for links whose title we don't know. */
function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return (host + path) || url;
  } catch {
    return url;
  }
}

function clampContext(text) {
  if (typeof text !== "string") return undefined;
  const t = text.trim();
  if (!t) return undefined;
  return t.length > CONTEXT_MAX ? t.slice(0, CONTEXT_MAX) : t;
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

let badgeTimer = null;
let activeJobs = 0;

async function setBadge(text, color) {
  try {
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ color: "#FFFFFF" });
    }
    await chrome.action.setBadgeText({ text });
  } catch {
    // Badge is cosmetic; never let it break a save.
  }
}

function badgeBusy() {
  activeJobs++;
  if (badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }
  setBadge("…", BADGE_COLORS.busy);
}

function badgeDone(success) {
  activeJobs = Math.max(0, activeJobs - 1);
  if (badgeTimer) clearTimeout(badgeTimer);
  setBadge(success ? "✓" : "!", success ? BADGE_COLORS.ok : BADGE_COLORS.error);
  badgeTimer = setTimeout(
    () => {
      badgeTimer = null;
      if (activeJobs > 0) setBadge("…", BADGE_COLORS.busy);
      else setBadge("");
    },
    success ? 2000 : 5000
  );
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

function iconUrl() {
  return chrome.runtime.getURL("icons/icon128.png");
}

async function notify(id, title, message) {
  try {
    await chrome.notifications.create(id, {
      type: "basic",
      iconUrl: iconUrl(),
      title,
      message: message || "",
      priority: 0,
    });
  } catch {
    // Notifications may be disabled at the OS level; ignore.
  }
}

async function notifySaved(save, settings) {
  if (!settings || settings.notify === false) return;
  const path = save.path || "Bookmarks bar";
  const title = save.duplicate ? "Already bookmarked" : "Bookmark saved";
  const message = save.duplicate ? `Already in ${path}` : `Saved to ${path}`;
  await notify(NOTIFY_INFO_PREFIX + Date.now(), title, message);
}

async function notifyError(err, settings) {
  const kind = errorKind(err);
  if (kind === "config" || kind === "auth") {
    // Always surface these: the user must act, regardless of notify setting.
    const message =
      kind === "auth"
        ? "Your API key was rejected. Click to open settings."
        : "Add your API key in settings to start. Click to open settings.";
    await notify(NOTIFY_SETTINGS_PREFIX + Date.now(), "Shelfwise needs setup", message);
    return;
  }
  if (settings && settings.notify === false) return;
  await notify(NOTIFY_INFO_PREFIX + Date.now(), "Smart save failed", errorMessage(err));
}

// ---------------------------------------------------------------------------
// Core save flow
// ---------------------------------------------------------------------------

/**
 * Smart-save a URL. Returns the RecentSave. Throws on failure.
 * Used by message handler (popup / X content script) and by commands / menus.
 */
async function performSave({ url, title, context }) {
  if (typeof url !== "string" || !isHttpUrl(url)) {
    throw new SaveError("Only http(s) links can be smart-saved.", "bad_response");
  }
  const settings = await getSettings();
  if (!settings.apiKey) {
    throw new SaveError("No API key configured. Add one in Shelfwise settings.", "config");
  }
  const cleanTitle = (typeof title === "string" && title.trim()) || titleFromUrl(url);
  const save = await smartSave({
    url,
    title: cleanTitle,
    context: clampContext(context),
    settings,
  });
  await recordCreatedFolderId(save);
  return { save, settings };
}

/**
 * Save with user-visible feedback (badge + notification). Never throws.
 * Returns a JSON-serializable response object.
 */
async function saveWithFeedback(payload) {
  badgeBusy();
  let settings = null;
  try {
    const result = await performSave(payload);
    settings = result.settings;
    badgeDone(true);
    await notifySaved(result.save, settings);
    return { ok: true, save: result.save };
  } catch (err) {
    badgeDone(false);
    if (!settings) {
      try {
        settings = await getSettings();
      } catch {
        settings = null;
      }
    }
    await notifyError(err, settings);
    return errorResponse(err);
  }
}

// ---------------------------------------------------------------------------
// Undo / move
// ---------------------------------------------------------------------------

async function getNode(id) {
  try {
    const nodes = await chrome.bookmarks.get(String(id));
    return nodes && nodes[0] ? nodes[0] : null;
  } catch {
    return null; // "Can't find bookmark for id."
  }
}

const ROOT_IDS = new Set(["0", "1", "2", "3"]);

/**
 * Remember WHICH folder a save created (by id), so undo never removes a
 * folder the extension did not create (e.g. after a Move or an organize run).
 * Called right after creation, when the bookmark's parent is that new folder.
 */
async function recordCreatedFolderId(save) {
  if (!save || save.duplicate || !save.bookmarkId) return;
  if (!save.createdFolder) {
    save.createdFolderId = null;
    return;
  }
  if (typeof save.createdFolderId === "string" && save.createdFolderId) return;
  try {
    const node = await getNode(save.bookmarkId);
    const parentId = node && node.parentId ? String(node.parentId) : null;
    save.createdFolderId = parentId && !ROOT_IDS.has(parentId) ? parentId : null;
    await updateRecentSave(String(save.bookmarkId), { createdFolderId: save.createdFolderId });
  } catch {
    // Without a recorded id, undo simply leaves the folder in place (safe).
  }
}

async function undoSave(bookmarkId) {
  if (bookmarkId === undefined || bookmarkId === null || bookmarkId === "") {
    throw new SaveError("Missing bookmarkId.", "bad_response");
  }
  const id = String(bookmarkId);
  const saves = await listRecentSaves();
  const entry = saves.find((s) => String(s.bookmarkId) === id);
  if (!entry) {
    // Not one of ours: never delete bookmarks we did not create.
    throw new SaveError("This bookmark wasn't created by Shelfwise.", "bad_response");
  }

  // Duplicates point at a pre-existing bookmark: only drop the list entry.
  if (!entry.duplicate) {
    const node = await getNode(id);
    if (node && node.url) {
      const parentId = node.parentId ? String(node.parentId) : null;
      await chrome.bookmarks.remove(id);
      // Only remove the folder if it is the exact folder this save created.
      const createdId = entry.createdFolderId ? String(entry.createdFolderId) : null;
      if (createdId && parentId === createdId && !ROOT_IDS.has(parentId)) {
        await removeFolderIfEmpty(parentId);
      }
    }
  }
  await removeRecentSave(id);
  return { ok: true };
}

/**
 * Remove the folder the save created, only if it is now empty. We only know
 * the bookmark's own folder was created by us, so ancestors are never touched
 * (they may be user folders that merely happen to be empty). Never removes
 * root or URL nodes; chrome.bookmarks.remove also refuses non-empty folders.
 */
async function removeFolderIfEmpty(folderId) {
  folderId = folderId ? String(folderId) : "";
  if (!folderId || ROOT_IDS.has(folderId)) return;
  const node = await getNode(folderId);
  if (!node || node.url) return;
  try {
    const children = await chrome.bookmarks.getChildren(folderId);
    if (children.length > 0) return;
    await chrome.bookmarks.remove(folderId);
  } catch {
    // Folder vanished or became non-empty; leave it alone.
  }
}

/**
 * Validate a MOVE_SAVE destination. Existing folder paths (as offered by the
 * popup via getFolderPaths) are accepted at any depth; a path that would
 * create folders is limited like classifier output: max 2 segments, each at
 * most 60 chars after whitespace collapse.
 */
async function validateMovePath(path) {
  if (typeof path !== "string" || !path.trim()) {
    throw new SaveError("Missing destination folder.", "bad_response");
  }
  const segments = splitPath(path).map((p) => p.replace(/s+/g, " ").trim()).filter(Boolean);
  if (!segments.length) throw new SaveError("Missing destination folder.", "bad_response");
  const clean = joinPath(segments);
  let existing = [];
  try {
    existing = await getFolderPaths();
  } catch {
    existing = [];
  }
  const lower = clean.toLowerCase();
  if (existing.some((p) => String(p).toLowerCase() === lower)) return clean;
  if (segments.length > NEW_PATH_MAX_DEPTH || segments.some((p) => p.length > NEW_PATH_SEGMENT_MAX)) {
    throw new SaveError(
      `New folders can be at most ${NEW_PATH_MAX_DEPTH} levels deep with names up to ${NEW_PATH_SEGMENT_MAX} characters.`,
      "bad_response"
    );
  }
  return clean;
}

async function moveSave(bookmarkId, path) {
  if (bookmarkId === undefined || bookmarkId === null || bookmarkId === "") {
    throw new SaveError("Missing bookmarkId.", "bad_response");
  }
  const id = String(bookmarkId);
  const saves = await listRecentSaves();
  const existing = saves.find((s) => String(s.bookmarkId) === id);
  if (!existing) {
    // The popup only offers Move for recent saves; refuse anything else.
    throw new SaveError("This bookmark isn't in your recent smart saves.", "bad_response");
  }
  const cleanPath = await validateMovePath(path);
  const node = await getNode(id);
  if (!node || !node.url) {
    throw new SaveError("That bookmark no longer exists.", "bad_response");
  }

  const res = await moveBookmark(id, cleanPath);
  const newParentId = res && res.parentId ? String(res.parentId) : null;
  const oldCreatedId = existing.createdFolderId ? String(existing.createdFolderId) : null;

  // The folder the original save created may now be empty: clean it up.
  if (oldCreatedId && oldCreatedId !== newParentId) {
    await removeFolderIfEmpty(oldCreatedId);
  }

  let createdFolderId = null;
  if (res && res.createdFolder && newParentId && !ROOT_IDS.has(newParentId)) {
    createdFolderId = newParentId;
  } else if (oldCreatedId && oldCreatedId === newParentId) {
    createdFolderId = oldCreatedId;
  }
  const patch = { path: cleanPath, createdFolder: !!createdFolderId, createdFolderId };
  await updateRecentSave(id, patch);
  return { ok: true, save: { ...existing, ...patch } };
}

// ---------------------------------------------------------------------------
// Clipboard via offscreen document
// ---------------------------------------------------------------------------

let clipboardWaiter = null; // { resolve, reject, timer }
let clipboardInFlight = null;

async function hasOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    return contexts.length > 0;
  }
  // Fallback for older Chrome: inspect matched clients.
  const all = await self.clients.matchAll();
  return all.some((c) => c.url === url);
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
  } catch {
    // Already closed.
  }
}

function settleClipboard(text, error) {
  const waiter = clipboardWaiter;
  if (!waiter) return;
  clipboardWaiter = null;
  clearTimeout(waiter.timer);
  if (error) waiter.reject(error);
  else waiter.resolve(text);
}

/** Read clipboard text through a fresh offscreen document. */
function readClipboard() {
  if (clipboardInFlight) return clipboardInFlight;
  clipboardInFlight = (async () => {
    // A stale document would not re-read on load, so start fresh.
    await closeOffscreenDocument();
    const textPromise = new Promise((resolve, reject) => {
      clipboardWaiter = {
        resolve,
        reject,
        timer: setTimeout(
          () => settleClipboard(null, new SaveError("Timed out reading the clipboard.", "bad_response")),
          CLIPBOARD_TIMEOUT_MS
        ),
      };
    });
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: [chrome.offscreen.Reason.CLIPBOARD],
        justification: "Read a link from the clipboard to smart-save it.",
      });
    } catch (err) {
      // Another create raced us; if a document exists it will still report.
      if (!(await hasOffscreenDocument())) {
        settleClipboard(null, new SaveError("Could not access the clipboard: " + errorMessage(err), "bad_response"));
      }
    }
    try {
      return await textPromise;
    } finally {
      await closeOffscreenDocument();
    }
  })().finally(() => {
    clipboardInFlight = null;
  });
  return clipboardInFlight;
}

async function saveFromClipboard() {
  let text;
  try {
    text = await readClipboard();
  } catch (err) {
    badgeBusy();
    badgeDone(false);
    await notifyError(err, await getSettings().catch(() => null));
    return;
  }
  const url = extractFirstUrl(text || "");
  if (!url) {
    badgeBusy();
    badgeDone(false);
    await notifyError(new SaveError("No link found on the clipboard."), await getSettings().catch(() => null));
    return;
  }
  // Use the rest of the clipboard text (if any) as context, never as title.
  const rest = (text || "").replace(url, "").trim();
  await saveWithFeedback({ url, title: titleFromUrl(url), context: rest || undefined });
}

// ---------------------------------------------------------------------------
// Active tab helper
// ---------------------------------------------------------------------------

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function saveActiveTab() {
  const tab = await getActiveTab();
  if (!tab || !tab.url) {
    badgeBusy();
    badgeDone(false);
    await notifyError(new SaveError("No active tab to save."), await getSettings().catch(() => null));
    return;
  }
  await saveWithFeedback({ url: tab.url, title: tab.title });
}

// ---------------------------------------------------------------------------
// Context menus (created on install/update; Chrome persists them)
// ---------------------------------------------------------------------------

function createContextMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({
      id: MENU_LINK,
      title: "Smart-save link",
      contexts: ["link"],
    });
    chrome.contextMenus.create({
      id: MENU_PAGE,
      title: "Smart-save this page",
      contexts: ["page"],
    });
    chrome.contextMenus.create({
      id: MENU_SELECTION,
      title: "Smart-save link in selection",
      contexts: ["selection"],
    });
    void chrome.runtime.lastError;
  });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  createContextMenus();
  if (details.reason === "install") {
    try {
      const settings = await getSettings();
      if (!settings.apiKey) await chrome.runtime.openOptionsPage();
    } catch {
      // Ignore: user can open options from the popup.
    }
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const tabUrl = (tab && tab.url) || info.pageUrl;
  const tabTitle = tab && tab.title;
  switch (info.menuItemId) {
    case MENU_LINK: {
      const url = info.linkUrl;
      const linkText = clampContext(info.selectionText);
      saveWithFeedback({
        url,
        title: linkText || titleFromUrl(url || ""),
        context: tabTitle ? `Linked from: ${tabTitle}` : undefined,
      });
      break;
    }
    case MENU_PAGE:
      saveWithFeedback({ url: tabUrl, title: tabTitle });
      break;
    case MENU_SELECTION: {
      const selection = info.selectionText || "";
      const found = extractFirstUrl(selection);
      if (found) {
        const rest = selection.replace(found, "").trim();
        saveWithFeedback({ url: found, title: titleFromUrl(found), context: rest || undefined });
      } else {
        saveWithFeedback({ url: tabUrl, title: tabTitle, context: selection });
      }
      break;
    }
    default:
      break;
  }
});

// ---------------------------------------------------------------------------
// Keyboard commands
// ---------------------------------------------------------------------------

chrome.commands.onCommand.addListener((command) => {
  if (command === "smart-save-tab") {
    saveActiveTab();
  } else if (command === "smart-save-clipboard") {
    saveFromClipboard();
  }
});

// ---------------------------------------------------------------------------
// Notifications click → open settings when needed
// ---------------------------------------------------------------------------

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId.startsWith(NOTIFY_SETTINGS_PREFIX)) {
    chrome.runtime.openOptionsPage();
  }
  chrome.notifications.clear(notificationId);
});

// ---------------------------------------------------------------------------
// Messaging
// ---------------------------------------------------------------------------

// Content scripts must never read chrome.storage.local (settings hold the API
// key). x.js gets the xButton flag via GET_X_BUTTON instead.
try {
  chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch?.(() => {});
} catch {
  /* older Chrome: ignore */
}

// Push xButton changes to open X/Twitter tabs. No "tabs"/host permission, so
// tabs.query cannot filter by URL; send to every tab and ignore rejections
// (only x.com/twitter.com tabs have a listener).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  const oldV = changes.settings.oldValue?.xButton !== false;
  const newV = changes.settings.newValue?.xButton !== false;
  if (oldV === newV) return;
  chrome.tabs.query({}, (tabs) => {
    void chrome.runtime.lastError;
    for (const t of tabs || []) {
      if (typeof t.id !== "number" || t.id < 0) continue;
      try {
        const p = chrome.tabs.sendMessage(t.id, { type: "X_BUTTON", value: newV });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        /* tab without a receiver */
      }
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only accept messages from this extension (popup, pages, content scripts,
  // offscreen document). External senders are not wired up at all.
  if (!message || typeof message !== "object" || !sender || sender.id !== chrome.runtime.id) {
    return false;
  }
  const extOrigin = chrome.runtime.getURL("");
  const senderUrl = typeof sender.url === "string" ? sender.url : "";
  // Extension pages (popup, options, organize tab, offscreen) have an
  // extension-origin URL; content scripts report the web page's URL.
  const fromExtensionPage = senderUrl.startsWith(extOrigin);
  const fromOffscreen = senderUrl.split("#")[0].split("?")[0] === chrome.runtime.getURL(OFFSCREEN_PATH);

  // Payload fields may be sent flat ({type, url, ...}) or nested under
  // `payload` ({type, payload: {url, ...}}); accept both shapes.
  const msg =
    message.payload && typeof message.payload === "object"
      ? { ...message.payload, type: message.type }
      : message;

  switch (msg.type) {
    case "SMART_SAVE": {
      const { url, title, context } = msg;
      saveWithFeedback({ url, title, context }).then((res) =>
        sendResponse(sender.tab && !fromExtensionPage ? contentErrorResponse(res) : res)
      );
      return true;
    }
    case "GET_X_BUTTON": {
      getSettings()
        .then((s) => sendResponse({ ok: true, xButton: s?.xButton !== false }))
        .catch(() => sendResponse({ ok: true, xButton: true }));
      return true;
    }
    case "UNDO_SAVE": {
      if (!fromExtensionPage) return false;
      undoSave(msg.bookmarkId)
        .then(sendResponse)
        .catch((err) => sendResponse(errorResponse(err)));
      return true;
    }
    case "MOVE_SAVE": {
      if (!fromExtensionPage) return false;
      moveSave(msg.bookmarkId, msg.path)
        .then(sendResponse)
        .catch((err) => sendResponse(errorResponse(err)));
      return true;
    }
    case "GET_RECENT": {
      if (!fromExtensionPage) return false;
      listRecentSaves()
        .then((saves) => sendResponse({ ok: true, saves: saves || [] }))
        .catch((err) => sendResponse(errorResponse(err)));
      return true;
    }
    case "CLIPBOARD_TEXT": {
      if (!fromOffscreen) return false;
      if (typeof msg.error === "string" && !msg.text) {
        settleClipboard(null, new SaveError("Could not read the clipboard: " + msg.error, "bad_response"));
      } else {
        settleClipboard(typeof msg.text === "string" ? msg.text : "");
      }
      return false;
    }
    default:
      return false;
  }
});
