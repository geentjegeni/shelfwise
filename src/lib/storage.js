// Persistence layer (SPEC §4.1). Everything lives in chrome.storage.local —
// never sync storage — so the API key never leaves this browser profile.
// Nothing in this module logs settings or keys.

const KEY_SETTINGS = "settings";
const KEY_SNAPSHOTS = "snapshots";
const KEY_RECENT = "recentSaves";
const KEY_MODEL_CACHE = "modelCache";

const MAX_SNAPSHOTS = 5;
const MAX_RECENT = 20;

import { PROVIDERS, DEFAULT_PROVIDER, isProvider, providerForBaseUrl, migrateModel } from "./providers.js";

export const DEFAULT_SETTINGS = Object.freeze({
  provider: DEFAULT_PROVIDER,
  apiKey: "",
  apiKeys: Object.freeze({}), // remembered key per provider, so switching doesn't lose keys
  model: PROVIDERS[DEFAULT_PROVIDER].defaultModel,
  baseUrl: "", // only used by the "custom" provider
  autoCreateFolders: true,
  confidenceThreshold: 0.6,
  notify: true,
  xButton: true,
});

// ---------------------------------------------------------------------------
// Low-level helpers

function area() {
  const local = globalThis.chrome?.storage?.local;
  if (!local) throw new Error("chrome.storage.local is not available");
  return local;
}

async function read(key, fallback) {
  const result = await area().get(key);
  const value = result ? result[key] : undefined;
  return value === undefined ? fallback : value;
}

async function write(key, value) {
  await area().set({ [key]: value });
}

// Serialize read-modify-write cycles per key within this JS context so that
// concurrent calls (e.g. two quick smart-saves) don't clobber each other.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Settings

function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(isPlainObject(raw) ? raw : {}) };

  // Migrate pre-0.2 settings: Anthropic was removed; old "openai" + custom base URL → matching preset.
  if (s.provider === "anthropic") {
    s.provider = DEFAULT_SETTINGS.provider;
    s.apiKey = "";
    s.model = "";
  } else if (s.provider === "openai" && typeof s.baseUrl === "string" && s.baseUrl.trim()) {
    s.provider = providerForBaseUrl(s.baseUrl);
  }
  if (!isProvider(s.provider)) s.provider = DEFAULT_SETTINGS.provider;

  s.apiKey = typeof s.apiKey === "string" ? s.apiKey.trim() : "";
  const keys = {};
  if (isPlainObject(s.apiKeys)) {
    for (const [k, v] of Object.entries(s.apiKeys)) {
      if (isProvider(k) && typeof v === "string" && v.trim()) keys[k] = v.trim();
    }
  }
  if (s.apiKey) keys[s.provider] = s.apiKey;
  else if (keys[s.provider]) s.apiKey = keys[s.provider];
  s.apiKeys = keys;

  s.model =
    typeof s.model === "string" && s.model.trim()
      ? s.model.trim()
      : PROVIDERS[s.provider].defaultModel;
  s.model = migrateModel(s.provider, s.model); // retired/renamed ids → current replacement
  s.baseUrl =
    s.provider === "custom" && typeof s.baseUrl === "string"
      ? s.baseUrl.trim().replace(/\/+$/, "")
      : "";

  const t = Number(s.confidenceThreshold);
  s.confidenceThreshold = Number.isFinite(t)
    ? Math.min(1, Math.max(0, t))
    : DEFAULT_SETTINGS.confidenceThreshold;

  for (const k of ["autoCreateFolders", "notify", "xButton"]) {
    s[k] = typeof s[k] === "boolean" ? s[k] : DEFAULT_SETTINGS[k];
  }
  return s;
}

/** Stored settings merged with DEFAULT_SETTINGS (and sanitized). */
export async function getSettings() {
  const raw = await read(KEY_SETTINGS, {});
  return normalizeSettings(raw);
}

/**
 * Merge `partial` into the stored settings, persist, and return the full
 * (normalized) settings object.
 */
export async function saveSettings(partial) {
  return withLock(KEY_SETTINGS, async () => {
    const current = await read(KEY_SETTINGS, {});
    // Normalize first so legacy shapes (e.g. old "openai"+groq baseUrl) compare correctly.
    const cur = normalizeSettings(isPlainObject(current) ? current : {});
    const part = isPlainObject(partial) ? { ...partial } : {};
    // Switching provider without an explicit key: use that provider's remembered
    // key (never carry the old provider's key over to a different service).
    if ("provider" in part && part.provider !== cur.provider && !("apiKey" in part)) {
      const keys = isPlainObject(cur.apiKeys) ? cur.apiKeys : {};
      part.apiKey = typeof keys[part.provider] === "string" ? keys[part.provider] : "";
      if (!("model" in part)) part.model = "";
    }
    if ("apiKey" in part && !String(part.apiKey || "").trim()) {
      // Explicitly cleared: forget the remembered key for that provider too.
      const prov = part.provider || cur.provider;
      const keys = isPlainObject(cur.apiKeys) ? { ...cur.apiKeys } : {};
      delete keys[prov];
      part.apiKeys = { ...keys, ...(isPlainObject(part.apiKeys) ? part.apiKeys : {}) };
      delete part.apiKeys[prov];
    }
    const merged = normalizeSettings({ ...cur, ...part });
    await write(KEY_SETTINGS, merged);
    return { ...merged };
  });
}

