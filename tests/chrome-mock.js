// In-memory chrome.* mock for node:test unit tests (Node 22, zero deps).
//
// Usage:
//   import { installChromeMock, mockFetch } from "./chrome-mock.js";
//   const mock = installChromeMock({
//     tree: { bar: [{ title: "Dev", children: [{ title: "MDN", url: "https://developer.mozilla.org/" }] }],
//             other: [], mobile: [] },
//     storage: { settings: { apiKey: "k" } },        // initial chrome.storage.local contents
//   });
//
// `tree` may also be a plain array (treated as the bookmark bar's children).
// Nodes are { title, url } (bookmark) or { title, children: [...] } (folder); an explicit
// string `id` may be given, otherwise ids are assigned sequentially ("4", "5", ...).
//
// Chrome semantics mimicked: ids are strings; root "0" holds "1" (Bookmarks bar),
// "2" (Other bookmarks), "3" (Mobile bookmarks); root folders cannot be modified/moved/removed;
// index handling on create/move (including Chrome's same-parent move adjustment);
// `remove` on a non-empty folder throws; getChildren/get/search return nodes without
// `children`; getTree/getSubTree return deep copies. Every API returns a Promise and also
// accepts a trailing callback (setting chrome.runtime.lastError on failure).

export const ROOT_ID = "0";
export const BAR_ID = "1";
export const OTHER_ID = "2";
export const MOBILE_ID = "3";

const ROOT_DEFS = [
  { id: BAR_ID, key: "bar", title: "Bookmarks bar", folderType: "bookmarks-bar" },
  { id: OTHER_ID, key: "other", title: "Other bookmarks", folderType: "other" },
  { id: MOBILE_ID, key: "mobile", title: "Mobile bookmarks", folderType: "mobile" },
];
const PROTECTED_IDS = new Set([ROOT_ID, BAR_ID, OTHER_ID, MOBILE_ID]);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createEvent() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    hasListener(fn) { return listeners.has(fn); },
    hasListeners() { return listeners.size > 0; },
    dispatch(...args) {
      for (const fn of [...listeners]) {
        try { fn(...args); } catch { /* listener errors must not break the mock */ }
      }
    },
  };
}

/**
 * Install a fresh in-memory `globalThis.chrome`. Returns a handle with inspection helpers.
 */
