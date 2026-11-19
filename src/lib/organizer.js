// "Organize everything" pipeline: taxonomy (folder list) + batched assignment.
// Pure with respect to bookmarks: it only talks to the LLM and returns a Plan.
// See SPEC §4.5.

import { completeJSON, LLMError } from "./llm.js";
import { TAXONOMY_SCHEMA, ASSIGN_SCHEMA, taxonomyPrompt, assignPrompt } from "./prompts.js";
import { BAR_ID } from "./bookmarks.js";
import { splitPath, joinPath } from "./util.js";
import { PROVIDERS } from "./providers.js";

const TAXONOMY_SAMPLE_SIZE = 400;
const ASSIGN_BATCH_SIZE = 100;

// Free tiers with tight token-per-minute limits (e.g. Groq) get smaller calls.
function sizesFor(settings) {
  const p = (settings && PROVIDERS[settings.provider]) || {};
  return {
    sample: Number.isInteger(p.taxonomySample) && p.taxonomySample > 0 ? p.taxonomySample : TAXONOMY_SAMPLE_SIZE,
    batch: Number.isInteger(p.batchSize) && p.batchSize > 0 ? p.batchSize : ASSIGN_BATCH_SIZE,
  };
}
const REPAIR_BATCH_SIZE = 25;
const MAX_DEPTH = 2;
const MAX_SEGMENT_LENGTH = 60;
const UNSORTED = "Unsorted";

/**
 * Build an organization plan for the given links.
 *
 * @param {object} opts
 * @param {Array<{id:string,title:string,url:string,path?:string}>} opts.links
 * @param {object} opts.settings            full settings (see storage.getSettings)
 * @param {string[]} [opts.existingFolders] current folder paths (hints for reuse)
 * @param {(p:{stage:string,done:number,total:number,message?:string})=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.instructions]      optional free-text user guidance from the organize page
 * @param {number} [opts.maxTopLevel]       optional override for the taxonomy prompt (default in prompts.js)
 * @returns {Promise<{folders:string[], assignments:{id:string,path:string}[], rootId:string}>}
 */
export async function buildPlan({
  links,
  settings,
  existingFolders = [],
  onProgress,
  signal,
  instructions,
  maxTopLevel,
} = {}) {
  const progress = (stage, done, total, message) => {
    if (typeof onProgress !== "function") return;
    try {
      onProgress({ stage, done, total, message });
    } catch {
      /* a broken progress callback must never break planning */
    }
  };

  // Dedupe input links by id, keep first occurrence & original order.
  const uniqueLinks = [];
  const seenIds = new Set();
  for (const link of Array.isArray(links) ? links : []) {
    if (!link || link.id == null) continue;
    const id = String(link.id);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    uniqueLinks.push({
      id,
      title: typeof link.title === "string" ? link.title : "",
      url: typeof link.url === "string" ? link.url : "",
      ...(typeof link.path === "string" ? { path: link.path } : {}),
    });
  }

  const total = uniqueLinks.length;
  if (total === 0) {
    progress("done", 0, 0, "Nothing to organize");
    return { folders: [], assignments: [], rootId: BAR_ID };
  }

  const registry = new FolderRegistry();

  // ---------- Step 1: taxonomy ----------
  throwIfAborted(signal);
  progress("taxonomy", 0, 1, "Designing folder structure…");

  const sizes = sizesFor(settings);
  const sampled = total > sizes.sample;
  const taxonomyLinks = sampled ? evenSample(uniqueLinks, sizes.sample) : uniqueLinks;

  // NOTE for prompts.js owner: buildPlan forwards the organize page's optional
  // free-text guidance as `instructions` in taxonomyPrompt's options object
  // (alongside `existingFolders` / `maxTopLevel`). We also pass `totalCount`
  // and `sampled` so the prompt can mention them; independently of that, the
  // sample note is appended to the user message below so it is never lost.
  const promptOpts = {
    existingFolders: Array.isArray(existingFolders) ? existingFolders : [],
    totalCount: total,
    sampled,
  };
  if (Number.isFinite(maxTopLevel) && maxTopLevel > 0) promptOpts.maxTopLevel = maxTopLevel;
  if (typeof instructions === "string" && instructions.trim()) {
    promptOpts.instructions = instructions.trim().slice(0, 2000);
  }

  const tp = taxonomyPrompt(taxonomyLinks, promptOpts);
  let taxonomyUser = tp.user;
  if (sampled) {
    taxonomyUser +=
      `\n\nNote: the list above is an evenly spaced sample of ${taxonomyLinks.length} ` +
      `out of ${total} bookmarks in total. Design folders that fit the whole collection.`;
  }

  const taxonomy = await completeJSON({
    system: tp.system,
    user: taxonomyUser,
    schema: TAXONOMY_SCHEMA,
    settings,
    signal,
  });

  const proposed = Array.isArray(taxonomy?.folders) ? taxonomy.folders : [];
  for (const raw of proposed) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    // Taxonomy folders deeper than allowed are clipped to max depth.
    registry.add(clipDepth(norm));
  }
  progress("taxonomy", 1, 1, `${registry.size} folders proposed`);

  // ---------- Step 2: assignment ----------
  const assigned = new Map(); // id -> path
  const batches = chunk(uniqueLinks, sizes.batch);
  let done = 0;
  progress("assign", 0, total, "Assigning bookmarks to folders…");

  for (const batch of batches) {
    throwIfAborted(signal);
    await assignBatch(batch, { registry, assigned, settings, signal });
    done += batch.length;
    progress("assign", Math.min(done, total), total, `Assigned ${assigned.size} of ${total}`);
  }

  // ---------- Step 3: repair missing ----------
  let missing = uniqueLinks.filter((l) => !assigned.has(l.id));
  if (missing.length) {
    const repairTotal = missing.length;
    let repaired = 0;
    progress("repair", 0, repairTotal, `Retrying ${repairTotal} skipped bookmarks…`);
    for (const batch of chunk(missing, REPAIR_BATCH_SIZE)) {
      throwIfAborted(signal);
      await assignBatch(batch, { registry, assigned, settings, signal });
      repaired += batch.length;
      progress("repair", repaired, repairTotal, `Retried ${repaired} of ${repairTotal}`);
    }
    missing = uniqueLinks.filter((l) => !assigned.has(l.id));
    for (const l of missing) assigned.set(l.id, registry.add(UNSORTED));
  }

  // ---------- Build plan ----------
  const assignments = uniqueLinks.map((l) => ({ id: l.id, path: assigned.get(l.id) }));
  const folders = registry.usedFolders(assignments.map((a) => a.path));

  progress("done", total, total, `Plan ready: ${total} links in ${folders.length} folders`);
  return { folders, assignments, rootId: BAR_ID };
}

