// Shelfwise — popup.
// All user/LLM-derived strings are rendered with textContent only.

import { getSettings } from "../lib/storage.js";
import { getFolderPaths } from "../lib/bookmarks.js";
import { truncate, isHttpUrl } from "../lib/util.js";

const INBOX_PATH = "Inbox (unsorted)";
const ORGANIZE_URL = "src/ui/organize.html";

const $ = (id) => document.getElementById(id);

const els = {
  openOptions: $("open-options"),
  noKey: $("no-key"),
  addKey: $("add-key"),
  saveTab: $("save-tab"),
  tabInfo: $("tab-info"),
  result: $("save-result"),
  resultPrefix: $("result-prefix"),
  resultPath: $("result-path"),
  resultNote: $("result-note"),
  resultUndo: $("result-undo"),
  resultMove: $("result-move"),
  resultMoveSlot: $("result-move-slot"),
  saveError: $("save-error"),
  saveErrorText: $("save-error-text"),
  saveErrorSettings: $("save-error-settings"),
  organize: $("organize"),
  recentList: $("recent-list"),
  recentEmpty: $("recent-empty"),
  recentError: $("recent-error"),
  recentLoading: $("recent-loading"),
  shortcuts: $("shortcuts"),
  recentTemplate: $("recent-item-template"),
};

const state = {
  settings: null,
  hasKey: false,
  tab: null,
  lastSave: null,
  folderPathsPromise: null,
};

// ---------------------------------------------------------------- messaging

/**
 * Send a message to the background service worker.
 * The payload fields are spread at the top level AND mirrored under `payload`
 * so either handler convention ({type, ...fields} or {type, payload}) works.
 */
async function send(type, payload = {}) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type, ...payload, payload });
  } catch (err) {
    throw normalizeError(err, "Couldn't reach the extension background. Try reopening the popup.");
  }
  if (!response) {
    throw normalizeError(null, "No response from the extension background.");
  }
  if (response.ok === false) {
    // background returns { ok:false, error: <string>, kind } — keep the kind.
    const e = normalizeError(response.error ?? response);
    if (!e.kind && typeof response.kind === "string" && response.kind !== "unknown") {
      e.kind = response.kind;
    }
    throw e;
  }
  return response;
}

function normalizeError(err, fallback = "Something went wrong.") {
  if (!err) return { message: fallback, kind: undefined };
  if (typeof err === "string") return { message: err, kind: undefined };
  const message = typeof err.message === "string" && err.message ? err.message
    : typeof err.error === "string" && err.error ? err.error
    : fallback;
  return { message, kind: err.kind };
}

function friendlyError(err) {
  const { message, kind } = err || {};
  switch (kind) {
    case "auth":
      return "Your API key was rejected. Check it in settings.";
    case "config":
      return message || "Finish setting up your provider in settings.";
    case "rate_limit":
      // Daily/plan quota errors carry an actionable message (switch provider, try tomorrow).
      if (message && /limit reached/i.test(message)) return String(message).split(" — Details:")[0];
      return "The provider is rate-limiting requests. Try again in a moment.";
    case "refusal":
      return "The model declined to classify this link.";
    case "network":
      return "Couldn't reach the provider. Check your connection and try again.";
    case "bad_response":
      // Background SaveErrors (e.g. "That bookmark no longer exists.") also use
      // this kind, so prefer a concrete message when there is one.
      return message || "The model returned an unexpected response. Try again.";
    default:
      return message || "Something went wrong.";
  }
}

// ---------------------------------------------------------------- helpers

function setBusy(button, busy, label) {
  button.disabled = busy;
  button.classList.toggle("is-busy", busy);
  button.setAttribute("aria-busy", busy ? "true" : "false");
  const spinner = button.querySelector(".spinner");
  if (spinner) spinner.hidden = !busy;
  const labelEl = button.querySelector(".btn-label");
  if (labelEl && label) labelEl.textContent = label;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });

function timeAgo(ms) {
  if (!Number.isFinite(ms)) return "";
  const diff = (ms - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), "day");
  return new Date(ms).toLocaleDateString();
}

function openOptions() {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/ui/options.html") });
  }
  window.close();
}

