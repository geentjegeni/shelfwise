// Self-tests for the chrome mock, so that lib tests rest on correct Chrome semantics.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock, mockFetch, jsonResponse, useFastTimers } from "./chrome-mock.js";

const tree = () => ({
  bar: [{ title: "F", children: [{ title: "a", url: "https://a.example.com/" }, { title: "b", url: "https://b.example.com/" }, { title: "c", url: "https://c.example.com/" }] }],
  other: [{ title: "o", url: "https://o.example.com/" }],
});

test("roots and ids", async () => {
  installChromeMock();
  const [root] = await chrome.bookmarks.getTree();
  assert.equal(root.id, "0");
  assert.deepEqual(root.children.map((c) => c.id), ["1", "2", "3"]);
  assert.ok(root.children.every((c) => Array.isArray(c.children) && c.parentId === "0"));
});

test("getChildren/get/search omit children; getSubTree is deep", async () => {
  const m = installChromeMock({ tree: tree() });
  const fid = m.findByTitle("F").id;
  const kids = await chrome.bookmarks.getChildren(fid);
  assert.deepEqual(kids.map((k) => k.title), ["a", "b", "c"]);
  assert.deepEqual(kids.map((k) => k.index), [0, 1, 2]);
  const [bar] = await chrome.bookmarks.get("1");
  assert.equal(bar.children, undefined);
  const [sub] = await chrome.bookmarks.getSubTree(fid);
  assert.equal(sub.children.length, 3);
  const found = await chrome.bookmarks.search({ url: "https://o.example.com" });
  assert.equal(found.length, 1);
  assert.equal(found[0].title, "o");
  assert.equal((await chrome.bookmarks.search("example")).length, 4);
  await assert.rejects(() => chrome.bookmarks.get("999"));
});

test("create/move index semantics match Chrome", async () => {
  const m = installChromeMock({ tree: tree() });
  const fid = m.findByTitle("F").id;
  const a = m.findByTitle("a").id;
  // Same-parent move to a later index: Chrome interprets index before removal.
  await chrome.bookmarks.move(a, { parentId: fid, index: 2 });
  assert.deepEqual(m.childTitles(fid), ["b", "a", "c"]);
  await chrome.bookmarks.move(a, { parentId: fid, index: 3 });
  assert.deepEqual(m.childTitles(fid), ["b", "c", "a"]);
  await chrome.bookmarks.move(a, { parentId: fid, index: 0 });
  assert.deepEqual(m.childTitles(fid), ["a", "b", "c"]);
  const n = await chrome.bookmarks.create({ parentId: fid, index: 1, title: "x", url: "https://x.example.com/" });
  assert.equal(typeof n.id, "string");
  assert.deepEqual(m.childTitles(fid), ["a", "x", "b", "c"]);
  await assert.rejects(() => chrome.bookmarks.create({ parentId: fid, index: 99, title: "y" }));
  const d = await chrome.bookmarks.create({ title: "default parent" });
  assert.equal(d.parentId, "2");
});

test("roots are protected; non-empty folders cannot be removed with remove()", async () => {
  const m = installChromeMock({ tree: tree() });
  for (const id of ["0", "1", "2", "3"]) {
    await assert.rejects(() => chrome.bookmarks.remove(id));
    await assert.rejects(() => chrome.bookmarks.removeTree(id));
  }
  await assert.rejects(() => chrome.bookmarks.move("1", { parentId: "2" }));
  const fid = m.findByTitle("F").id;
  await assert.rejects(() => chrome.bookmarks.remove(fid), /non-empty/);
  await assert.rejects(() => chrome.bookmarks.move(fid, { parentId: fid }));
  await chrome.bookmarks.removeTree(fid);
  assert.equal(m.findByTitle("a"), undefined);
  assert.equal(m.removals[0].containedUrls, true);
});

test("callback style works and sets runtime.lastError on failure", async () => {
  installChromeMock();
  const ok = await new Promise((resolve) => chrome.bookmarks.getChildren("1", resolve));
  assert.deepEqual(ok, []);
  const err = await new Promise((resolve) => chrome.bookmarks.get("nope", () => resolve(chrome.runtime.lastError)));
  assert.match(err.message, /Can't find/);
  assert.equal(chrome.runtime.lastError, undefined);
});

test("storage.local get/set/remove semantics and onChanged", async () => {
  const m = installChromeMock({ storage: { a: 1 } });
  const changes = [];
  chrome.storage.onChanged.addListener((c, area) => changes.push([area, c]));
  assert.deepEqual(await chrome.storage.local.get("a"), { a: 1 });
  assert.deepEqual(await chrome.storage.local.get(["a", "b"]), { a: 1 });
  assert.deepEqual(await chrome.storage.local.get({ a: 0, b: 2 }), { a: 1, b: 2 });
  await chrome.storage.local.set({ b: { nested: [1] } });
  const got = await chrome.storage.local.get(null);
  got.b.nested.push(2);
  assert.deepEqual((await chrome.storage.local.get("b")).b, { nested: [1] }, "values are copied");
  await chrome.storage.local.remove("a");
  assert.deepEqual(await chrome.storage.local.get(null), { b: { nested: [1] } });
  assert.equal(changes.length, 2);
  assert.equal(changes[0][0], "local");
  assert.equal(m.storage.sync._data.size, 0);
  assert.equal(await chrome.runtime.sendMessage({ type: "X" }), undefined);
});

test("mockFetch records calls and builds responses", async () => {
  const f = mockFetch(() => jsonResponse({ ok: 1 }, { status: 201 }));
  const res = await fetch("https://api.example.com/x", { method: "POST", headers: { "X-Key": "k" }, body: JSON.stringify({ a: 1 }) });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: 1 });
  assert.equal(f.calls[0].headers.get("x-key"), "k");
  assert.deepEqual(f.calls[0].json, { a: 1 });
  assert.equal(f.calls[0].method, "POST");
  f.restore();
});

test("useFastTimers scales delays and restores", async () => {
  const restore = useFastTimers();
  const start = Date.now();
  await new Promise((r) => setTimeout(r, 5000));
  assert.ok(Date.now() - start < 1000);
  restore();
});
