import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock } from "./chrome-mock.js";

installChromeMock();
const bm = await import("../src/lib/bookmarks.js");
const {
  BAR_ID,
  OTHER_ID,
  MOBILE_ID,
  getAllLinks,
  getFolderPaths,
  ensureFolderPath,
  snapshot,
  restoreSnapshot,
  applyPlan,
  createBookmark,
  moveBookmark,
  removeBookmark,
} = bm;

const fixture = () => ({
  bar: [
    {
      title: "Dev",
      children: [
        { title: "GitHub", url: "https://github.com/" },
        { title: "Tools", children: [{ title: "MDN", url: "https://developer.mozilla.org/" }] },
      ],
    },
    { title: "News", url: "https://news.ycombinator.com/" },
    { title: "Old", children: [{ title: "Recipe", url: "https://recipes.example.com/pasta" }, { title: "Nested Old", children: [{ title: "Deep Link", url: "https://deep.example.com/" }] }] },
    { title: "Was Empty", children: [] },
    { title: "A/B Testing", children: [{ title: "Optimizely", url: "https://optimizely.example.com/" }] },
  ],
  other: [
    { title: "Other Link", url: "https://other.example.com/" },
    { title: "Misc", children: [{ title: "Misc Link", url: "https://misc.example.com/" }] },
  ],
  mobile: [
    { title: "Mobile Link", url: "https://mobile.example.com/" },
    { title: "Phone", children: [{ title: "Phone Link", url: "https://phone.example.com/" }] },
  ],
});

let mock;
const id = (title) => {
  const n = mock.findByTitle(title);
  assert.ok(n, `fixture node "${title}" not found`);
  return n.id;
};
const num = (v) => (Array.isArray(v) ? v.length : Number(v));

beforeEach(() => {
  mock = installChromeMock({ tree: fixture() });
});

// ---------------------------------------------------------------- basics

test("root id constants", () => {
  assert.equal(BAR_ID, "1");
  assert.equal(OTHER_ID, "2");
  assert.equal(MOBILE_ID, "3");
});

test("getAllLinks returns every URL node across all roots with relative paths", async () => {
  const links = await getAllLinks();
  assert.equal(links.length, mock.countUrls());
  for (const l of links) {
    assert.equal(typeof l.id, "string");
    assert.equal(typeof l.title, "string");
    assert.equal(typeof l.url, "string");
  }
  const byTitle = Object.fromEntries(links.map((l) => [l.title, l]));
  assert.equal(byTitle.MDN.path, "Dev/Tools");
  assert.equal(byTitle.GitHub.path, "Dev");
  assert.equal(byTitle.MDN.id, id("MDN"));
  assert.equal(byTitle.MDN.url, "https://developer.mozilla.org/");
  assert.ok(!byTitle.MDN.path.includes("Bookmarks bar"), "bookmark bar prefix must be stripped");
  assert.equal(byTitle["Misc Link"].path, "Other/Misc");
  assert.equal(byTitle["Phone Link"].path, "Mobile/Phone");
  assert.match(byTitle["Other Link"].path, /^Other\/?$/);
  assert.match(byTitle["Mobile Link"].path, /^Mobile\/?$/);
  assert.ok(!byTitle.News.path, "top-level bar link has an empty path");
});

test("getAllLinks only contains Link fields (nothing else about browsing is exposed)", async () => {
  const links = await getAllLinks();
  for (const l of links) {
    for (const key of Object.keys(l)) assert.ok(["id", "title", "url", "path"].includes(key), `unexpected key ${key}`);
  }
});

test("getFolderPaths lists folders under the bar by default, escaping '/' in titles", async () => {
  const paths = await getFolderPaths();
  for (const p of ["Dev", "Dev/Tools", "Old", "Old/Nested Old", "Was Empty", "A∕B Testing"]) {
    assert.ok(paths.includes(p), `missing ${p} in ${JSON.stringify(paths)}`);
  }
  assert.ok(!paths.includes("Misc"), "other-bookmarks folders are not under the bar");
  assert.ok(!paths.some((p) => p.includes("Bookmarks bar")));
});

test("getFolderPaths(rootId) lists folders under another root", async () => {
  assert.deepEqual(await getFolderPaths(OTHER_ID), ["Misc"]);
  assert.deepEqual(await getFolderPaths(MOBILE_ID), ["Phone"]);
});