/* ------------------------------------------------------------------ */

async function assignBatch(batch, { registry, assigned, settings, signal }) {
  const ap = assignPrompt(batch, registry.list());
  let result;
  try {
    result = await completeJSON({
      system: ap.system,
      user: ap.user,
      schema: ASSIGN_SCHEMA,
      settings,
      signal,
    });
  } catch (err) {
    // A malformed/truncated answer for one batch is recoverable: leave those
    // links unassigned so the repair pass (or the Unsorted fallback) handles
    // them. Everything else (auth, network, abort, refusal…) bubbles up.
    if (err instanceof LLMError && err.kind === "bad_response") return;
    throw err;
  }

  const batchIds = new Set(batch.map((l) => l.id));
  const list = Array.isArray(result?.assignments) ? result.assignments : [];
  for (const a of list) {
    if (!a || a.id == null) continue;
    const id = String(a.id).trim();
    if (!batchIds.has(id) || assigned.has(id)) continue; // unknown or duplicate id
    assigned.set(id, resolveAssignedPath(a.path, registry));
  }
}

/** Map a model-supplied path onto the folder registry (or Unsorted). */
function resolveAssignedPath(rawPath, registry) {
  const norm = normalizePath(rawPath);
  if (!norm) return registry.add(UNSORTED);
  const known = registry.get(norm);
  if (known) return known;
  if (splitSegments(norm).length <= MAX_DEPTH) return registry.add(norm);
  return registry.add(UNSORTED);
}

/** Case-insensitive, order-preserving folder registry. */
class FolderRegistry {
  constructor() {
    this.map = new Map(); // lower -> canonical
  }
  get size() {
    return this.map.size;
  }
  get(path) {
    return this.map.get(path.toLowerCase()) || null;
  }
  /** Adds path (and its parents) if missing; returns the canonical spelling. */
  add(path) {
    const segs = splitSegments(path);
    let canonical = "";
    for (let i = 0; i < segs.length; i++) {
      const candidate = joinSegments([...splitSegments(canonical), segs[i]]);
      const key = candidate.toLowerCase();
      if (!this.map.has(key)) this.map.set(key, candidate);
      canonical = this.map.get(key);
    }
    return canonical;
  }
  list() {
    return [...this.map.values()];
  }
  /** Folders that hold assignments, plus their ancestors, in registry order. */
  usedFolders(paths) {
    const needed = new Set();
    for (const p of paths) {
      const segs = splitSegments(p);
      for (let i = 1; i <= segs.length; i++) needed.add(joinSegments(segs.slice(0, i)).toLowerCase());
    }
    return this.list().filter((f) => needed.has(f.toLowerCase()));
  }
}

/* ---------------------------- helpers ----------------------------- */

function splitSegments(path) {
  const parts = typeof splitPath === "function" ? splitPath(String(path ?? "")) : String(path ?? "").split("/");
  return (Array.isArray(parts) ? parts : [])
    .map((s) => String(s).trim())
    .filter(Boolean);
}

function joinSegments(parts) {
  return typeof joinPath === "function" ? joinPath(parts) : parts.join("/");
}

/** Trim segments, collapse whitespace, drop empties and leading root names. */
function normalizePath(raw) {
  if (typeof raw !== "string") return "";
  let segs = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.replace(/\s+/g, " ").trim().slice(0, MAX_SEGMENT_LENGTH).trim())
    .filter(Boolean);
  // Models sometimes prefix the root folder name; paths are relative to the bar.
  if (segs.length > 1 && /^(bookmarks? bar|bookmarks)$/i.test(segs[0])) segs = segs.slice(1);
  return segs.join("/");
}

function clipDepth(path) {
  return splitSegments(path).slice(0, MAX_DEPTH).join("/");
}

/** Pick n items spread evenly across arr (deterministic). */
function evenSample(arr, n) {
  if (arr.length <= n) return arr.slice();
  const out = [];
  const step = arr.length / n;
  for (let i = 0; i < n; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return;
  if (typeof signal.throwIfAborted === "function") signal.throwIfAborted();
  const err = new Error("Aborted");
  err.name = "AbortError";
  throw err;
}