function openUrl(url) {
  if (!isHttpUrl(url)) return;
  chrome.tabs.create({ url });
}

function getFolderPathsCached() {
  if (!state.folderPathsPromise) {
    state.folderPathsPromise = getFolderPaths().catch((err) => {
      state.folderPathsPromise = null;
      throw err;
    });
  }
  return state.folderPathsPromise;
}

function invalidateFolders() {
  state.folderPathsPromise = null;
}

// ---------------------------------------------------------------- move control

/**
 * Build an inline "move to folder" control inside `slot`.
 * onMoved(save) is called with the updated RecentSave.
 */
async function openMoveControl(slot, save, onMoved) {
  if (slot.firstChild) {
    slot.replaceChildren();
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "move-control";

  const select = document.createElement("select");
  select.className = "select select-sm";
  select.setAttribute("aria-label", "Move to folder");
  select.disabled = true;
  const loadingOpt = document.createElement("option");
  loadingOpt.textContent = "Loading folders…";
  select.append(loadingOpt);

  const spinner = document.createElement("span");
  spinner.className = "spinner";
  spinner.hidden = true;

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn btn-ghost btn-sm";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", () => slot.replaceChildren());

  wrap.append(select, spinner, cancel);
  const errorEl = document.createElement("p");
  errorEl.className = "move-error";
  errorEl.hidden = true;
  slot.replaceChildren(wrap, errorEl);

  let paths;
  try {
    paths = await getFolderPathsCached();
  } catch {
    errorEl.textContent = "Couldn't load your folders.";
    errorEl.hidden = false;
    loadingOpt.textContent = "Unavailable";
    return;
  }

  const unique = new Set(paths);
  unique.add(INBOX_PATH);
  if (save.path) unique.add(save.path);
  const sorted = [...unique].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose a folder…";
  placeholder.disabled = true;
  select.append(placeholder);
  for (const p of sorted) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = p === save.path ? `${p}  (current)` : p;
    if (p === save.path) opt.disabled = true;
    select.append(opt);
  }
  select.value = "";
  select.disabled = false;
  select.focus();

  select.addEventListener("change", async () => {
    const path = select.value;
    if (!path || path === save.path) return;
    select.disabled = true;
    cancel.disabled = true;
    spinner.hidden = false;
    errorEl.hidden = true;
    try {
      const res = await send("MOVE_SAVE", { bookmarkId: save.bookmarkId, path });
      const updated = { ...save, ...(res.save || {}), path: (res.save && res.save.path) || path };
      invalidateFolders();
      slot.replaceChildren();
      onMoved(updated);
    } catch (err) {
      errorEl.textContent = friendlyError(err);
      errorEl.hidden = false;
      select.disabled = false;
      cancel.disabled = false;
      spinner.hidden = true;
    }
  });
}

// ---------------------------------------------------------------- save result

function showError(err) {
  els.saveErrorText.textContent = friendlyError(err);
  els.saveErrorSettings.hidden = !(err && (err.kind === "auth" || err.kind === "config"));
  els.saveError.hidden = false;
}

function hideError() {
  els.saveError.hidden = true;
}

function renderResult(save) {
  state.lastSave = save;
  const r = els.result;
  r.classList.remove("is-warning", "is-undone");
  els.resultMoveSlot.replaceChildren();

  if (!save) {
    r.hidden = true;
    return;
  }

  const path = save.path || INBOX_PATH;
  els.resultPath.textContent = path;
  els.resultPath.title = path;
  els.resultPath.hidden = false;

  const notes = [];
  if (save.duplicate) {
    els.resultPrefix.textContent = "Already saved in";
  } else {
    els.resultPrefix.textContent = "Saved to";
    if (save.createdFolder) notes.push("Created a new folder.");
  }
  if (path === INBOX_PATH && !save.duplicate) {
    r.classList.add("is-warning");
    notes.push("Not confident enough to pick a folder — use Move to file it.");
  }
  els.resultNote.textContent = notes.join(" ");
  els.resultNote.hidden = notes.length === 0;

  // Undo would remove a pre-existing bookmark, so hide it for duplicates.
  els.resultUndo.hidden = !!save.duplicate;
  els.resultUndo.disabled = false;
  els.resultMove.hidden = false;
  els.resultMove.disabled = false;
  r.hidden = false;
}