test("ensureFolderPath returns existing folder ids, matching case-insensitively", async () => {
  const before = mock.countFolders();
  assert.equal(await ensureFolderPath("Dev/Tools"), id("Tools"));
  assert.equal(await ensureFolderPath("dev/TOOLS"), id("Tools"));
  assert.equal(await ensureFolderPath("Dev"), id("Dev"));
  assert.equal(mock.countFolders(), before, "no folders should be created");
});

test("ensureFolderPath creates missing folders under the bar and is idempotent", async () => {
  const before = mock.countFolders();
  const fid = await ensureFolderPath("Reading/Long Reads");
  assert.equal(typeof fid, "string");
  assert.equal(mock.countFolders(), before + 2);
  const node = mock.node(fid);
  assert.equal(node.title, "Long Reads");
  assert.equal(node.url, undefined);
  assert.equal(mock.pathOf(fid), "Reading");
  assert.equal(mock.rootOf(fid), BAR_ID);
  assert.equal(await ensureFolderPath("Reading/Long Reads"), fid);
  assert.equal(mock.countFolders(), before + 2);
});

test("ensureFolderPath reuses existing prefix and resolves escaped slash titles", async () => {
  const before = mock.countFolders();
  const fid = await ensureFolderPath("Dev/Rust");
  assert.equal(mock.node(fid).parentId, id("Dev"));
  assert.equal(mock.countFolders(), before + 1);
  assert.equal(await ensureFolderPath("A∕B Testing"), id("A/B Testing"));
  assert.equal(mock.countFolders(), before + 1);
});

test("ensureFolderPath honours rootId", async () => {
  assert.equal(await ensureFolderPath("Misc", OTHER_ID), id("Misc"));
  const fid = await ensureFolderPath("Archive", OTHER_ID);
  assert.equal(mock.rootOf(fid), OTHER_ID);
});

// ---------------------------------------------------------------- applyPlan validation

async function expectRejectWithoutChanges(plan) {
  const before = JSON.stringify(mock.dump());
  await assert.rejects(() => applyPlan(plan));
  assert.equal(JSON.stringify(mock.dump()), before, "tree must be untouched after a rejected plan");
  assert.equal(mock.mutations().length, 0, "no mutating chrome.bookmarks calls allowed");
}

test("applyPlan rejects unknown ids before touching anything", async () => {
  await expectRejectWithoutChanges({
    folders: ["Reading"],
    assignments: [{ id: id("News"), path: "Reading" }, { id: "99999", path: "Reading" }],
    rootId: "1",
  });
});

test("applyPlan rejects assignments that point at folders", async () => {
  await expectRejectWithoutChanges({
    folders: ["Reading"],
    assignments: [{ id: id("News"), path: "Reading" }, { id: id("Old"), path: "Reading" }],
    rootId: "1",
  });
});

test("applyPlan rejects duplicate ids", async () => {
  await expectRejectWithoutChanges({
    folders: ["Reading", "Dev"],
    assignments: [{ id: id("News"), path: "Reading" }, { id: id("News"), path: "Dev" }],
    rootId: "1",
  });
});

test("applyPlan rejects empty paths", async () => {
  await expectRejectWithoutChanges({
    folders: ["Reading"],
    assignments: [{ id: id("News"), path: "Reading" }, { id: id("GitHub"), path: "" }],
    rootId: "1",
  });
  await expectRejectWithoutChanges({
    folders: ["Reading"],
    assignments: [{ id: id("News"), path: "  " }],
    rootId: "1",
  });
});

// ---------------------------------------------------------------- applyPlan behaviour

const fullPlan = () => ({
  folders: ["Dev", "Dev/Tools", "Reading", "Testing"],
  assignments: [
    { id: id("GitHub"), path: "Dev" },
    { id: id("MDN"), path: "Dev/Tools" },
    { id: id("News"), path: "Reading" },
    { id: id("Recipe"), path: "Reading" },
    { id: id("Optimizely"), path: "Testing" },
    { id: id("Deep Link"), path: "Testing" },
  ],
  rootId: "1",
});

test("applyPlan moves links into the planned folders", async () => {
  const plan = fullPlan();
  const result = await applyPlan(plan);
  assert.ok(result && typeof result === "object");
  assert.ok("moved" in result && "createdFolders" in result && "removedEmptyFolders" in result);
  assert.ok(num(result.createdFolders) >= 2, "Reading and Testing are new");

  assert.equal(mock.pathOf(id("GitHub")), "Dev");
  assert.equal(mock.pathOf(id("MDN")), "Dev/Tools");
  assert.equal(mock.pathOf(id("News")), "Reading");
  assert.equal(mock.pathOf(id("Recipe")), "Reading");
  assert.equal(mock.pathOf(id("Optimizely")), "Testing");
  for (const a of plan.assignments) assert.equal(mock.rootOf(a.id), BAR_ID);
});