export function installChromeMock({ tree, storage, syncStorage } = {}) {
  const nodes = new Map(); // id -> internal node
  let nextId = 4;
  let clock = Date.UTC(2026, 0, 1);
  const now = () => ++clock;

  /** Log of every bookmarks API call: { method, args }. */
  const calls = [];
  /** Log of every successful removal: { method, id, title, wasUrl, containedUrls }. */
  const removals = [];

  const root = { id: ROOT_ID, title: "", children: [], dateAdded: now() };
  nodes.set(ROOT_ID, root);
  for (const def of ROOT_DEFS) {
    const n = { id: def.id, parentId: ROOT_ID, title: def.title, children: [], dateAdded: now(), folderType: def.folderType };
    nodes.set(def.id, n);
    root.children.push(n);
  }

  function allocId(requested) {
    if (requested !== undefined) {
      const id = String(requested);
      if (nodes.has(id)) throw new Error(`chrome-mock: duplicate id ${id} in initial tree`);
      const numeric = Number(id);
      if (Number.isInteger(numeric) && numeric >= nextId) nextId = numeric + 1;
      return id;
    }
    while (nodes.has(String(nextId))) nextId++;
    return String(nextId++);
  }

  function seed(parent, items) {
    for (const item of items || []) {
      const isFolder = item.url === undefined || item.url === null;
      const n = { id: allocId(item.id), parentId: parent.id, title: String(item.title ?? ""), dateAdded: now() };
      if (isFolder) n.children = [];
      else n.url = String(item.url);
      nodes.set(n.id, n);
      parent.children.push(n);
      if (isFolder) seed(n, item.children);
    }
  }

  const initialTree = Array.isArray(tree) ? { bar: tree } : tree || {};
  for (const def of ROOT_DEFS) seed(nodes.get(def.id), initialTree[def.key]);

  // ---------- helpers ----------
  const isFolder = (n) => !n.url;
  const indexOf = (n) => (n.parentId === undefined ? undefined : nodes.get(n.parentId).children.indexOf(n));

  function getNode(id) {
    const n = nodes.get(String(id));
    if (!n) throw new Error("Can't find bookmark for id.");
    return n;
  }

  function expose(n, deep) {
    const out = { id: n.id, title: n.title, dateAdded: n.dateAdded, syncing: false };
    if (n.parentId !== undefined) {
      out.parentId = n.parentId;
      out.index = indexOf(n);
    }
    if (n.url) out.url = n.url;
    else out.dateGroupModified = n.dateGroupModified ?? n.dateAdded;
    if (n.folderType) out.folderType = n.folderType;
    if (deep && isFolder(n)) out.children = n.children.map((c) => expose(c, true));
    return out;
  }

  function isAncestor(maybeAncestor, n) {
    let cur = n;
    while (cur) {
      if (cur === maybeAncestor) return true;
      cur = cur.parentId === undefined ? undefined : nodes.get(cur.parentId);
    }
    return false;
  }

  function containsUrl(n) {
    if (n.url) return true;
    return n.children.some(containsUrl);
  }

  function unregister(n) {
    nodes.delete(n.id);
    if (n.children) n.children.forEach(unregister);
  }

  function normalizeUrl(u) {
    try { return new URL(u).href; } catch { return String(u); }
  }

  const events = {
    onCreated: createEvent(),
    onRemoved: createEvent(),
    onChanged: createEvent(),
    onMoved: createEvent(),
    onChildrenReordered: createEvent(),
    onImportBegan: createEvent(),
    onImportEnded: createEvent(),
  };

  const runtime = {
    id: "mock-extension-id",
    lastError: undefined,
    onMessage: createEvent(),
    onInstalled: createEvent(),
    onStartup: createEvent(),
    async sendMessage() { return undefined; },
    getURL(path) { return `chrome-extension://mock-extension-id/${String(path).replace(/^\//, "")}`; },
    async openOptionsPage() { return undefined; },
    getManifest() { return { manifest_version: 3, name: "Shelfwise", version: "0.1.0" }; },
    async getContexts() { return []; },
  };

  // Wrap an implementation so it returns a Promise or invokes a trailing callback.
  function api(name, impl) {
    return (...args) => {
      let cb;
      if (args.length && typeof args[args.length - 1] === "function") cb = args.pop();
      calls.push({ method: name, args: clone(args) });
      const promise = new Promise((resolve) => resolve(impl(...args)));
      if (!cb) return promise;
      promise.then(
        (result) => cb(result),
        (err) => {
          runtime.lastError = { message: err?.message ?? String(err) };
          try { cb(); } finally { runtime.lastError = undefined; }
        },
      );
      return undefined;
    };
  }

  // ---------- chrome.bookmarks ----------
  const bookmarks = {
    ...events,
    getTree: api("bookmarks.getTree", () => [expose(root, true)]),
    getSubTree: api("bookmarks.getSubTree", (id) => [expose(getNode(id), true)]),
    getChildren: api("bookmarks.getChildren", (id) => {
      const n = getNode(id);
      if (!isFolder(n)) return [];
      return n.children.map((c) => expose(c, false));
    }),
    get: api("bookmarks.get", (idOrIds) => {
      const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
      if (ids.length === 0) throw new Error("Bookmark id list is empty.");
      return ids.map((id) => expose(getNode(id), false));
    }),
    getRecent: api("bookmarks.getRecent", (count) =>
      [...nodes.values()].filter((n) => n.url).sort((a, b) => b.dateAdded - a.dateAdded).slice(0, count).map((n) => expose(n, false)),
    ),
    search: api("bookmarks.search", (query) => {
      const all = [...nodes.values()].filter((n) => !PROTECTED_IDS.has(n.id));
      if (typeof query === "string") {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) return [];
        return all
          .filter((n) => {
            const hay = `${n.title} ${n.url ?? ""}`.toLowerCase();
            return words.every((w) => hay.includes(w));
          })
          .map((n) => expose(n, false));
      }
      const q = query || {};
      return all
        .filter((n) => {
          if (q.url !== undefined) {
            if (!n.url || normalizeUrl(n.url) !== normalizeUrl(q.url)) return false;
          }
          if (q.title !== undefined && n.title !== q.title) return false;
          if (q.query !== undefined) {
            const words = String(q.query).toLowerCase().split(/\s+/).filter(Boolean);
            const hay = `${n.title} ${n.url ?? ""}`.toLowerCase();
            if (!words.every((w) => hay.includes(w))) return false;
          }
          return true;
        })
        .map((n) => expose(n, false));
    }),
    create: api("bookmarks.create", (details = {}) => {
      const parentId = details.parentId === undefined ? OTHER_ID : String(details.parentId);
      const parent = nodes.get(parentId);
      if (!parent || !isFolder(parent)) throw new Error("Can't find parent bookmark for id.");
      if (parent.id === ROOT_ID) throw new Error("Can't modify the root bookmark folders.");
      const index = details.index === undefined ? parent.children.length : details.index;
      if (!Number.isInteger(index) || index < 0 || index > parent.children.length) throw new Error("Index out of bounds.");
      const n = { id: allocId(), parentId, title: String(details.title ?? ""), dateAdded: now() };
      if (details.url !== undefined && details.url !== null) {
        try { new URL(details.url); } catch { throw new Error("Invalid URL."); }
        n.url = String(details.url);
      } else {
        n.children = [];
      }
      nodes.set(n.id, n);
      parent.children.splice(index, 0, n);
      parent.dateGroupModified = now();
      const out = expose(n, false);
      if (!n.url) out.children = [];
      events.onCreated.dispatch(n.id, out);
      return out;
    }),
    move: api("bookmarks.move", (id, destination = {}) => {
      const n = getNode(id);
      if (PROTECTED_IDS.has(n.id)) throw new Error("Can't modify the root bookmark folders.");
      const oldParent = nodes.get(n.parentId);
      const oldIndex = oldParent.children.indexOf(n);
      const newParentId = destination.parentId === undefined ? n.parentId : String(destination.parentId);
      const newParent = nodes.get(newParentId);
      if (!newParent || !isFolder(newParent)) throw new Error("Can't find parent bookmark for id.");
      if (newParent.id === ROOT_ID) throw new Error("Can't modify the root bookmark folders.");
      if (isAncestor(n, newParent)) throw new Error("Can't move a folder into itself or one of its descendants.");
      let index = destination.index === undefined ? newParent.children.length : destination.index;
      if (!Number.isInteger(index) || index < 0 || index > newParent.children.length) throw new Error("Index out of bounds.");
      // Chrome interprets `index` against the parent's children BEFORE the node is removed.
      if (newParent === oldParent && index > oldIndex) index -= 1;
      oldParent.children.splice(oldIndex, 1);
      newParent.children.splice(Math.min(index, newParent.children.length), 0, n);
      n.parentId = newParent.id;
      oldParent.dateGroupModified = now();
      newParent.dateGroupModified = now();
      events.onMoved.dispatch(n.id, { parentId: newParent.id, index: indexOf(n), oldParentId: oldParent.id, oldIndex });
      return expose(n, false);
    }),
    update: api("bookmarks.update", (id, changes = {}) => {
      const n = getNode(id);
      if (PROTECTED_IDS.has(n.id)) throw new Error("Can't modify the root bookmark folders.");
      if (changes.title !== undefined) n.title = String(changes.title);
      if (changes.url !== undefined) {
        if (!n.url) throw new Error("Can't set URL of a bookmark folder.");
        try { new URL(changes.url); } catch { throw new Error("Invalid URL."); }
        n.url = String(changes.url);
      }
      events.onChanged.dispatch(n.id, { title: n.title, url: n.url });
      return expose(n, false);
    }),
    remove: api("bookmarks.remove", (id) => {
      const n = getNode(id);
      if (PROTECTED_IDS.has(n.id)) throw new Error("Can't modify the root bookmark folders.");
      if (isFolder(n) && n.children.length > 0) throw new Error("Can't remove non-empty folder (use recursive to force).");
      const parent = nodes.get(n.parentId);
      const index = parent.children.indexOf(n);
      const info = expose(n, true);
      parent.children.splice(index, 1);
      unregister(n);
      removals.push({ method: "remove", id: n.id, title: n.title, wasUrl: !!n.url, containedUrls: !!n.url });
      events.onRemoved.dispatch(n.id, { parentId: parent.id, index, node: info });
    }),
    removeTree: api("bookmarks.removeTree", (id) => {
      const n = getNode(id);
      if (PROTECTED_IDS.has(n.id)) throw new Error("Can't modify the root bookmark folders.");
      const parent = nodes.get(n.parentId);
      const index = parent.children.indexOf(n);
      const containedUrls = containsUrl(n);
      parent.children.splice(index, 1);
      unregister(n);
      removals.push({ method: "removeTree", id: n.id, title: n.title, wasUrl: !!n.url, containedUrls });
      events.onRemoved.dispatch(n.id, { parentId: parent.id, index });
    }),
  };

  // ---------- chrome.storage ----------
  const onStorageChanged = createEvent();
  function createArea(areaName, initial) {
    const data = new Map(Object.entries(clone(initial) || {}));
    const areaChanged = createEvent();
    const fire = (changes) => {
      if (!Object.keys(changes).length) return;
      areaChanged.dispatch(changes);
      onStorageChanged.dispatch(changes, areaName);
    };
    const area = {
      _data: data,
      onChanged: areaChanged,
      get: api(`storage.${areaName}.get`, (keys) => {
        const out = {};
        if (keys === undefined || keys === null) {
          for (const [k, v] of data) out[k] = clone(v);
        } else if (typeof keys === "string") {
          if (data.has(keys)) out[keys] = clone(data.get(keys));
        } else if (Array.isArray(keys)) {
          for (const k of keys) if (data.has(k)) out[k] = clone(data.get(k));
        } else if (typeof keys === "object") {
          for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? clone(data.get(k)) : clone(def);
        } else {
          throw new Error("Invalid storage key argument.");
        }
        return out;
      }),
      set: api(`storage.${areaName}.set`, (items) => {
        if (!items || typeof items !== "object") throw new Error("Invalid storage items.");
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          if (v === undefined) continue;
          const oldValue = data.has(k) ? clone(data.get(k)) : undefined;
          data.set(k, clone(v));
          changes[k] = { newValue: clone(v) };
          if (oldValue !== undefined) changes[k].oldValue = oldValue;
        }
        fire(changes);
      }),
      remove: api(`storage.${areaName}.remove`, (keys) => {
        const changes = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          if (data.has(k)) {
            changes[k] = { oldValue: clone(data.get(k)) };
            data.delete(k);
          }
        }
        fire(changes);
      }),
      clear: api(`storage.${areaName}.clear`, () => {
        const changes = {};
        for (const [k, v] of data) changes[k] = { oldValue: clone(v) };
        data.clear();
        fire(changes);
      }),
      getBytesInUse: api(`storage.${areaName}.getBytesInUse`, () => JSON.stringify(Object.fromEntries(data)).length),
    };
    return area;
  }

  const storageApi = {
    local: createArea("local", storage),
    sync: createArea("sync", syncStorage),
    session: createArea("session", {}),
    onChanged: onStorageChanged,
  };

  // ---------- minimal stubs for other namespaces (no-ops, so incidental calls don't crash) ----------
  const noop = async () => undefined;
  const chrome = {
    bookmarks,
    storage: storageApi,
    runtime,
    tabs: { query: async () => [], create: async (o) => ({ id: 1, ...o }), get: async () => undefined },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    notifications: { create: noop, clear: noop, onClicked: createEvent(), onButtonClicked: createEvent() },
    contextMenus: { create: () => undefined, removeAll: noop, onClicked: createEvent() },
    commands: { getAll: async () => [], onCommand: createEvent() },
    permissions: { contains: async () => true, request: async () => true },
    offscreen: { createDocument: noop, closeDocument: noop, hasDocument: async () => false, Reason: { CLIPBOARD: "CLIPBOARD" } },
  };

  const previous = globalThis.chrome;
  globalThis.chrome = chrome;

  // ---------- inspection helpers for tests ----------
  function plain(n) {
    if (n.url) return { title: n.title, url: n.url };
    return { title: n.title, children: n.children.map(plain) };
  }

  return {
    chrome,
    calls,
    removals,
    storage: storageApi,
    /** Structure of the three roots, ids stripped: { bar, other, mobile }. */
    dump() {
      const out = {};
      for (const def of ROOT_DEFS) out[def.key] = nodes.get(def.id).children.map(plain);
      return out;
    },
    /** Raw internal node by id (live object; do not mutate). */
    node(id) { return nodes.get(String(id)); },
    /** First node (BFS order) with exactly this title, or undefined. */
    findByTitle(title) {
      return [...nodes.values()].find((n) => n.title === title);
    },
    /** All nodes with exactly this title. */
    findAllByTitle(title) {
      return [...nodes.values()].filter((n) => n.title === title);
    },
    /** First bookmark node with this url. */
    findByUrl(url) {
      return [...nodes.values()].find((n) => n.url === url);
    },
    /** "/"-joined folder path of a node's parent, relative to its root (e.g. "Dev/Tools"). */
    pathOf(id) {
      const parts = [];
      let cur = nodes.get(nodes.get(String(id))?.parentId);
      while (cur && !PROTECTED_IDS.has(cur.id)) {
        parts.unshift(cur.title);
        cur = nodes.get(cur.parentId);
      }
      return parts.join("/");
    },
    /** Id of the root ("1" | "2" | "3") a node lives under. */
    rootOf(id) {
      let cur = nodes.get(String(id));
      while (cur && cur.parentId !== ROOT_ID) cur = nodes.get(cur.parentId);
      return cur?.id;
    },
    /** Child titles of a folder, in order. */
    childTitles(id) { return (nodes.get(String(id))?.children || []).map((c) => c.title); },
    countUrls() { return [...nodes.values()].filter((n) => n.url).length; },
    countFolders() { return [...nodes.values()].filter((n) => !n.url && !PROTECTED_IDS.has(n.id)).length; },
    urlIds() { return [...nodes.values()].filter((n) => n.url).map((n) => n.id); },
    /** Bookmark API calls that mutate the tree. */
    mutations() {
      return calls.filter((c) => /^bookmarks\.(create|move|update|remove|removeTree)$/.test(c.method));
    },
    uninstall() { globalThis.chrome = previous; },
  };
}