function renderUndone() {
  const r = els.result;
  r.classList.remove("is-warning");
  r.classList.add("is-undone");
  els.resultPrefix.textContent = "Save undone.";
  els.resultPath.hidden = true;
  els.resultNote.hidden = true;
  els.resultUndo.hidden = true;
  els.resultMove.hidden = true;
  els.resultMoveSlot.replaceChildren();
  state.lastSave = null;
}

async function onSaveTab() {
  hideError();
  const tab = state.tab;
  if (!tab || !isHttpUrl(tab.url)) {
    showError({ message: "This page can't be bookmarked. Open a regular web page first." });
    return;
  }
  if (!state.hasKey) {
    showError({ kind: "config", message: "Add your API key in settings first." });
    return;
  }

  setBusy(els.saveTab, true, "Saving…");
  els.result.hidden = true;
  try {
    const res = await send("SMART_SAVE", { url: tab.url, title: tab.title || tab.url });
    invalidateFolders();
    renderResult(res.save);
    loadRecent();
  } catch (err) {
    showError(err);
  } finally {
    setBusy(els.saveTab, false, "Smart-save this tab");
    if (!isHttpUrl(tab.url)) els.saveTab.disabled = true;
  }
}

async function onUndoResult() {
  const save = state.lastSave;
  if (!save) return;
  els.resultUndo.disabled = true;
  els.resultMove.disabled = true;
  try {
    await send("UNDO_SAVE", { bookmarkId: save.bookmarkId });
    invalidateFolders();
    renderUndone();
    loadRecent();
  } catch (err) {
    els.resultUndo.disabled = false;
    els.resultMove.disabled = false;
    showError(err);
  }
}

function onMoveResult() {
  const save = state.lastSave;
  if (!save) return;
  openMoveControl(els.resultMoveSlot, save, (updated) => {
    renderResult(updated);
    loadRecent();
  });
}

// ---------------------------------------------------------------- recent saves

let recentSeq = 0;

async function loadRecent() {
  const seq = ++recentSeq;
  els.recentLoading.hidden = false;
  els.recentError.hidden = true;
  try {
    const res = await send("GET_RECENT");
    if (seq !== recentSeq) return;
    renderRecent(Array.isArray(res.saves) ? res.saves : []);
  } catch (err) {
    if (seq !== recentSeq) return;
    els.recentList.replaceChildren();
    els.recentEmpty.hidden = true;
    els.recentError.textContent = `Couldn't load recent saves: ${friendlyError(err)}`;
    els.recentError.hidden = false;
  } finally {
    if (seq === recentSeq) els.recentLoading.hidden = true;
  }
}

function renderRecent(saves) {
  // Don't clobber a list row whose move control is open.
  if (els.recentList.querySelector(".recent-move-slot select:focus")) return;
  const frag = document.createDocumentFragment();
  for (const save of saves) frag.append(renderRecentItem(save));
  els.recentList.replaceChildren(frag);
  els.recentEmpty.hidden = saves.length > 0;
}

