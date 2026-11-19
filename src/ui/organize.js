// Organize page: intro -> working -> review -> applied.
// All user/LLM-derived strings are rendered with textContent (never innerHTML).

import { getSettings, addSnapshot, listSnapshots, getSnapshot } from "../lib/storage.js";
import {
  BAR_ID, OTHER_ID, MOBILE_ID,
  getAllLinks, getFolderPaths, snapshot, restoreSnapshot, applyPlan,
} from "../lib/bookmarks.js";
import { buildPlan } from "../lib/organizer.js";
import { truncate, escapeHtml } from "../lib/util.js";
import { providerLabel as providerLabelFor } from "../lib/providers.js";

const MAX_DEPTH = 2;
const SLASH_ESCAPE = "∕"; // "∕" used for "/" inside real folder titles
const AUTO_EXPAND_LIMIT = 250; // expand top-level folders by default when plan is small

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  view: "intro",
  settings: null,
  links: [],            // all links (from getAllLinks)
  linkById: new Map(),  // id -> Link
  otherIds: new Set(),  // ids of URL nodes under Other / Mobile
  plan: null,           // { folders, assignments, rootId }
  lastRun: null,        // { links, instructions } used for Regenerate
  abort: null,          // AbortController for buildPlan
  openFolders: new Set(), // lowercase folder paths that are expanded
  renaming: null,       // lowercase path of folder being renamed
  lastSnapshotId: null, // snapshot taken before the last apply
  applyFailed: false,   // apply threw after the snapshot was saved -> offer History in review
  planEdited: false,    // user changed the plan by hand (rename/move/add folder)
  busy: false,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Path helpers (private; mirror util's splitPath/joinPath semantics)
// ---------------------------------------------------------------------------
function parts(path) {
  return String(path ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}
function join(segs) { return segs.join("/"); }
function normPath(path) { return join(parts(path)); }
function keyOf(path) { return normPath(path).toLowerCase(); }
function parentOf(path) { const p = parts(path); p.pop(); return join(p); }
function nameOf(path) { const p = parts(path); return p[p.length - 1] || ""; }
function cleanSegment(name) {
  return String(name ?? "").replace(/\//g, SLASH_ESCAPE).replace(/\s+/g, " ").trim();
}
function hostOf(url) {
  try { return new URL(url).host.replace(/^www\./, ""); } catch { return ""; }
}

// ---------------------------------------------------------------------------
// View switching / messages
// ---------------------------------------------------------------------------
function setView(view) {
  state.view = view;
  for (const v of ["intro", "working", "review", "applied"]) {
    $(`state-${v}`).hidden = v !== view;
  }
  if (view !== "review") state.applyFailed = false;
  const showHistory = view === "intro" || view === "applied" || (view === "review" && state.applyFailed);
  $("history").hidden = !showHistory;
  if (showHistory) refreshHistory();
  window.scrollTo({ top: 0 });
}

const ERROR_TEXT = {
  auth: ["Your API key was rejected", "Check the API key (and that it matches the selected provider) in settings."],
  config: ["Setup needed", "The provider isn't fully configured yet. Add your API key and model in settings."],
  rate_limit: ["The provider is busy or rate-limiting", "Too many requests right now. Wait a minute and try again."],
  refusal: ["The model declined this request", "The model refused to produce a plan. Try again, or simplify your instructions."],
  network: ["Couldn't reach the provider", "Check your internet connection or the base URL in settings, then try again."],
  bad_response: ["Unexpected response from the model", "The model returned something we couldn't use. Try again, or pick a more capable model."],
};

function showError(err, context = "", extra = "") {
  const kind = err && typeof err === "object" ? err.kind : undefined;
  const quota = kind === "rate_limit" && (err.quota || /limit reached/i.test(String(err.message || "")));
  const [title, hint] = quota
    ? ["Free limit reached", "This provider's free limit is used up for now. Try again tomorrow, switch to another free provider in settings, or use a paid key."]
    : ERROR_TEXT[kind] || [context || "Something went wrong", ""];
  $("error-title").textContent = ERROR_TEXT[kind] && context ? `${context}: ${title}` : title;
  const detail = err && err.message ? String(err.message) : String(err ?? "");
  $("error-message").textContent = [hint, detail && detail !== hint ? `Details: ${truncate(detail, 400)}` : "", extra]
    .filter(Boolean).join(" ");
  $("error-settings").hidden = !(kind === "auth" || kind === "config" || quota);
  $("error-box").hidden = false;
  $("error-box").scrollIntoView({ block: "nearest" });
}
function clearError() { $("error-box").hidden = true; }

function showNotice(text) {
  $("notice-text").textContent = text;
  $("notice-box").hidden = false;
}
function clearNotice() { $("notice-box").hidden = true; }

function isAbort(err) {
  return err && (err.name === "AbortError" || err.kind === "aborted" || /abort/i.test(err.message || ""));
}

function openSettings() {
  if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
  else chrome.tabs.create({ url: chrome.runtime.getURL("src/ui/options.html") });
}

function setProgress(barEl, wrapEl, pct) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  barEl.style.width = `${v}%`;
  wrapEl.setAttribute("aria-valuenow", String(v));
}

// ---------------------------------------------------------------------------
// INTRO
// ---------------------------------------------------------------------------
async function collectIds(rootId, into) {
  try {
    const [root] = await chrome.bookmarks.getSubTree(rootId);
    const walk = (n) => {
      if (n.url) into.add(String(n.id));
      if (n.children) n.children.forEach(walk);
    };
    if (root) walk(root);
  } catch {
    // Root may not exist (e.g. no Mobile folder) — ignore.
  }
}

async function countFolders(includeOther) {
  const roots = includeOther ? [BAR_ID, OTHER_ID, MOBILE_ID] : [BAR_ID];
  let total = 0;
  for (const r of roots) {
    try { total += (await getFolderPaths(r)).length; } catch { /* missing root */ }
  }
  return total;
}

function selectedLinks() {
  const include = $("opt-include-other").checked;
  return include ? state.links : state.links.filter((l) => !state.otherIds.has(String(l.id)));
}

async function updateIntroCounts() {
  const include = $("opt-include-other").checked;
  $("stat-links").textContent = String(selectedLinks().length);
  $("stat-folders").textContent = "…";
  const n = await countFolders(include);
  $("stat-folders").textContent = String(n);
  updateGenerateEnabled();
}

function updateGenerateEnabled() {
  const hasKey = !!(state.settings && state.settings.apiKey);
  const count = selectedLinks().length;
  $("btn-generate").disabled = !hasKey || count === 0 || state.busy;
  $("intro-hint").textContent = !hasKey
    ? "Add an API key in settings first."
    : count === 0 ? "No bookmarks to organize." : "";
}

function providerLabel(settings) {
  return providerLabelFor(settings);
}

async function loadIntro() {
  try {
    state.settings = await getSettings();
    $("provider-name").textContent = providerLabel(state.settings);
    $("nokey-box").hidden = !!state.settings.apiKey;

    state.links = await getAllLinks();
    state.linkById = new Map(state.links.map((l) => [String(l.id), l]));
    state.otherIds = new Set();
    await collectIds(OTHER_ID, state.otherIds);
    await collectIds(MOBILE_ID, state.otherIds);
    await updateIntroCounts();
  } catch (err) {
    showError(err, "Couldn't read your bookmarks");
  }
}

// ---------------------------------------------------------------------------
// WORKING
// ---------------------------------------------------------------------------
const STAGE_RANGES = {
  taxonomy: [2, 12],
  assign: [12, 90],
  repair: [90, 98],
  done: [100, 100],
};
const STAGE_LABEL = {
  taxonomy: "Designing a folder structure",
  assign: "Assigning links to folders",
  repair: "Filing a few remaining links",
  done: "Done",
};

function onBuildProgress(p) {
  if (!p || typeof p !== "object") return;
  const [lo, hi] = STAGE_RANGES[p.stage] || [0, 100];
  const frac = Number.isFinite(p.done) && Number.isFinite(p.total) && p.total > 0 ? p.done / p.total : 0;
  setProgress($("progress-bar"), $("progress"), lo + (hi - lo) * Math.min(1, frac));
  let text = p.message ? String(p.message) : (STAGE_LABEL[p.stage] || "Working");
  if (!p.message && p.stage === "assign" && Number.isFinite(p.done) && Number.isFinite(p.total)) {
    text += ` (${p.done} / ${p.total})`;
  }
  $("stage-text").textContent = text;
}

async function generate({ reuseLast = false } = {}) {
  if (state.busy) return;
  clearError();
  clearNotice();
  try {
    state.settings = await getSettings();
  } catch (err) {
    showError(err, "Couldn't load settings");
    return;
  }
  if (!state.settings.apiKey) {
    showError({ kind: "config", message: "No API key set." });
    return;
  }

  const run = reuseLast && state.lastRun
    ? state.lastRun
    : { links: selectedLinks(), instructions: $("opt-instructions").value.trim() };
  if (!run.links.length) {
    showError(new Error("There are no bookmarks to organize."));
    return;
  }
  state.lastRun = run;

  state.busy = true;
  state.abort = new AbortController();
  setProgress($("progress-bar"), $("progress"), 0);
  $("stage-text").textContent = "Starting…";
  $("btn-cancel").disabled = false;
  setView("working");

  try {
    const existingFolders = await getFolderPaths(BAR_ID);
    const plan = await buildPlan({
      links: run.links.map(({ id, title, url, path }) => ({ id: String(id), title, url, path })),
      settings: state.settings,
      existingFolders,
      instructions: run.instructions || undefined,
      onProgress: onBuildProgress,
      signal: state.abort.signal,
    });
    if (state.abort.signal.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
    state.plan = normalizePlan(plan);
    state.planEdited = false;
    state.openFolders = new Set();
    const total = state.plan.assignments.length;
    if (total <= AUTO_EXPAND_LIMIT) {
      for (const f of state.plan.folders) if (parts(f).length === 1) state.openFolders.add(keyOf(f));
    }
    state.renaming = null;
    setView("review");
    renderReview();
  } catch (err) {
    setView(state.plan && reuseLast ? "review" : "intro");
    if (state.view === "review") renderReview();
    if (isAbort(err) || (state.abort && state.abort.signal.aborted)) showNotice("Plan generation cancelled.");
    else showError(err, "Couldn't build a plan");
  } finally {
    state.busy = false;
    state.abort = null;
    updateGenerateEnabled();
  }
}

function cancelGenerate() {
  if (state.abort) {
    $("btn-cancel").disabled = true;
    $("stage-text").textContent = "Cancelling…";
    state.abort.abort();
  }
}

// ---------------------------------------------------------------------------
// Plan normalization & editing
// ---------------------------------------------------------------------------
// Canonicalizes casing (folder names are matched case-insensitively by
// ensureFolderPath), clamps depth, drops unknown/duplicate ids and makes sure
// every assigned path (and its parents) is in `folders`.
function normalizePlan(plan) {
  const canon = new Map(); // lowercase path -> display path
  const canonical = (path) => {
    let segs = parts(path).map(cleanSegmentKeepEscaped);
    if (!segs.length) segs = ["Unsorted"];
    if (segs.length > MAX_DEPTH) segs = segs.slice(0, MAX_DEPTH);
    const out = [];
    for (const s of segs) {
      const k = join([...out, s]).toLowerCase();
      if (!canon.has(k)) canon.set(k, join([...out, s]));
      out.splice(0, out.length, ...parts(canon.get(k)));
    }
    return join(out);
  };

  const folders = [];
  const seenF = new Set();
  const addFolder = (p) => {
    const segs = parts(p);
    for (let i = 1; i <= segs.length; i++) {
      const sub = join(segs.slice(0, i));
      const k = sub.toLowerCase();
      if (!seenF.has(k)) { seenF.add(k); folders.push(sub); }
    }
  };

  for (const f of (plan && Array.isArray(plan.folders) ? plan.folders : [])) {
    if (parts(f).length) addFolder(canonical(f));
  }
  const assignments = [];
  const seenId = new Set();
  for (const a of (plan && Array.isArray(plan.assignments) ? plan.assignments : [])) {
    const id = String(a && a.id);
    if (!state.linkById.has(id) || seenId.has(id)) continue;
    seenId.add(id);
    const path = canonical(a.path);
    addFolder(path);
    assignments.push({ id, path });
  }
  return { folders, assignments, rootId: (plan && plan.rootId) || BAR_ID };
}
function cleanSegmentKeepEscaped(s) { return String(s).replace(/\s+/g, " ").trim(); }

function folderExists(path) {
  const k = keyOf(path);
  return state.plan.folders.some((f) => f.toLowerCase() === k);
}

function addFolderToPlan(rawPath) {
  const segs = String(rawPath ?? "").split("/").map(cleanSegment).filter(Boolean);
  if (!segs.length) return "Enter a folder name.";
  if (segs.length > MAX_DEPTH) return `Folders can be at most ${MAX_DEPTH} levels deep.`;
  // Reuse existing casing for an existing parent.
  if (segs.length === 2) {
    const parent = state.plan.folders.find((f) => f.toLowerCase() === segs[0].toLowerCase());
    if (parent) segs[0] = parent;
  }
  const path = join(segs);
  if (folderExists(path)) return `“${path}” already exists.`;
  if (segs.length === 2 && !folderExists(segs[0])) state.plan.folders.push(segs[0]);
  state.plan.folders.push(path);
  state.openFolders.add(keyOf(segs[0]));
  state.planEdited = true;
  return "";
}

// Renames the folder at `oldPath` (last segment) to `newName`; updates every
// folder and assignment under it. If the new path already exists, merges.
function renameFolder(oldPath, newName) {
  const name = cleanSegment(newName);
  if (!name) return "Folder name can't be empty.";
  const parent = parentOf(oldPath);
  const newPath = parent ? join([parent, name]) : name;
  if (newPath === oldPath) return "";
  const oldK = oldPath.toLowerCase();
  const targetExisting = state.plan.folders.find((f) => f.toLowerCase() === newPath.toLowerCase() && f.toLowerCase() !== oldK);
  const base = targetExisting || newPath;

  const remap = (p) => {
    const pk = p.toLowerCase();
    if (pk === oldK) return base;
    if (pk.startsWith(oldK + "/")) return base + p.slice(oldPath.length);
    return p;
  };
  // Rebuild folders preserving order and de-duplicating (merge case).
  const seen = new Set();
  const folders = [];
  for (const f of state.plan.folders) {
    let nf = remap(f);
    // Reuse casing of an already-present folder if merging.
    const existing = folders.find((x) => x.toLowerCase() === nf.toLowerCase());
    if (existing) nf = existing;
    const k = nf.toLowerCase();
    if (!seen.has(k)) { seen.add(k); folders.push(nf); }
  }
  const casing = new Map(folders.map((f) => [f.toLowerCase(), f]));
  state.plan.folders = folders;
  state.plan.assignments = state.plan.assignments.map((a) => {
    const np = remap(a.path);
    return { id: a.id, path: casing.get(np.toLowerCase()) || np };
  });

  // Keep expansion state.
  const nextOpen = new Set();
  for (const k of state.openFolders) {
    if (k === oldK) nextOpen.add(base.toLowerCase());
    else if (k.startsWith(oldK + "/")) nextOpen.add((base + k.slice(oldK.length)).toLowerCase());
    else nextOpen.add(k);
  }
  state.openFolders = nextOpen;
  state.planEdited = true;
  return "";
}

function moveLink(id, path) {
  const a = state.plan.assignments.find((x) => x.id === id);
  if (a && a.path !== path) { a.path = path; state.planEdited = true; }
}

// ---------------------------------------------------------------------------
// Tree model
// ---------------------------------------------------------------------------
function buildTree(plan) {
  const nodes = new Map(); // lowercase path -> node
  const root = { path: "", name: "", folders: [], links: [], count: 0 };
  const ensure = (path) => {
    const segs = parts(path);
    let parent = root;
    for (let i = 1; i <= segs.length; i++) {
      const p = join(segs.slice(0, i));
      const k = p.toLowerCase();
      let node = nodes.get(k);
      if (!node) {
        node = { path: p, name: segs[i - 1], folders: [], links: [], count: 0, depth: i };
        nodes.set(k, node);
        parent.folders.push(node);
      }
      parent = node;
    }
    return parent;
  };
  for (const f of plan.folders) ensure(f);
  for (const a of plan.assignments) ensure(a.path).links.push(a.id);
  const count = (n) => { n.count = n.links.length + n.folders.reduce((s, c) => s + count(c), 0); return n.count; };
  count(root);
  return { root, nodes };
}

// ---------------------------------------------------------------------------
// REVIEW rendering
// ---------------------------------------------------------------------------
let folderOptionsCache = null;

function folderOptionList() {
  if (folderOptionsCache) return folderOptionsCache;
  folderOptionsCache = [...state.plan.folders].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  return folderOptionsCache;
}

function makeSelect(currentPath, linkTitle) {
  const sel = document.createElement("select");
  sel.className = "org-move";
  sel.setAttribute("aria-label", `Move “${truncate(linkTitle, 60)}” to folder`);
  for (const f of folderOptionList()) {
    const opt = document.createElement("option");
    opt.value = f;
    opt.textContent = parts(f).join(" › ");
    if (f.toLowerCase() === currentPath.toLowerCase()) opt.selected = true;
    sel.appendChild(opt);
  }
  return sel;
}

function renderLinkRow(id, folderPath) {
  const link = state.linkById.get(id);
  const li = document.createElement("li");
  li.className = "org-link";
  li.setAttribute("role", "treeitem");
  li.dataset.id = id;

  const info = document.createElement("div");
  info.className = "org-link-info";
  const title = document.createElement("span");
  title.className = "org-link-title";
  const t = (link && link.title) || (link && link.url) || "(untitled)";
  title.textContent = truncate(t, 140);
  title.title = link ? `${link.title || ""}\n${link.url}` : "";
  const host = document.createElement("span");
  host.className = "org-link-host muted";
  host.textContent = link ? hostOf(link.url) : "";
  info.append(title, host);

  if (link && link.path) {
    const from = document.createElement("span");
    from.className = "org-link-from muted";
    from.textContent = `was in ${truncate(link.path, 60)}`;
    info.appendChild(from);
  }

  const sel = makeSelect(folderPath, t);
  sel.dataset.id = id;
  li.append(info, sel);
  return li;
}

function renderFolder(node) {
  const k = node.path.toLowerCase();
  const det = document.createElement("details");
  det.className = "org-folder";
  det.dataset.path = node.path;
  det.setAttribute("role", "treeitem");
  if (state.openFolders.has(k)) det.open = true;

  const sum = document.createElement("summary");
  sum.className = "org-folder-head";

  if (state.renaming === k) {
    const form = document.createElement("form");
    form.className = "org-rename";
    form.autocomplete = "off";
    const input = document.createElement("input");
    input.type = "text";
    input.value = node.name;
    input.maxLength = 120;
    input.setAttribute("aria-label", `Rename folder ${node.name}`);
    const ok = document.createElement("button");
    ok.type = "submit";
    ok.className = "btn btn-primary org-mini";
    ok.textContent = "Save";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-ghost org-mini";
    cancel.textContent = "Cancel";
    cancel.dataset.action = "rename-cancel";
    form.append(input, ok, cancel);
    form.dataset.path = node.path;
    sum.appendChild(form);
    queueMicrotask(() => { input.focus(); input.select(); });
  } else {
    const icon = document.createElement("span");
    icon.className = "org-folder-icon";
    icon.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "org-folder-name";
    name.textContent = node.name;
    const badge = document.createElement("span");
    badge.className = "badge org-count";
    badge.textContent = String(node.count);
    badge.title = `${node.count} link${node.count === 1 ? "" : "s"}`;
    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "btn btn-ghost org-mini org-rename-btn";
    rename.textContent = "Rename";
    rename.dataset.action = "rename";
    rename.dataset.path = node.path;
    rename.setAttribute("aria-label", `Rename folder ${node.name}`);
    sum.append(icon, name, badge, rename);
  }
  det.appendChild(sum);

  const body = document.createElement("div");
  body.className = "org-folder-body";
  det.appendChild(body);

  const fill = () => {
    if (body.dataset.filled) return;
    body.dataset.filled = "1";
    for (const child of node.folders) body.appendChild(renderFolder(child));
    if (node.links.length) {
      const ul = document.createElement("ul");
      ul.className = "org-links";
      ul.setAttribute("role", "group");
      for (const id of node.links) ul.appendChild(renderLinkRow(id, node.path));
      body.appendChild(ul);
    }
    if (!node.folders.length && !node.links.length) {
      const p = document.createElement("p");
      p.className = "muted org-empty";
      p.textContent = "Empty folder — move links here with the dropdowns.";
      body.appendChild(p);
    }
  };
  if (det.open) fill();
  det.addEventListener("toggle", () => {
    if (det.open) { state.openFolders.add(k); fill(); }
    else state.openFolders.delete(k);
  });
  return det;
}

function renderTree() {
  folderOptionsCache = null;
  const { root } = buildTree(state.plan);
  const tree = $("tree");
  const scrollY = window.scrollY;
  tree.replaceChildren();
  if (!root.folders.length) {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = "The plan is empty.";
    tree.appendChild(p);
  }
  for (const node of root.folders) tree.appendChild(renderFolder(node));
  window.scrollTo({ top: scrollY });
}

async function estimateEmptyFolders(plan) {
  // Simulates applyPlan: a pre-existing folder that currently contains links
  // is removed if, after moving, it holds no links and no surviving subfolders,
  // and it is not a target folder of the plan (bookmark bar only).
  const moved = new Set(plan.assignments.map((a) => a.id));
  const target = new Set();
  for (const f of plan.folders) {
    const segs = parts(f);
    for (let i = 1; i <= segs.length; i++) target.add(join(segs.slice(0, i)).toLowerCase());
  }
  let removed = 0;
  const [tree] = await chrome.bookmarks.getTree();
  // returns {survives, hadContent}
  const visit = (node, relPath, isBar) => {
    let survives = false;
    let hadContent = false;
    for (const c of node.children || []) {
      if (c.url) {
        hadContent = true;
        if (!moved.has(String(c.id))) survives = true;
      } else {
        const title = String(c.title || "").replace(/\//g, SLASH_ESCAPE);
        const r = visit(c, relPath ? `${relPath}/${title}` : title, isBar);
        if (r.hadContent) hadContent = true;
        if (r.survives) survives = true;
      }
    }
    if (isBar && relPath && target.has(relPath.toLowerCase())) survives = true;
    if (relPath && hadContent && !survives) removed++;
    return { survives, hadContent };
  };
  for (const r of tree.children || []) {
    if (String(r.id) === OTHER_ID || String(r.id) === MOBILE_ID || String(r.id) === BAR_ID) {
      visit(r, "", String(r.id) === BAR_ID);
    }
  }
  return removed;
}

let summaryToken = 0;
async function renderSummary() {
  $("sum-links").textContent = String(state.plan.assignments.length);
  $("sum-folders").textContent = String(state.plan.folders.length);
  const token = ++summaryToken;
  $("sum-empty").textContent = "…";
  try {
    const n = await estimateEmptyFolders(state.plan);
    if (token === summaryToken) $("sum-empty").textContent = String(n);
  } catch {
    if (token === summaryToken) $("sum-empty").textContent = "?";
  }
}

function renderReview() {
  if (!state.plan) return;
  renderTree();
  renderSummary();
  $("add-folder-msg").textContent = "";
}

// ---------------------------------------------------------------------------
// Export (Netscape bookmark file of the PLAN)
// ---------------------------------------------------------------------------
function buildNetscapeHtml(plan) {
  const { root } = buildTree(plan);
  const now = Math.floor(Date.now() / 1000);
  const out = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    "<!-- This is an automatically generated file.",
    "     It will be read and overwritten.",
    "     DO NOT EDIT! -->",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
  ];
  const ind = (d) => "    ".repeat(d);
  const writeNode = (node, depth) => {
    out.push(`${ind(depth)}<DT><H3 ADD_DATE="${now}" LAST_MODIFIED="${now}">${escapeHtml(node.name)}</H3>`);
    out.push(`${ind(depth)}<DL><p>`);
    for (const c of node.folders) writeNode(c, depth + 1);
    for (const id of node.links) writeLink(id, depth + 1);
    out.push(`${ind(depth)}</DL><p>`);
  };
  const writeLink = (id, depth) => {
    const l = state.linkById.get(id);
    if (!l) return;
    out.push(`${ind(depth)}<DT><A HREF="${escapeHtml(l.url)}" ADD_DATE="${now}">${escapeHtml(l.title || l.url)}</A>`);
  };
  out.push(`${ind(1)}<DT><H3 ADD_DATE="${now}" LAST_MODIFIED="${now}" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>`);
  out.push(`${ind(1)}<DL><p>`);
  for (const n of root.folders) writeNode(n, 2);
  out.push(`${ind(1)}</DL><p>`);
  out.push("</DL><p>");
  return out.join("\n") + "\n";
}

function exportPlan() {
  try {
    const html = buildNetscapeHtml(state.plan);
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    a.href = url;
    a.download = `shelfwise-plan-${stamp}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    showError(err, "Export failed");
  }
}

// ---------------------------------------------------------------------------
// APPLY
// ---------------------------------------------------------------------------
function setReviewBusy(busy, { showProgress = true } = {}) {
  for (const id of ["btn-apply", "btn-regenerate", "btn-export", "btn-back", "btn-expand-all", "btn-collapse-all"]) {
    $(id).disabled = busy;
  }
  $("tree").classList.toggle("org-disabled", busy);
  $("tree").inert = busy;
  $("add-folder-form").inert = busy;
  if (showProgress || !busy) $("apply-progress").hidden = !(busy && showProgress);
}

function onApplyProgress(p) {
  if (!p || typeof p !== "object") return;
  const done = Number(p.done), total = Number(p.total);
  if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
    setProgress($("apply-progress-bar"), $("apply-progress-el"), 10 + 90 * Math.min(1, done / total));
  }
  const label = p.message || (p.stage ? `${String(p.stage).replace(/[_-]/g, " ")}` : "Applying");
  $("apply-stage-text").textContent = Number.isFinite(done) && Number.isFinite(total) && total > 0
    ? `${label} (${done} / ${total})` : String(label);
}

async function apply() {
  if (state.busy || !state.plan) return;
  if (!state.plan.assignments.length) {
    showError(new Error("The plan has no links to move."));
    return;
  }
  clearError();
  clearNotice();
  state.busy = true;
  state.applyFailed = false;
  $("history").hidden = true;
  setReviewBusy(true);
  setProgress($("apply-progress-bar"), $("apply-progress-el"), 2);
  $("apply-stage-text").textContent = "Saving a snapshot of your current bookmarks…";
  let snapSaved = false;
  try {
    const snap = await snapshot("Before organize");
    await addSnapshot(snap);
    state.lastSnapshotId = snap.id;
    snapSaved = true;
    setProgress($("apply-progress-bar"), $("apply-progress-el"), 10);
    $("apply-stage-text").textContent = "Moving bookmarks…";

    const plan = {
      folders: [...state.plan.folders],
      assignments: state.plan.assignments.map((a) => ({ id: a.id, path: a.path })),
      rootId: state.plan.rootId || BAR_ID,
    };
    const result = (await applyPlan(plan, { onProgress: onApplyProgress })) || {};
    setProgress($("apply-progress-bar"), $("apply-progress-el"), 100);

    const moved = Number(result.moved) || 0;
    const created = Array.isArray(result.createdFolders) ? result.createdFolders.length : Number(result.createdFolders) || 0;
    const removed = Array.isArray(result.removedEmptyFolders) ? result.removedEmptyFolders.length : Number(result.removedEmptyFolders) || 0;
    const skipped = Array.isArray(result.failed) ? result.failed.length : Number(result.skipped) || 0;
    $("applied-summary").textContent =
      `Moved ${moved} bookmark${moved === 1 ? "" : "s"}, created ${created} folder${created === 1 ? "" : "s"}` +
      ` and removed ${removed} empty folder${removed === 1 ? "" : "s"}. A snapshot of your previous layout was saved.`;
    setView("applied");
    if (skipped) {
      showNotice(`${skipped} bookmark${skipped === 1 ? "" : "s"} couldn't be moved and ${skipped === 1 ? "was" : "were"} left in place.`);
    }
  } catch (err) {
    if (snapSaved) {
      // Bookmarks may be partly reorganized: point the user at the snapshot.
      state.applyFailed = true;
      $("history").hidden = false;
      refreshHistory();
      showError(err, "Couldn't apply the plan",
        "Some bookmarks may already have been moved. Your previous layout was saved as “Before organize” — use Restore in History below to undo.");
    } else {
      showError(err, "Couldn't apply the plan", "Nothing was changed.");
    }
  } finally {
    state.busy = false;
    setReviewBusy(false);
  }
}

// ---------------------------------------------------------------------------
// RESTORE / HISTORY
// ---------------------------------------------------------------------------
function fmtDate(ms) {
  try {
    return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch { return String(ms); }
}

async function restoreById(id, label, btn = null) {
  if (state.busy) return;
  const ok = window.confirm(
    `Restore “${label}”?\n\nThis replaces ALL your current bookmarks with this snapshot. ` +
    "A safety snapshot of the current layout is saved first, so you can switch back."
  );
  if (!ok) return;
  clearError();
  state.busy = true;
  updateGenerateEnabled();
  setHistoryBusy(true);
  setReviewBusy(true, { showProgress: false });
  $("btn-undo").disabled = true;
  $("btn-start-over").disabled = true;
  $("opt-include-other").disabled = true;
  const btnText = btn ? btn.textContent : "";
  if (btn) btn.textContent = "Restoring…";
  showNotice("Restoring snapshot… this can take a few seconds for large bookmark collections.");
  let safetySaved = false;
  try {
    // Load the target first: storing the safety snapshot may evict the oldest one.
    const snap = await getSnapshot(id);
    if (!snap || !Array.isArray(snap.tree)) throw new Error("That snapshot could not be found.");
    // Nothing destructive without a stored snapshot first (SPEC §9): persist
    // the current layout BEFORE restoreSnapshot starts removing anything.
    try {
      await addSnapshot(await snapshot("Before restore"));
      safetySaved = true;
    } catch (err) {
      throw Object.assign(new Error(
        `Couldn't save a safety snapshot of your current bookmarks, so nothing was restored. (${err && err.message || err})`
      ), { kind: err && err.kind });
    }
    // restoreSnapshot also takes its own in-memory safety snapshot; ours is
    // already stored, so we don't store that one again (keeps history at 5 useful entries).
    await restoreSnapshot(snap);
    state.lastSnapshotId = null;
    state.plan = null;
    setView("intro");
    showNotice(`Restored “${label}” from ${fmtDate(snap.createdAt)}. Your previous layout was saved as “Before restore” in History.`);
    await loadIntro();
  } catch (err) {
    clearNotice();
    // Fallback: if our own safety snapshot wasn't stored, keep the one
    // restoreSnapshot attached to the error so the pre-restore layout isn't lost.
    if (!safetySaved && err && err.safetySnapshot && Array.isArray(err.safetySnapshot.tree)) {
      try {
        const existing = await listSnapshots();
        if (!existing.some((s) => s.id === err.safetySnapshot.id)) await addSnapshot(err.safetySnapshot);
        safetySaved = true;
      } catch { /* reported below */ }
    }
    if (err && err.partial) {
      // restoreSnapshot finished but some items couldn't be recreated; the old
      // copies of those were kept. Bookmarks DID change, so refresh like success.
      const failures = Array.isArray(err.failures) ? err.failures : [];
      const list = failures.slice(0, 10)
        .map((f) => `${truncate(String(f && f.title || "Untitled"), 80)}${f && f.url ? ` (${truncate(String(f.url), 120)})` : ""}: ${f && f.error || "error"}`)
        .join("; ");
      const more = failures.length > 10 ? ` …and ${failures.length - 10} more.` : "";
      state.lastSnapshotId = null;
      state.plan = null;
      setView("intro");
      showError({ message: err.message }, "Restore mostly completed, with some problems",
        [list ? `Failed items: ${list}.${more}` : "",
         safetySaved ? "The layout from just before this restore is saved as “Before restore” in History." : ""]
          .filter(Boolean).join(" "));
      await loadIntro();
      return;
    }
    showError(err, "Restore failed", safetySaved
      ? "Your bookmarks may be partly restored. The layout from just before this restore is saved as “Before restore” in History."
      : "");
    if (state.view === "review") { $("history").hidden = false; state.applyFailed = true; }
    refreshHistory();
  } finally {
    state.busy = false;
    if (btn && btn.isConnected) btn.textContent = btnText;
    setHistoryBusy(false);
    setReviewBusy(false, { showProgress: false });
    $("btn-undo").disabled = false;
    $("btn-start-over").disabled = false;
    $("opt-include-other").disabled = false;
    updateGenerateEnabled();
  }
}

function setHistoryBusy(busy) {
  for (const b of $("history-list").querySelectorAll("button")) b.disabled = busy;
}

async function undoLast() {
  let id = state.lastSnapshotId;
  let label = "Before organize";
  try {
    const snaps = await listSnapshots();
    const found = id ? snaps.find((s) => s.id === id) : snaps[0];
    if (!found) { showError(new Error("No snapshot available to restore.")); return; }
    id = found.id;
    label = found.label || label;
  } catch (err) {
    showError(err, "Couldn't load snapshots");
    return;
  }
  await restoreById(id, label, $("btn-undo"));
}

async function refreshHistory() {
  const list = $("history-list");
  try {
    const snaps = await listSnapshots();
    list.replaceChildren();
    $("history-empty").textContent = "No snapshots yet.";
    $("history-empty").hidden = snaps.length > 0;
    for (const s of snaps) {
      const li = document.createElement("li");
      li.className = "org-history-item";
      const info = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = s.label || "Snapshot";
      const meta = document.createElement("span");
      meta.className = "muted org-history-meta";
      const count = Number.isFinite(s.count) ? ` · ${s.count} bookmark${s.count === 1 ? "" : "s"}` : "";
      meta.textContent = `${fmtDate(s.createdAt)}${count}`;
      info.append(name, meta);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-ghost";
      btn.textContent = "Restore";
      btn.disabled = state.busy;
      btn.addEventListener("click", () => restoreById(s.id, s.label || "Snapshot", btn));
      li.append(info, btn);
      list.appendChild(li);
    }
  } catch (err) {
    list.replaceChildren();
    $("history-empty").hidden = false;
    $("history-empty").textContent = `Couldn't load history: ${truncate(String(err && err.message || err), 200)}`;
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function wire() {
  $("open-settings").addEventListener("click", openSettings);
  $("nokey-settings").addEventListener("click", openSettings);
  $("error-settings").addEventListener("click", openSettings);
  $("error-dismiss").addEventListener("click", clearError);
  $("notice-dismiss").addEventListener("click", clearNotice);

  $("opt-include-other").addEventListener("change", () => { updateIntroCounts(); });
  $("btn-generate").addEventListener("click", () => generate());
  $("btn-cancel").addEventListener("click", cancelGenerate);

  $("btn-apply").addEventListener("click", apply);
  $("btn-regenerate").addEventListener("click", () => {
    if (state.planEdited && !window.confirm("Regenerate the plan and discard your edits?")) return;
    generate({ reuseLast: true });
  });
  $("btn-export").addEventListener("click", exportPlan);
  $("btn-back").addEventListener("click", () => {
    if (state.plan && !window.confirm("Discard this plan and go back?")) return;
    state.plan = null;
    clearError();
    setView("intro");
  });
  $("btn-expand-all").addEventListener("click", () => {
    for (const f of state.plan.folders) state.openFolders.add(f.toLowerCase());
    renderTree();
  });
  $("btn-collapse-all").addEventListener("click", () => {
    state.openFolders.clear();
    renderTree();
  });

  $("add-folder-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("add-folder-input");
    const err = addFolderToPlan(input.value);
    if (err) { $("add-folder-msg").textContent = err; return; }
    const added = input.value.trim();
    input.value = "";
    renderReview();
    $("add-folder-msg").textContent = `Added “${truncate(added, 80)}”.`;
  });

  const tree = $("tree");
  tree.addEventListener("change", (e) => {
    const sel = e.target.closest("select.org-move");
    if (!sel) return;
    moveLink(sel.dataset.id, sel.value);
    state.openFolders.add(sel.value.toLowerCase());
    const parent = parentOf(sel.value);
    if (parent) state.openFolders.add(parent.toLowerCase());
    renderReview();
  });
  tree.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    if (btn.dataset.action === "rename") {
      e.preventDefault();
      e.stopPropagation();
      state.renaming = btn.dataset.path.toLowerCase();
      renderTree();
    } else if (btn.dataset.action === "rename-cancel") {
      e.preventDefault();
      state.renaming = null;
      renderTree();
    }
  });
  tree.addEventListener("submit", (e) => {
    const form = e.target.closest("form.org-rename");
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector("input");
    const err = renameFolder(form.dataset.path, input.value);
    if (err) {
      input.setCustomValidity(err);
      input.reportValidity();
      input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
      return;
    }
    state.renaming = null;
    renderReview();
  });
  tree.addEventListener("keydown", (e) => {
    const form = e.target.closest && e.target.closest("form.org-rename");
    if (!form) return;
    if (e.key === "Escape") {
      e.preventDefault();
      state.renaming = null;
      renderTree();
    }
  });

  $("btn-undo").addEventListener("click", undoLast);
  $("btn-start-over").addEventListener("click", async () => {
    state.plan = null;
    clearNotice();
    setView("intro");
    await loadIntro();
  });

  window.addEventListener("beforeunload", (e) => {
    if (state.busy || (state.view === "review" && state.plan)) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // Keep the API-key state fresh if the user edits settings in another tab.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.settings && state.view === "intro") {
      getSettings().then((s) => {
        state.settings = s;
        $("provider-name").textContent = providerLabel(s);
        $("nokey-box").hidden = !!s.apiKey;
        updateGenerateEnabled();
      }).catch(() => {});
    }
  });
}

wire();
setView("intro");
loadIntro();
