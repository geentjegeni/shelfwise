// chrome.bookmarks helpers, snapshot/restore and applyPlan (SPEC §4.4).
//
// Data safety rules implemented here:
//  - Root nodes ("0", "1", "2", "3") are never moved, renamed or removed.
//  - applyPlan validates the whole plan before touching anything, never
//    removes a URL node, and only removes folders that existed before the
//    plan, lost content because of the plan, and are now completely empty.
//    Empty folders are removed bottom-up with chrome.bookmarks.remove (which
//    refuses non-empty folders), never with removeTree.
//  - restoreSnapshot takes a fresh safety snapshot first, recreates the
//    snapshot content BEFORE removing the current content (so a failure part
//    way leaves duplicates rather than losses), and returns the safety
//    snapshot (also attached to any thrown error as `error.safetySnapshot`).
//  - All mutating entry points are serialized through one in-module lock so
//    concurrent calls (e.g. two smart-saves) cannot create duplicate folders.

export const BAR_ID = "1";
export const OTHER_ID = "2";
export const MOBILE_ID = "3";

const TREE_ROOT_ID = "0";
const ROOT_IDS = new Set([TREE_ROOT_ID, BAR_ID, OTHER_ID, MOBILE_ID]);

const ROOT_KEY_BY_ID = { [BAR_ID]: "bookmark_bar", [OTHER_ID]: "other", [MOBILE_ID]: "mobile" };
const ID_BY_ROOT_KEY = { bookmark_bar: BAR_ID, other: OTHER_ID, mobile: MOBILE_ID };
const ROOT_ORDER = [BAR_ID, OTHER_ID, MOBILE_ID];
// Path prefix used by getAllLinks for each root ("" = relative to the bar).
const LINK_PREFIX_BY_ID = { [BAR_ID]: "", [OTHER_ID]: "Other", [MOBILE_ID]: "Mobile" };

const SLASH_ESCAPE = "∕"; // "∕" DIVISION SLASH, stands for "/" inside a title
const MAX_SNAPSHOT_DEPTH = 200;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

let lockTail = Promise.resolve();