test("applyPlan preserves plan order and puts subfolders before links", async () => {
  const plan = fullPlan();
  plan.assignments.splice(3, 1);
  plan.assignments.splice(2, 0, { id: id("Recipe"), path: "Reading" }); // Recipe before News
  await applyPlan(plan);
  assert.deepEqual(mock.childTitles(id("Reading")), ["Recipe", "News"]);
  const devChildren = mock.childTitles(id("Dev"));
  assert.deepEqual(devChildren, ["Tools", "GitHub"], "subfolder Tools first, then links");
});

test("applyPlan removes folders that became empty (recursively), keeps everything else", async () => {
  const result = await applyPlan(fullPlan());
  assert.equal(mock.findByTitle("Old"), undefined, "Old became empty and should be removed");
  assert.equal(mock.findByTitle("Nested Old"), undefined, "Nested Old became empty too (removed bottom-up)");
  assert.equal(mock.findByTitle("A/B Testing"), undefined, "A/B Testing became empty");
  assert.ok(num(result.removedEmptyFolders) >= 2);
  // Non-empty folders survive.
  assert.ok(mock.findByTitle("Dev"));
  assert.ok(mock.findByTitle("Tools"));
  assert.ok(mock.findByTitle("Misc"), "untouched non-empty folder in Other must remain");
  assert.ok(mock.findByTitle("Phone"));
});

test("applyPlan never deletes a bookmark and never removeTree()s a subtree with links", async () => {
  const urlsBefore = mock.urlIds().sort();
  await applyPlan(fullPlan());
  assert.deepEqual(mock.urlIds().sort(), urlsBefore, "every URL node must survive");
  for (const r of mock.removals) {
    assert.equal(r.wasUrl, false, `URL node "${r.title}" was removed`);
    assert.equal(r.containedUrls, false, `removeTree on "${r.title}" which contained links`);
  }
});

test("applyPlan leaves links that are not in the plan where they are", async () => {
  const plan = fullPlan();
  plan.assignments = plan.assignments.filter((a) => a.id !== id("Recipe"));
  await applyPlan(plan);
  assert.equal(mock.pathOf(id("Recipe")), "Old", "Recipe was not in the plan");
  assert.ok(mock.findByTitle("Old"), "Old still holds Recipe and must not be removed");
  assert.equal(mock.pathOf(id("Other Link")), "");
  assert.equal(mock.rootOf(id("Other Link")), OTHER_ID);
  assert.equal(mock.pathOf(id("Misc Link")), "Misc");
  assert.equal(mock.rootOf(id("Mobile Link")), MOBILE_ID);
});

test("applyPlan can pull links from Other/Mobile into the bar and keeps those roots intact", async () => {
  const plan = {
    folders: ["Inbound"],
    assignments: [
      { id: id("Misc Link"), path: "Inbound" },
      { id: id("Phone Link"), path: "Inbound" },
      { id: id("Other Link"), path: "Inbound" },
    ],
    rootId: "1",
  };
  await applyPlan(plan);
  for (const t of ["Misc Link", "Phone Link", "Other Link"]) {
    assert.equal(mock.pathOf(id(t)), "Inbound");
    assert.equal(mock.rootOf(id(t)), BAR_ID);
  }
  assert.equal(mock.findByTitle("Misc"), undefined, "Misc became empty");
  assert.equal(mock.findByTitle("Phone"), undefined, "Phone became empty");
  for (const rootId of ["0", "1", "2", "3"]) assert.ok(mock.node(rootId), `root ${rootId} must exist`);
  for (const r of mock.removals) assert.ok(!["0", "1", "2", "3"].includes(r.id));
});

test("applyPlan creates folders listed in the plan even when deeper than existing ones", async () => {
  await applyPlan({
    folders: ["Dev", "Dev/Rust"],
    assignments: [{ id: id("GitHub"), path: "Dev/Rust" }],
    rootId: "1",
  });
  assert.equal(mock.pathOf(id("GitHub")), "Dev/Rust");
});

test("applyPlan matches existing folder names case-insensitively instead of duplicating", async () => {
  await applyPlan({
    folders: ["dev", "dev/tools"],
    assignments: [{ id: id("News"), path: "dev/tools" }],
    rootId: "1",
  });
  assert.equal(mock.findAllByTitle("Dev").length + mock.findAllByTitle("dev").length, 1);
  assert.equal(mock.node(id("News")).parentId, id("Tools"));
});