// ---------------------------------------------------------------------------
// Snapshots

function countLinks(nodes) {
  let n = 0;
  const stack = Array.isArray(nodes) ? [...nodes] : [];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (typeof node.url === "string" && node.url) n++;
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return n;
}

async function readSnapshots() {
  const list = await read(KEY_SNAPSHOTS, []);
  return Array.isArray(list) ? list.filter(isPlainObject) : [];
}

/**
 * Store a Snapshot. Keeps only the newest MAX_SNAPSHOTS (by createdAt).
 * Returns the stored snapshot's summary {id, createdAt, label, count}.
 */
export async function addSnapshot(snapshot) {
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tree)) {
    throw new TypeError("addSnapshot: snapshot with a tree array is required");
  }
  const createdAt = Number.isFinite(snapshot.createdAt) ? snapshot.createdAt : Date.now();
  const entry = {
    ...snapshot,
    id: typeof snapshot.id === "string" && snapshot.id ? snapshot.id : `snap-${createdAt}`,
    createdAt,
    label: typeof snapshot.label === "string" ? snapshot.label : "",
    tree: clone(snapshot.tree),
  };

  return withLock(KEY_SNAPSHOTS, async () => {
    const list = (await readSnapshots()).filter((s) => s.id !== entry.id);
    list.push(entry);
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    await write(KEY_SNAPSHOTS, list.slice(0, MAX_SNAPSHOTS));
    return {
      id: entry.id,
      createdAt: entry.createdAt,
      label: entry.label,
      count: countLinks(entry.tree),
    };
  });
}

/** Snapshot summaries, newest first, WITHOUT the tree. count = number of links. */
export async function listSnapshots() {
  const list = await readSnapshots();
  return list
    .slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map((s) => ({
      id: s.id,
      createdAt: s.createdAt,
      label: s.label || "",
      count: countLinks(s.tree),
    }));
}

/** Full snapshot (with tree) by id, or null if not found. */
export async function getSnapshot(id) {
  const list = await readSnapshots();
  const found = list.find((s) => s.id === id);
  return found ? clone(found) : null;
}

// ---------------------------------------------------------------------------
// Recent saves

async function readRecent() {
  const list = await read(KEY_RECENT, []);
  return Array.isArray(list) ? list.filter(isPlainObject) : [];
}

/**
 * Prepend a RecentSave (newest first, max 20). An existing entry with the
 * same bookmarkId is replaced. Returns the stored entry.
 */
export async function addRecentSave(save) {
  if (!isPlainObject(save) || save.bookmarkId == null || save.bookmarkId === "") {
    throw new TypeError("addRecentSave: save.bookmarkId is required");
  }
  const entry = {
    ...save,
    bookmarkId: String(save.bookmarkId),
    at: Number.isFinite(save.at) ? save.at : Date.now(),
  };
  return withLock(KEY_RECENT, async () => {
    const list = (await readRecent()).filter((s) => String(s.bookmarkId) !== entry.bookmarkId);
    list.unshift(entry);
    await write(KEY_RECENT, list.slice(0, MAX_RECENT));
    return { ...entry };
  });
}

/** RecentSave[] newest first. */
export async function listRecentSaves() {
  return readRecent();
}

/**
 * Shallow-merge `patch` into the entry with `bookmarkId` (keeps its position).
 * Returns the updated entry, or null if not found.
 */
export async function updateRecentSave(bookmarkId, patch) {
  const id = String(bookmarkId);
  return withLock(KEY_RECENT, async () => {
    const list = await readRecent();
    const idx = list.findIndex((s) => String(s.bookmarkId) === id);
    if (idx === -1) return null;
    const updated = { ...list[idx], ...(isPlainObject(patch) ? patch : {}), bookmarkId: id };
    list[idx] = updated;
    await write(KEY_RECENT, list);
    return { ...updated };
  });
}

/** Remove the entry with `bookmarkId`. Returns true if something was removed. */
export async function removeRecentSave(bookmarkId) {
  const id = String(bookmarkId);
  return withLock(KEY_RECENT, async () => {
    const list = await readRecent();
    const next = list.filter((s) => String(s.bookmarkId) !== id);
    if (next.length === list.length) return false;
    await write(KEY_RECENT, next);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Live model lists ("Refresh models"), per provider

/** {[provider]: {at:number, models:[{id,label,free}]}} */
export async function getModelCache() {
  const v = await read(KEY_MODEL_CACHE, {});
  return isPlainObject(v) ? clone(v) : {};
}

export async function saveModelCache(provider, models, { baseUrl } = {}) {
  if (!isProvider(provider)) throw new Error(`Unknown provider "${provider}"`);
  const list = (Array.isArray(models) ? models : [])
    .filter((m) => m && typeof m.id === "string" && m.id.trim())
    .slice(0, 1000)
    .map((m) => ({
      id: String(m.id).slice(0, 200),
      label: String(m.label || m.id).slice(0, 200),
      free: !!m.free,
    }));
  return withLock(KEY_MODEL_CACHE, async () => {
    const cur = await read(KEY_MODEL_CACHE, {});
    const next = isPlainObject(cur) ? { ...cur } : {};
    next[provider] = { at: Date.now(), models: list };
    if (typeof baseUrl === "string" && baseUrl.trim()) next[provider].baseUrl = baseUrl.trim().replace(/\/+$/, "");
    await write(KEY_MODEL_CACHE, next);
  });
}
