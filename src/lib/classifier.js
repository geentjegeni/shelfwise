// Classify ONE link into the existing bookmark-bar tree (or a new folder) and
// smart-save it. See SPEC §4.6.

import { completeJSON } from "./llm.js";
import { CLASSIFY_SCHEMA, classifyPrompt } from "./prompts.js";
import { BAR_ID, OTHER_ID, MOBILE_ID, getFolderPaths, createBookmark } from "./bookmarks.js";
import { getSettings, addRecentSave } from "./storage.js";
import { truncate, isHttpUrl, splitPath, joinPath } from "./util.js";

const INBOX = "Inbox (unsorted)";
const MAX_DEPTH = 2;
const MAX_CONTEXT = 1000;
const MAX_SEGMENT_LENGTH = 60;
const MAX_REASON = 500;

/**
 * Ask the model where a single link belongs.
 * @param {object} opts
 * @param {{id?:string,title:string,url:string}} opts.link
 * @param {string} [opts.context]  untrusted extra text (tweet, selection); capped at 1000 chars
 * @param {object} [opts.settings]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{path:string,isNew:boolean,confidence:number,reason:string}>}
 */
export async function classifyLink({ link, context, settings, signal } = {}) {
  settings = settings || (await getSettings());
  if (!link || typeof link.url !== "string" || !link.url) {
    throw new Error("classifyLink: link.url is required");
  }
  const cleanLink = {
    id: link.id != null ? String(link.id) : "new",
    title: typeof link.title === "string" ? link.title : "",
    url: link.url,
  };

  const existingFolders = await getFolderPaths(BAR_ID);
  const existingMap = new Map(); // lower -> canonical
  for (const f of existingFolders || []) {
    if (typeof f === "string" && f) existingMap.set(f.toLowerCase(), f);
  }
  const allowNew = settings.autoCreateFolders !== false;
  const ctx = typeof context === "string" && context.trim() ? truncate(context.trim(), MAX_CONTEXT) : "";

  const { system, user } = classifyPrompt(cleanLink, existingFolders, {
    allowNew,
    context: ctx || undefined,
  });
  const raw = await completeJSON({
    system,
    user,
    schema: CLASSIFY_SCHEMA,
    maxTokens: 4000,
    settings,
    signal,
  });

  let confidence = Number(raw?.confidence);
  if (!Number.isFinite(confidence)) confidence = 0;
  // Some models answer on a 0..100 scale.
  if (confidence > 1 && confidence <= 100) confidence = confidence / 100;
  confidence = Math.min(1, Math.max(0, confidence));

  let reason = typeof raw?.reason === "string" ? raw.reason.trim() : "";
  const suggested = normalizePath(raw?.path);
  let path = suggested;
  const notes = [];

  if (!path) {
    path = INBOX;
    notes.push("model returned no folder");
  } else {
    const segs = splitSegments(path);
    if (segs.length > MAX_DEPTH) path = joinSegments(segs.slice(0, MAX_DEPTH));
    const existing = existingMap.get(path.toLowerCase());
    if (existing) {
      path = existing;
    } else if (!allowNew) {
      notes.push(`suggested new folder "${suggested}" but auto-create is off`);
      path = INBOX;
    }
  }

  const threshold = Number.isFinite(Number(settings.confidenceThreshold))
    ? Number(settings.confidenceThreshold)
    : 0.6;
  if (path !== INBOX && confidence < threshold) {
    notes.push(`low confidence (${confidence.toFixed(2)}); suggested "${path}"`);
    path = INBOX;
  }

  if (notes.length) reason = `${capitalize(notes.join("; "))}.${reason ? " " + reason : ""}`;
  reason = truncate(reason, MAX_REASON);

  const isNew = !existingMap.has(path.toLowerCase());
  return { path, isNew, confidence, reason };
}

/**
 * Classify + create bookmark + record recent save.
 * If the URL is already bookmarked, nothing is created and the existing
 * bookmark is returned as a RecentSave with `duplicate: true` (not added to
 * the recent-saves list, so "Undo" can never delete a pre-existing bookmark).
 * @returns {Promise<object>} RecentSave
 */
export async function smartSave({ url, title, context, settings } = {}) {
  settings = settings || (await getSettings());
  url = typeof url === "string" ? url.trim() : "";
  if (!isHttpUrl(url)) throw new Error("Only http(s) links can be saved");

  const cleanTitle = (typeof title === "string" && title.trim()) ? title.trim() : fallbackTitle(url);

  const duplicate = await findExisting(url);
  if (duplicate) {
    return {
      bookmarkId: duplicate.id,
      title: duplicate.title || cleanTitle,
      url: duplicate.url,
      path: await pathOf(duplicate.parentId),
      createdFolder: false,
      confidence: 1,
      at: Date.now(),
      duplicate: true,
    };
  }

  const cls = await classifyLink({ link: { title: cleanTitle, url }, context, settings });
  const created = await createBookmark({ title: cleanTitle, url, path: cls.path });

  const save = {
    bookmarkId: String(created.id),
    title: cleanTitle,
    url,
    path: cls.path,
    createdFolder: !!created.createdFolder,
    createdFolderId: created.createdFolder && created.parentId ? String(created.parentId) : null,
    confidence: cls.confidence,
    at: Date.now(),
  };
  await addRecentSave(save);
  return save;
}

/* ---------------------------- helpers ----------------------------- */

async function findExisting(url) {
  let results = [];
  try {
    results = await chrome.bookmarks.search({ url });
  } catch {
    return null; // e.g. url rejected by search; treat as not bookmarked
  }
  return (results || []).find((n) => n && n.url === url) || (results || []).find((n) => n && n.url) || null;
}

/** Folder path for a folder id, relative to its root ("Other/…", "Mobile/…" prefixes). */
async function pathOf(folderId) {
  const parts = [];
  let id = folderId;
  let guard = 0;
  while (id && guard++ < 64) {
    if (id === BAR_ID) return joinSegments(parts.reverse());
    if (id === OTHER_ID) return joinSegments(["Other", ...parts.reverse()]);
    if (id === MOBILE_ID) return joinSegments(["Mobile", ...parts.reverse()]);
    if (id === "0") break;
    let node;
    try {
      [node] = await chrome.bookmarks.get(id);
    } catch {
      break;
    }
    if (!node) break;
    parts.push(String(node.title || "").replace(/\//g, "∕"));
    id = node.parentId;
  }
  return joinSegments(parts.reverse());
}

function fallbackTitle(url) {
  try {
    const u = new URL(url);
    const p = u.pathname === "/" ? "" : u.pathname;
    return truncate(u.host + p, 200);
  } catch {
    return url;
  }
}

function normalizePath(raw) {
  if (typeof raw !== "string") return "";
  let segs = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.replace(/\s+/g, " ").trim().slice(0, MAX_SEGMENT_LENGTH).trim())
    .filter(Boolean);
  if (segs.length > 1 && /^(bookmarks? bar|bookmarks)$/i.test(segs[0])) segs = segs.slice(1);
  return segs.join("/");
}

function splitSegments(path) {
  const parts = splitPath(String(path ?? ""));
  return (Array.isArray(parts) ? parts : []).map((s) => String(s).trim()).filter(Boolean);
}

function joinSegments(parts) {
  return joinPath(parts);
}

function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