test("applyPlan reports progress when onProgress is given", async () => {
  const events = [];
  await applyPlan(fullPlan(), { onProgress: (e) => events.push(e) });
  assert.ok(events.length > 0, "onProgress should be called");
  for (const e of events) assert.equal(typeof e, "object");
});

// ---------------------------------------------------------------- snapshot / restore

function stripIds(nodes) {
  return nodes.map((n) => (n.url ? { title: n.title, url: n.url } : { title: n.title, children: stripIds(n.children || []) }));
}

test("snapshot serializes all three roots without storing it", async () => {
  const s = await snapshot("Before organize");
  assert.match(s.id, /^snap-\d+$/);
  assert.equal(s.label, "Before organize");
  assert.equal(typeof s.createdAt, "number");
  assert.ok(Array.isArray(s.tree));
  const keys = s.tree.map((n) => n.rootKey).sort();
  assert.deepEqual(keys, ["bookmark_bar", "mobile", "other"]);
  const bar = s.tree.find((n) => n.rootKey === "bookmark_bar");
  assert.deepEqual(stripIds(bar.children), mock.dump().bar);
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, "snapshot must be JSON-serializable");
  assert.equal(mock.storage.local._data.size, 0, "snapshot() must not persist anything");
  assert.equal(mock.mutations().length, 0);
});

test("restoreSnapshot round-trips the exact structure and returns a safety snapshot", async () => {
  const original = mock.dump();
  const s = await snapshot("Before organize");

  await applyPlan(fullPlan());
  await createBookmark({ title: "Added later", url: "https://later.example.com/", path: "Later" });
  const mutated = mock.dump();
  assert.notDeepEqual(mutated, original);

  const safety = await restoreSnapshot(s);
  assert.deepEqual(mock.dump(), original, "tree must match the snapshot exactly");

  assert.ok(safety && typeof safety === "object", "restoreSnapshot must return the safety snapshot");
  assert.match(safety.id, /^snap-\d+$/);
  assert.ok(Array.isArray(safety.tree));
  const safetyBar = safety.tree.find((n) => n.rootKey === "bookmark_bar");
  assert.deepEqual(stripIds(safetyBar.children), mutated.bar, "safety snapshot captures the pre-restore state");

  for (const rootId of ["0", "1", "2", "3"]) assert.ok(mock.node(rootId));
});

test("restoreSnapshot of the safety snapshot undoes the restore", async () => {
  const s = await snapshot("A");
  await applyPlan(fullPlan());
  const organized = mock.dump();
  const safety = await restoreSnapshot(s);
  await restoreSnapshot(safety);
  assert.deepEqual(mock.dump(), organized);
});

// ---------------------------------------------------------------- single-bookmark helpers

test("createBookmark creates folders as needed and reports createdFolder", async () => {
  const first = await createBookmark({ title: "Rust Book", url: "https://doc.rust-lang.org/book/", path: "Dev/Rust" });
  assert.equal(typeof first.id, "string");
  assert.equal(first.createdFolder, true);
  assert.equal(mock.node(first.id).url, "https://doc.rust-lang.org/book/");
  assert.equal(mock.node(first.id).title, "Rust Book");
  assert.equal(first.parentId, mock.node(first.id).parentId);
  assert.equal(mock.pathOf(first.id), "Dev/Rust");
  assert.equal(mock.rootOf(first.id), BAR_ID);

  const second = await createBookmark({ title: "Rustlings", url: "https://rustlings.example.com/", path: "dev/rust" });
  assert.equal(second.createdFolder, false);
  assert.equal(second.parentId, first.parentId);
});

test("createBookmark into an existing folder does not create one", async () => {
  const r = await createBookmark({ title: "Docs", url: "https://docs.example.com/", path: "Dev/Tools" });
  assert.equal(r.createdFolder, false);
  assert.equal(r.parentId, id("Tools"));
});

test("moveBookmark moves into a (possibly new) folder path", async () => {
  await moveBookmark(id("News"), "Dev/Tools");
  assert.equal(mock.node(id("News")).parentId, id("Tools"));
  await moveBookmark(id("News"), "Reading");
  assert.equal(mock.pathOf(id("News")), "Reading");
});

test("removeBookmark deletes exactly that bookmark", async () => {
  const before = mock.countUrls();
  const newsId = id("News");
  await removeBookmark(newsId);
  assert.equal(mock.node(newsId), undefined);
  assert.equal(mock.countUrls(), before - 1);
});