/** Run `fn` exclusively with respect to other mutating calls in this module. */
function withLock(fn) {
  const run = lockTail.then(() => fn());
  // Keep the chain alive regardless of the outcome of `fn`.
  lockTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function isRootId(id) {
  return ROOT_IDS.has(String(id));
}

function isFolder(node) {
  return !!node && typeof node.url !== "string";
}

/** Folder/bookmark title -> path segment ("/" escaped as "∕"). */
function escapeSegment(title) {
  return String(title ?? "").replace(/\//g, SLASH_ESCAPE);
}

/** Path segment -> title to create ("∕" turned back into "/"). */
function unescapeSegment(segment) {
  return String(segment).split(SLASH_ESCAPE).join("/");
}

/** Normalize a segment for comparison: trim, collapse whitespace, lowercase. */
function segmentKey(segment) {
  return String(segment ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase();
}

/** Split a "/"-separated path into clean, non-empty segments. */
function splitSegments(path) {
  if (path == null) return [];
  return String(path)
    .split("/")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
}

function joinSegments(segments) {
  return segments.join("/");
}

async function getNodeOrNull(id) {
  try {
    const nodes = await chrome.bookmarks.get(String(id));
    return (nodes && nodes[0]) || null;
  } catch {
    return null;
  }
}

async function getTopRoots() {
  const tree = await chrome.bookmarks.getTree();
  const top = (tree && tree[0]) || { children: [] };
  return Array.isArray(top.children) ? top.children : [];
}

/** Returns the three standard root nodes (with full subtrees) keyed by id. */
async function getStandardRoots() {
  const roots = await getTopRoots();
  const byId = {};
  for (const r of roots) {
    if (ROOT_KEY_BY_ID[r.id]) byId[r.id] = r;
  }
  return byId;
}

function errorMessage(err) {
  return (err && err.message) || String(err);
}

/**
 * Walk down from `rootId`, finding (case-insensitively) or creating each
 * folder segment. Caller must hold the lock.
 * @returns {Promise<{id: string, created: boolean, createdIds: string[]}>}
 */
async function ensureFolderPathUnlocked(path, rootId = BAR_ID) {
  const root = await getNodeOrNull(rootId);
  if (!root) throw new Error(`Root folder ${rootId} not found`);
  if (!isFolder(root)) throw new Error(`Node ${rootId} is not a folder`);
  if (String(root.id) === TREE_ROOT_ID) throw new Error("Cannot create folders at the tree root");

  const segments = splitSegments(path);
  let currentId = String(root.id);
  const createdIds = [];

  for (const segment of segments) {
    const key = segmentKey(segment);
    const children = await chrome.bookmarks.getChildren(currentId);
    const match = (children || []).find(
      (c) => isFolder(c) && segmentKey(escapeSegment(c.title)) === key
    );
    if (match) {
      currentId = String(match.id);
    } else {
      const created = await chrome.bookmarks.create({
        parentId: currentId,
        title: unescapeSegment(segment),
      });
      currentId = String(created.id);
      createdIds.push(currentId);
    }
  }
  return { id: currentId, created: createdIds.length > 0, createdIds };
}

/**
 * Move `id` so that it ends up at position `index` of `parentId`, accounting
 * for Chrome's same-parent index semantics (index is interpreted before the
 * node is removed from its old position). Caller must hold the lock.
 */
async function moveToIndex(id, parentId, index) {
  const node = await getNodeOrNull(id);
  if (!node) throw new Error(`Bookmark ${id} no longer exists`);
  const children = await chrome.bookmarks.getChildren(parentId);
  const sameParent = String(node.parentId) === String(parentId);
  const maxIndex = sameParent ? children.length - 1 : children.length;
  const desired = Math.max(0, Math.min(index, maxIndex));

  if (sameParent && node.index === desired) return;

  const passIndex = sameParent && node.index < desired ? desired + 1 : desired;
  await chrome.bookmarks.move(String(id), { parentId: String(parentId), index: passIndex });

  // Ordering is cosmetic, but correct once if an implementation interpreted
  // the index differently than Chrome does.
  const after = await getNodeOrNull(id);
  if (after && String(after.parentId) === String(parentId) && after.index !== desired) {
    const retryIndex = after.index < desired ? desired + 1 : desired;
    try {
      await chrome.bookmarks.move(String(id), { parentId: String(parentId), index: retryIndex });
    } catch {
      /* ignore: placement already in the right folder */
    }
  }
}

function serializeNode(node, depth = 0) {
  if (!isFolder(node)) {
    return { title: String(node.title ?? ""), url: node.url };
  }
  const out = { title: String(node.title ?? ""), children: [] };
  if (depth < MAX_SNAPSHOT_DEPTH && Array.isArray(node.children)) {
    for (const child of node.children) out.children.push(serializeNode(child, depth + 1));
  }
  return out;
}

function countUrls(nodes) {
  let n = 0;
  const stack = [...(nodes || [])];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (typeof node.url === "string") n++;
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return n;
}

/** Validates a snapshot's structure; throws a descriptive error if invalid. */
function validateSnapshot(snap) {
  if (!snap || typeof snap !== "object") throw new Error("Invalid snapshot: not an object");
  if (!Array.isArray(snap.tree)) throw new Error("Invalid snapshot: missing tree");
  const seenKeys = new Set();
  for (const root of snap.tree) {
    if (!root || typeof root !== "object") throw new Error("Invalid snapshot: bad root entry");
    if (!ID_BY_ROOT_KEY[root.rootKey]) {
      throw new Error(`Invalid snapshot: unknown rootKey "${root.rootKey}"`);
    }
    if (seenKeys.has(root.rootKey)) {
      throw new Error(`Invalid snapshot: duplicate rootKey "${root.rootKey}"`);
    }
    seenKeys.add(root.rootKey);
    if (root.children != null && !Array.isArray(root.children)) {
      throw new Error("Invalid snapshot: root children must be an array");
    }
    const stack = (root.children || []).map((c) => ({ node: c, depth: 1 }));
    while (stack.length) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== "object") throw new Error("Invalid snapshot: bad node");
      if (depth > MAX_SNAPSHOT_DEPTH) throw new Error("Invalid snapshot: tree too deep");
      if (node.title != null && typeof node.title !== "string") {
        throw new Error("Invalid snapshot: node title must be a string");
      }
      if (node.url != null) {
        if (typeof node.url !== "string") throw new Error("Invalid snapshot: node url must be a string");
        if (node.children != null) throw new Error("Invalid snapshot: a bookmark cannot have children");
      } else if (node.children != null) {
        if (!Array.isArray(node.children)) throw new Error("Invalid snapshot: children must be an array");
        for (const c of node.children) stack.push({ node: c, depth: depth + 1 });
      }
    }
  }
  if (seenKeys.size === 0) throw new Error("Invalid snapshot: no roots");
}

/** All URL strings in serialized or live `nodes` (recursive). */
function collectUrls(nodes) {
  const urls = [];
  const stack = [...(nodes || [])];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (typeof node.url === "string") urls.push(node.url);
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return urls;
}

/** All node ids in live bookmark `nodes` (recursive). */
function collectIds(nodes, into = new Set()) {
  const stack = [...(nodes || [])];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    into.add(String(node.id));
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return into;
}

/** Recreate serialized `nodes` under `parentId` (appending). Collects failures. */
async function recreateChildren(parentId, nodes, failures) {
  for (const node of nodes || []) {
    const title = typeof node.title === "string" ? node.title : "";
    if (typeof node.url === "string") {
      try {
        await chrome.bookmarks.create({ parentId, title, url: node.url });
      } catch (err) {
        failures.push({ title, url: node.url, error: errorMessage(err) });
      }
    } else {
      let folder;
      try {
        folder = await chrome.bookmarks.create({ parentId, title });
      } catch (err) {
        failures.push({
          title,
          error: errorMessage(err),
          lostLinks: countUrls(node.children),
          lostUrls: collectUrls(node.children),
        });
        continue;
      }
      await recreateChildren(String(folder.id), node.children, failures);
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * All URL bookmarks across the three standard roots.
 * path = containing folder path: relative to the bar for bar links,
 * "Other/..." for Other bookmarks and "Mobile/..." for Mobile bookmarks.
 * @returns {Promise<{id: string, title: string, url: string, path: string}[]>}
 */
export async function getAllLinks() {
  const roots = await getStandardRoots();
  const links = [];
  for (const rootId of ROOT_ORDER) {
    const root = roots[rootId];
    if (!root) continue;
    const prefix = LINK_PREFIX_BY_ID[rootId];
    const walk = (node, segments) => {
      for (const child of node.children || []) {
        if (!isFolder(child)) {
          links.push({
            id: String(child.id),
            title: String(child.title ?? ""),
            url: child.url,
            path: joinSegments(segments),
          });
        } else {
          walk(child, [...segments, escapeSegment(child.title)]);
        }
      }
    };
    walk(root, prefix ? [prefix] : []);
  }
  return links;
}

/**
 * Folder paths under `rootId` (relative, "/"-joined, "/" in titles escaped
 * as "∕"), in tree pre-order.
 * @returns {Promise<string[]>}
 */
export async function getFolderPaths(rootId = BAR_ID) {
  let sub;
  try {
    sub = await chrome.bookmarks.getSubTree(String(rootId));
  } catch {
    return [];
  }
  const root = sub && sub[0];
  if (!root || !isFolder(root)) return [];
  const paths = [];
  const walk = (node, segments) => {
    for (const child of node.children || []) {
      if (!isFolder(child)) continue;
      const next = [...segments, escapeSegment(child.title)];
      paths.push(joinSegments(next));
      walk(child, next);
    }
  };
  walk(root, []);
  return paths;
}

/**
 * Find or create the folder at `path` under `rootId`; returns its id.
 * An empty path returns `rootId` itself.
 * @returns {Promise<string>}
 */
export async function ensureFolderPath(path, rootId = BAR_ID) {
  return withLock(async () => (await ensureFolderPathUnlocked(path, rootId)).id);
}

/**
 * Serialize the three standard roots. Not stored; the caller stores it.
 * @returns {Promise<{id: string, createdAt: number, label: string, tree: object[]}>}
 */
export async function snapshot(label) {
  const roots = await getStandardRoots();
  const tree = [];
  for (const rootId of ROOT_ORDER) {
    const root = roots[rootId];
    if (!root) continue;
    const node = serializeNode(root);
    tree.push({ title: node.title, rootKey: ROOT_KEY_BY_ID[rootId], children: node.children });
  }
  const createdAt = Date.now();
  return {
    id: `snap-${createdAt}`,
    createdAt,
    label: typeof label === "string" && label.trim() ? label.trim() : "Snapshot",
    tree,
  };
}

/**
 * DESTRUCTIVE: replaces the content of every root present in `snap` with the
 * snapshot's content. Roots absent from the snapshot are left untouched.
 * Takes and returns a fresh safety snapshot of the current state first.
 * The new content is created before the old content is removed.
 * @returns {Promise<object>} the safety snapshot taken before restoring
 */
export async function restoreSnapshot(snap) {
  validateSnapshot(snap);
  return withLock(async () => {
    const safety = await snapshot("Before restore");
    try {
      const roots = await getStandardRoots();
      const failures = [];
      const plan = [];
      // Every id that exists now. Anything found later inside an old subtree
      // that is not in this set was added concurrently (e.g. a smart-save from
      // the background worker, which has its own lock) and must be rescued.
      const knownIds = collectIds(Object.values(roots));
      for (const entry of snap.tree) {
        const rootId = ID_BY_ROOT_KEY[entry.rootKey];
        const root = roots[rootId];
        if (!root) continue; // root not present in this browser (e.g. no Mobile)
        plan.push({
          rootId,
          oldChildIds: (root.children || []).map((c) => String(c.id)),
          children: entry.children || [],
        });
      }

      // 1) Recreate snapshot content (appended after current children).
      for (const p of plan) await recreateChildren(p.rootId, p.children, failures);

      // URLs that could not be recreated: old items holding them are kept.
      const failedUrls = new Set();
      for (const f of failures) {
        if (typeof f.url === "string") failedUrls.add(f.url);
        for (const u of f.lostUrls || []) failedUrls.add(u);
      }

      // 2) Remove the previous content (it is preserved in `safety`).
      let keptOld = 0;
      let rescued = 0;
      for (const p of plan) {
        for (const id of p.oldChildIds) {
          if (isRootId(id)) continue;
          let sub;
          try {
            sub = await chrome.bookmarks.getSubTree(id);
          } catch {
            continue; // already gone
          }
          const node = sub && sub[0];
          if (!node) continue;
          if (!isFolder(node)) {
            if (failedUrls.has(node.url)) {
              keptOld++;
              continue;
            }
            await chrome.bookmarks.remove(id);
            continue;
          }
          const liveUrls = collectUrls(node.children);
          if (liveUrls.some((u) => failedUrls.has(u))) {
            keptOld++; // keep the whole old folder rather than lose a link
            continue;
          }
          // Rescue links added after the restore started (not in knownIds).
          const stack = [...(node.children || [])];
          while (stack.length) {
            const n = stack.pop();
            if (!n) continue;
            if (!isFolder(n)) {
              if (!knownIds.has(String(n.id))) {
                await chrome.bookmarks.move(String(n.id), { parentId: p.rootId });
                rescued++;
              }
            } else if (Array.isArray(n.children)) {
              stack.push(...n.children);
            }
          }
          await chrome.bookmarks.removeTree(id);
        }
      }

      if (rescued) {
        console.warn(`Shelfwise: ${rescued} bookmark(s) added during restore were moved to the root folder`);
      }
      if (failures.length) {
        const e = new Error(
          `${failures.length} item(s) could not be restored. The previous copies of ` +
            `those items were kept in place (${keptOld} old item(s) kept), so some ` +
            `duplicates may exist. A safety snapshot was taken before the restore.`
        );
        e.failures = failures.map(({ lostUrls, ...rest }) => rest);
        e.partial = true;
        e.rescued = rescued;
        throw e; // the catch below attaches safetySnapshot
      }
      return safety;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      e.safetySnapshot = safety;
      throw e;
    }
  });
}

/**
 * Apply an organize Plan. See SPEC §4.4 rules.
 * @returns {Promise<{moved: number, createdFolders: number, removedEmptyFolders: number, skipped: number}>}
 */
export async function applyPlan(plan, { onProgress } = {}) {
  const progress = (stage, done, total, message) => {
    if (typeof onProgress !== "function") return;
    try {
      onProgress({ stage, done, total, message });
    } catch {
      /* progress callbacks must never break the apply */
    }
  };

  return withLock(async () => {
    // ---- 1. Validate everything before mutating anything -----------------
    if (!plan || typeof plan !== "object") throw new Error("Invalid plan: not an object");
    if (plan.folders != null && !Array.isArray(plan.folders)) {
      throw new Error("Invalid plan: folders must be an array");
    }
    if (!Array.isArray(plan.assignments)) throw new Error("Invalid plan: assignments must be an array");
    const rootId = plan.rootId == null ? BAR_ID : String(plan.rootId);
    if (rootId === TREE_ROOT_ID) throw new Error("Invalid plan: rootId cannot be the tree root");
    const rootNode = await getNodeOrNull(rootId);
    if (!rootNode || !isFolder(rootNode)) throw new Error(`Invalid plan: root folder ${rootId} not found`);

    const folders = [];
    for (const f of plan.folders || []) {
      if (typeof f !== "string") throw new Error("Invalid plan: folder paths must be strings");
      const segs = splitSegments(f);
      if (segs.length) folders.push(joinSegments(segs));
    }

    const seen = new Set();
    const assignments = [];
    for (const a of plan.assignments) {
      if (!a || typeof a !== "object") throw new Error("Invalid plan: bad assignment entry");
      if (typeof a.id !== "string" && typeof a.id !== "number") {
        throw new Error("Invalid plan: assignment id must be a string");
      }
      const id = String(a.id);
      if (!id) throw new Error("Invalid plan: empty assignment id");
      if (seen.has(id)) throw new Error(`Invalid plan: duplicate assignment for id ${id}`);
      seen.add(id);
      if (typeof a.path !== "string") throw new Error(`Invalid plan: path for id ${id} must be a string`);
      const segs = splitSegments(a.path);
      if (!segs.length) throw new Error(`Invalid plan: empty path for id ${id}`);
      if (isRootId(id)) throw new Error(`Invalid plan: id ${id} is a root node`);
      assignments.push({ id, path: joinSegments(segs) });
    }

    // Existence + URL-node check against the current tree.
    const allRoots = await getTopRoots();
    const nodeById = new Map();
    const parentOf = new Map();
    const stack = allRoots.map((r) => ({ node: r, parent: TREE_ROOT_ID }));
    while (stack.length) {
      const { node, parent } = stack.pop();
      const nid = String(node.id);
      nodeById.set(nid, node);
      parentOf.set(nid, parent);
      for (const c of node.children || []) stack.push({ node: c, parent: nid });
    }
    for (const a of assignments) {
      const node = nodeById.get(a.id);
      if (!node) throw new Error(`Invalid plan: bookmark ${a.id} does not exist`);
      if (isFolder(node)) throw new Error(`Invalid plan: ${a.id} is a folder, not a bookmark`);
    }

    // Pre-existing folders that held (directly or indirectly) a link we move.
    const preExistingFolders = new Set(
      [...nodeById.values()].filter((n) => isFolder(n) && !isRootId(n.id)).map((n) => String(n.id))
    );
    const sourceFolders = new Set();
    for (const a of assignments) {
      let p = parentOf.get(a.id);
      while (p && !isRootId(p)) {
        sourceFolders.add(p);
        p = parentOf.get(p);
      }
    }

    // ---- 2. Create folders (plan order, then any path only in assignments) --
    const allPaths = [...folders];
    const known = new Set(folders.map(segmentKey));
    for (const a of assignments) {
      const k = segmentKey(a.path);
      if (!known.has(k)) {
        known.add(k);
        allPaths.push(a.path);
      }
    }

    const folderIdByKey = new Map();
    const targetFolderIds = new Set();
    const createdIds = new Set();
    progress("folders", 0, allPaths.length);
    for (let i = 0; i < allPaths.length; i++) {
      const path = allPaths[i];
      const res = await ensureFolderPathUnlocked(path, rootId);
      for (const cid of res.createdIds) createdIds.add(cid);
      folderIdByKey.set(segmentKey(path), res.id);
      // The folder and its ancestors are part of the target structure.
      const segs = splitSegments(path);
      for (let d = 1; d <= segs.length; d++) {
        const k = segmentKey(joinSegments(segs.slice(0, d)));
        if (!folderIdByKey.has(k)) {
          folderIdByKey.set(k, await ensureFolderPathUnlocked(joinSegments(segs.slice(0, d)), rootId).then((r) => r.id));
        }
        targetFolderIds.add(folderIdByKey.get(k));
      }
      progress("folders", i + 1, allPaths.length);
    }

    // Order plan subfolders within their parent: plan order, at the top.
    const childFoldersByParent = new Map(); // parentId -> [folderId] in plan order
    const parentKeyOf = (path) => {
      const segs = splitSegments(path);
      return segs.length > 1 ? segmentKey(joinSegments(segs.slice(0, -1))) : null;
    };
    const orderedKeys = [];
    const orderedSeen = new Set();
    for (const path of allPaths) {
      const segs = splitSegments(path);
      for (let d = 1; d <= segs.length; d++) {
        const sub = joinSegments(segs.slice(0, d));
        const k = segmentKey(sub);
        if (!orderedSeen.has(k)) {
          orderedSeen.add(k);
          orderedKeys.push(sub);
        }
      }
    }
    for (const sub of orderedKeys) {
      const pk = parentKeyOf(sub);
      const parentId = pk == null ? rootId : folderIdByKey.get(pk);
      const fid = folderIdByKey.get(segmentKey(sub));
      if (!parentId || !fid) continue;
      if (!childFoldersByParent.has(parentId)) childFoldersByParent.set(parentId, []);
      const list = childFoldersByParent.get(parentId);
      if (!list.includes(fid)) list.push(fid);
    }
    for (const [parentId, fids] of childFoldersByParent) {
      for (let i = 0; i < fids.length; i++) {
        try {
          await moveToIndex(fids[i], parentId, i);
        } catch {
          /* ordering is cosmetic */
        }
      }
    }

    // ---- 3. Move links, grouped by target folder, preserving plan order ----
    const groups = new Map(); // folderId -> [linkId]
    for (const a of assignments) {
      const fid = folderIdByKey.get(segmentKey(a.path));
      if (!groups.has(fid)) groups.set(fid, []);
      groups.get(fid).push(a.id);
    }

    let moved = 0;
    let done = 0;
    const failed = [];
    const total = assignments.length;
    progress("move", 0, total);
    for (const [fid, ids] of groups) {
      let children = await chrome.bookmarks.getChildren(fid);
      const folderCount = (children || []).filter(isFolder).length;
      for (let k = 0; k < ids.length; k++) {
        const id = ids[k];
        try {
          const before = await getNodeOrNull(id);
          if (!before) throw new Error("bookmark no longer exists");
          if (isFolder(before)) throw new Error("node is no longer a bookmark");
          const wasHere = String(before.parentId) === String(fid);
          await moveToIndex(id, fid, folderCount + k);
          if (!wasHere) moved++;
        } catch (err) {
          failed.push({ id, error: errorMessage(err) });
        }
        done++;
        progress("move", done, total);
      }
    }

    // ---- 4. Remove pre-existing folders that became empty ------------------
    // Candidates: pre-existing, non-root, not part of the target structure,
    // and lost content because a link moved out of them. Removed deepest
    // first with chrome.bookmarks.remove, re-checking emptiness each time.
    const candidates = [...sourceFolders].filter(
      (fid) => preExistingFolders.has(fid) && !targetFolderIds.has(fid) && !createdIds.has(fid) && !isRootId(fid)
    );
    const depthOf = (fid) => {
      let d = 0;
      let p = parentOf.get(fid);
      while (p && p !== TREE_ROOT_ID) {
        d++;
        p = parentOf.get(p);
      }
      return d;
    };
    // Current depth may differ from the original if folders were moved, but
    // candidates were not moved by us (they are not target folders), so the
    // original depth ordering still holds for them.
    candidates.sort((a, b) => depthOf(b) - depthOf(a));

    let removedEmptyFolders = 0;
    progress("cleanup", 0, candidates.length);
    // Repeat passes so a parent emptied by removing its child is caught even
    // if ordering assumptions are violated by concurrent user edits.
    let changed = true;
    const remaining = new Set(candidates);
    let processed = 0;
    while (changed && remaining.size) {
      changed = false;
      for (const fid of candidates) {
        if (!remaining.has(fid)) continue;
        if (isRootId(fid)) {
          remaining.delete(fid);
          continue;
        }
        let sub;
        try {
          sub = await chrome.bookmarks.getSubTree(fid);
        } catch {
          remaining.delete(fid); // already gone
          continue;
        }
        const node = sub && sub[0];
        if (!node || !isFolder(node)) {
          remaining.delete(fid);
          continue;
        }
        const kids = node.children || [];
        if (kids.length === 0) {
          try {
            await chrome.bookmarks.remove(fid); // refuses non-empty folders
            removedEmptyFolders++;
            changed = true;
          } catch {
            /* not empty or not removable: leave it */
          }
          remaining.delete(fid);
          processed++;
          progress("cleanup", processed, candidates.length);
        } else if (countUrls(kids) > 0) {
          remaining.delete(fid); // contains bookmarks: never remove
          processed++;
          progress("cleanup", processed, candidates.length);
        }
        // else: only (possibly empty) subfolders remain; retry next pass.
      }
    }

    progress("done", total, total);
    const result = {
      moved,
      createdFolders: createdIds.size,
      removedEmptyFolders,
      skipped: failed.length,
    };
    if (failed.length) result.failed = failed;
    return result;
  });
}

/**
 * Create a bookmark at `path` (relative to the bookmark bar).
 * @returns {Promise<{id: string, parentId: string, createdFolder: boolean}>}
 */
export async function createBookmark({ title, url, path } = {}) {
  if (typeof url !== "string" || !url.trim()) throw new Error("createBookmark: url is required");
  return withLock(async () => {
    const folder = await ensureFolderPathUnlocked(path ?? "", BAR_ID);
    const node = await chrome.bookmarks.create({
      parentId: folder.id,
      title: typeof title === "string" && title.trim() ? title.trim() : url.trim(),
      url: url.trim(),
    });
    return { id: String(node.id), parentId: String(node.parentId ?? folder.id), createdFolder: folder.created };
  });
}

/**
 * Move a bookmark (or non-root folder) to `path` under the bookmark bar.
 * @returns {Promise<{id: string, parentId: string, createdFolder: boolean}>}
 */
export async function moveBookmark(id, path) {
  const sid = String(id);
  if (isRootId(sid)) throw new Error("Cannot move a root folder");
  return withLock(async () => {
    const node = await getNodeOrNull(sid);
    if (!node) throw new Error(`Bookmark ${sid} not found`);
    const folder = await ensureFolderPathUnlocked(path ?? "", BAR_ID);
    if (isFolder(node)) {
      // Refuse moving a folder into itself or a descendant.
      let p = folder.id;
      while (p && !isRootId(p)) {
        if (p === sid) throw new Error("Cannot move a folder into itself");
        const pn = await getNodeOrNull(p);
        p = pn ? String(pn.parentId) : null;
      }
    }
    const res = await chrome.bookmarks.move(sid, { parentId: folder.id });
    return { id: sid, parentId: String((res && res.parentId) ?? folder.id), createdFolder: folder.created };
  });
}

/**
 * Remove a bookmark. Root nodes are refused; folders are only removed when
 * empty (chrome.bookmarks.remove rejects non-empty folders).
 * @returns {Promise<boolean>} true if removed, false if it did not exist
 */
export async function removeBookmark(id) {
  const sid = String(id);
  if (isRootId(sid)) throw new Error("Cannot remove a root folder");
  return withLock(async () => {
    const node = await getNodeOrNull(sid);
    if (!node) return false;
    if (isFolder(node)) {
      const kids = await chrome.bookmarks.getChildren(sid);
      if (kids && kids.length) throw new Error("Refusing to remove a non-empty folder");
    }
    await chrome.bookmarks.remove(sid);
    return true;
  });
}