function renderRecentItem(save) {
  const node = els.recentTemplate.content.firstElementChild.cloneNode(true);
  const titleBtn = node.querySelector(".recent-title");
  const pathEl = node.querySelector(".recent-path");
  const newEl = node.querySelector(".recent-new");
  const timeEl = node.querySelector(".recent-time");
  const undoBtn = node.querySelector(".recent-undo");
  const moveBtn = node.querySelector(".recent-move");
  const slot = node.querySelector(".recent-move-slot");

  const fill = (s) => {
    const title = s.title || s.url || "Untitled";
    titleBtn.textContent = truncate(title, 70);
    titleBtn.title = `${title}\n${s.url || ""}`.trim();
    const path = s.path || INBOX_PATH;
    pathEl.textContent = path;
    pathEl.title = path;
    pathEl.classList.toggle("badge-warning", path === INBOX_PATH);
    pathEl.classList.toggle("badge-accent", path !== INBOX_PATH);
    newEl.hidden = !s.createdFolder;
    timeEl.textContent = timeAgo(s.at);
    if (Number.isFinite(s.at)) timeEl.title = new Date(s.at).toLocaleString();
  };
  fill(save);

  titleBtn.addEventListener("click", () => openUrl(save.url));

  undoBtn.addEventListener("click", async () => {
    node.classList.add("is-busy");
    undoBtn.disabled = true;
    moveBtn.disabled = true;
    try {
      await send("UNDO_SAVE", { bookmarkId: save.bookmarkId });
      invalidateFolders();
      if (state.lastSave && state.lastSave.bookmarkId === save.bookmarkId) renderUndone();
      node.remove();
      els.recentEmpty.hidden = els.recentList.children.length > 0;
    } catch (err) {
      node.classList.remove("is-busy");
      undoBtn.disabled = false;
      moveBtn.disabled = false;
      showError(err);
    }
  });

  moveBtn.addEventListener("click", () => {
    openMoveControl(slot, save, (updated) => {
      Object.assign(save, updated);
      fill(save);
      if (state.lastSave && state.lastSave.bookmarkId === save.bookmarkId) renderResult(save);
    });
  });

  return node;
}

// ---------------------------------------------------------------- shortcuts footer

const SHORTCUT_LABELS = {
  _execute_action: "Open popup",
  "smart-save-tab": "Save tab",
  "smart-save-clipboard": "Save clipboard link",
};
const SHORTCUT_ORDER = ["smart-save-tab", "smart-save-clipboard", "_execute_action"];
const SHORTCUT_DEFAULTS = {
  "smart-save-tab": "Alt+Shift+S",
  "smart-save-clipboard": "Alt+Shift+V",
  _execute_action: "Alt+Shift+B",
};

async function renderShortcuts() {
  let commands = [];
  try {
    commands = chrome.commands && chrome.commands.getAll ? await chrome.commands.getAll() : [];
  } catch {
    commands = [];
  }
  const byName = new Map(commands.map((c) => [c.name, c]));
  const frag = document.createDocumentFragment();
  for (const name of SHORTCUT_ORDER) {
    const cmd = byName.get(name);
    const shortcut = cmd ? cmd.shortcut : SHORTCUT_DEFAULTS[name];
    const li = document.createElement("li");
    const keyEl = document.createElement("span");
    if (shortcut) {
      keyEl.className = "kbd";
      keyEl.textContent = shortcut;
    } else {
      keyEl.className = "unset";
      keyEl.textContent = "not set";
    }
    const label = document.createElement("span");
    label.textContent = SHORTCUT_LABELS[name];
    li.append(keyEl, label);
    frag.append(li);
  }
  els.shortcuts.replaceChildren(frag);
}

// ---------------------------------------------------------------- init

async function loadSettings() {
  try {
    state.settings = await getSettings();
  } catch {
    state.settings = null;
  }
  state.hasKey = !!(state.settings && typeof state.settings.apiKey === "string" && state.settings.apiKey.trim());
  els.noKey.hidden = state.hasKey;
  els.saveTab.classList.toggle("btn-primary", state.hasKey);
}

async function loadTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    state.tab = tab || null;
  } catch {
    state.tab = null;
  }
  const url = state.tab && state.tab.url;
  if (isHttpUrl(url)) {
    els.tabInfo.textContent = hostOf(url);
    els.tabInfo.title = state.tab.title || url;
    els.saveTab.disabled = false;
  } else {
    els.tabInfo.textContent = "This page can't be bookmarked.";
    els.saveTab.disabled = true;
  }
}

function bindEvents() {
  els.openOptions.addEventListener("click", openOptions);
  els.addKey.addEventListener("click", openOptions);
  els.saveErrorSettings.addEventListener("click", openOptions);
  els.saveTab.addEventListener("click", onSaveTab);
  els.resultUndo.addEventListener("click", onUndoResult);
  els.resultMove.addEventListener("click", onMoveResult);
  els.organize.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL(ORGANIZE_URL) });
    window.close();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.settings) loadSettings();
    if (changes.recentSaves) loadRecent();
  });
}

bindEvents();
renderShortcuts();
loadSettings();
loadTab();
loadRecent();