// ---------- fetch mocking ----------

function toResponse(result) {
  if (result instanceof Response) return result;
  if (result === undefined || result === null) {
    throw new Error("mockFetch handler returned nothing (return a Response or {status, body, headers})");
  }
  const status = result.status ?? 200;
  const headers = { "content-type": "application/json", ...(result.headers || {}) };
  const body = result.body === undefined ? "" : typeof result.body === "string" ? result.body : JSON.stringify(result.body);
  return new Response(status === 204 ? null : body, { status, headers });
}

/** Build a JSON Response. */
export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return toResponse({ status, body, headers });
}

/**
 * Replace globalThis.fetch with a stub. `handler(call, index)` receives
 * `{ url, method, headers: Headers, body, json, init }` and returns a Response, a
 * `{status, body, headers}` object (body objects are JSON-encoded), or throws (to simulate
 * network failure). Returns `{ calls, restore }`.
 */
export function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = init.body;
    let json;
    if (typeof body === "string") {
      try { json = JSON.parse(body); } catch { json = undefined; }
    }
    const call = { url, method: String(init.method || (input instanceof Request ? input.method : "GET")).toUpperCase(), headers, body, json, init };
    calls.push(call);
    const result = await handler(call, calls.length - 1);
    return toResponse(result);
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

/**
 * Speed up timer-based waits (retry backoff, sleep) by scaling every setTimeout delay.
 * Ordering is preserved (a 60s request timeout still fires after a 1s backoff).
 * Returns a restore function.
 */
export function useFastTimers(factor = 0.001) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms = 0, ...args) => original(fn, Math.max(0, Math.floor(Number(ms || 0) * factor)), ...args);
  return () => { globalThis.setTimeout = original; };
}
