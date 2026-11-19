import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock, useFastTimers } from "./chrome-mock.js";
import { fakeLLM, llmSettings, apiError } from "./llm-fake.js";

installChromeMock();
const { classifyLink, smartSave } = await import("../src/lib/classifier.js");

const INBOX = "Inbox (unsorted)";

const fixture = () => ({
  bar: [
    { title: "Dev", children: [{ title: "GitHub", url: "https://github.com/" }, { title: "Tools", children: [] }] },
    { title: "News", children: [{ title: "HN", url: "https://news.ycombinator.com/" }] },
  ],
  other: [{ title: "Old saved", url: "https://old.example.com/article" }],
});

let mock;
let fetchMock;
let restoreTimers;
beforeEach(() => {
  mock = installChromeMock({ tree: fixture() });
  restoreTimers = useFastTimers();
});
afterEach(() => {
  fetchMock?.restore();
  fetchMock = undefined;
  restoreTimers();
});

/** Fake classifier model that always answers `answer`; records prompts. */
function model(answer) {
  const seen = [];
  fetchMock = fakeLLM((ctx) => {
    seen.push(ctx);
    assert.equal(ctx.stage, "classify", "classifier must use CLASSIFY_SCHEMA");
    return answer;
  });
  return seen;
}

const link = { id: "new", title: "Vite docs", url: "https://vitejs.dev/guide/" };

// ---------------------------------------------------------------- classifyLink

test("classifyLink returns the model's classification above the threshold", async () => {
  const seen = model({ path: "Dev/Tools", isNew: false, confidence: 0.92, reason: "Frontend build tool docs" });
  const c = await classifyLink({ link, settings: llmSettings() });
  assert.equal(c.path, "Dev/Tools");
  assert.equal(c.isNew, false);
  assert.equal(c.confidence, 0.92);
  assert.equal(typeof c.reason, "string");
  const prompt = `${seen[0].system}\n${seen[0].user}`;
  assert.ok(prompt.includes("https://vitejs.dev/guide/"));
  for (const f of ["Dev", "Dev/Tools", "News"]) assert.ok(prompt.includes(f), `existing folder ${f} should be offered`);
  assert.equal(mock.mutations().length, 0, "classifyLink must not modify bookmarks");
});

test("confidence below threshold -> Inbox (unsorted), keeping the suggestion in reason", async () => {
  model({ path: "Dev/Tools", isNew: false, confidence: 0.3, reason: "maybe a tool" });
  const c = await classifyLink({ link, settings: llmSettings({ confidenceThreshold: 0.6 }) });
  assert.equal(c.path, INBOX);
  assert.equal(c.confidence, 0.3);
  assert.ok(c.reason.includes("Dev/Tools"), `reason should mention the model's suggestion: ${c.reason}`);
});

test("threshold is read from settings", async () => {
  model({ path: "News", isNew: false, confidence: 0.5, reason: "news site" });
  const c = await classifyLink({ link, settings: llmSettings({ confidenceThreshold: 0.4 }) });
  assert.equal(c.path, "News");
});

test("autoCreateFolders on: a new folder suggestion is kept", async () => {
  model({ path: "Frontend", isNew: true, confidence: 0.85, reason: "new topic" });
  const c = await classifyLink({ link, settings: llmSettings({ autoCreateFolders: true }) });
  assert.equal(c.path, "Frontend");
  assert.equal(c.isNew, true);
});

test("autoCreateFolders off: a non-existing path is replaced by Inbox (unsorted)", async () => {
  model({ path: "Frontend", isNew: true, confidence: 0.95, reason: "new topic" });
  const c = await classifyLink({ link, settings: llmSettings({ autoCreateFolders: false }) });
  assert.equal(c.path, INBOX);
});

test("autoCreateFolders off: an existing path is accepted", async () => {
  model({ path: "Dev/Tools", isNew: false, confidence: 0.95, reason: "tool docs" });
  const c = await classifyLink({ link, settings: llmSettings({ autoCreateFolders: false }) });
  assert.equal(c.path.toLowerCase(), "dev/tools");
});

test("autoCreateFolders off changes the prompt (model told not to invent folders)", async () => {
  const on = model({ path: "Dev", isNew: false, confidence: 0.9, reason: "" });
  await classifyLink({ link, settings: llmSettings({ autoCreateFolders: true }) });
  fetchMock.restore();
  const off = model({ path: "Dev", isNew: false, confidence: 0.9, reason: "" });
  await classifyLink({ link, settings: llmSettings({ autoCreateFolders: false }) });
  assert.notEqual(`${on[0].system}\n${on[0].user}`, `${off[0].system}\n${off[0].user}`);
});

test("paths deeper than 2 levels are not accepted as-is", async () => {
  model({ path: "Dev/Tools/Bundlers", isNew: true, confidence: 0.9, reason: "bundler" });
  const c = await classifyLink({ link, settings: llmSettings() });
  assert.ok(c.path.split("/").length <= 2, `got ${c.path}`);
});

test("context is passed to the model but capped at 1000 chars", async () => {
  const seen = model({ path: "Dev", isNew: false, confidence: 0.9, reason: "" });
  const context = "Q".repeat(5000);
  await classifyLink({ link, context, settings: llmSettings() });
  const body = fetchMock.calls[0].body;
  assert.ok(body.includes("Q".repeat(500)), "context should be included");
  assert.ok(!body.includes("Q".repeat(1001)), "context must be truncated to 1000 chars");
  assert.ok(seen.length === 1);
});

test("classifyLink propagates LLM errors", async () => {
  fetchMock = fakeLLM(() => apiError(401, "bad key"));
  await assert.rejects(() => classifyLink({ link, settings: llmSettings() }), (e) => e.kind === "auth");
});

// ---------------------------------------------------------------- smartSave

test("smartSave classifies, creates the bookmark and records a RecentSave", async () => {
  model({ path: "Dev/Tools", isNew: false, confidence: 0.9, reason: "docs" });
  const before = mock.countUrls();
  const save = await smartSave({ url: "https://vitejs.dev/guide/", title: "Vite docs", settings: llmSettings() });

  assert.equal(typeof save.bookmarkId, "string");
  assert.equal(save.title, "Vite docs");
  assert.equal(save.url, "https://vitejs.dev/guide/");
  assert.equal(save.path, "Dev/Tools");
  assert.equal(save.createdFolder, false);
  assert.equal(save.confidence, 0.9);
  assert.equal(typeof save.at, "number");
  assert.ok(!save.duplicate);

  assert.equal(mock.countUrls(), before + 1);
  const node = mock.node(save.bookmarkId);
  assert.equal(node.url, "https://vitejs.dev/guide/");
  assert.equal(node.parentId, mock.findByTitle("Tools").id);

  const recent = mock.storage.local._data.get("recentSaves");
  assert.ok(Array.isArray(recent) && recent.length === 1);
  assert.equal(recent[0].bookmarkId, save.bookmarkId);
  assert.equal(recent[0].path, "Dev/Tools");
});

test("smartSave creates a new folder when the model proposes one", async () => {
  model({ path: "Frontend/Build", isNew: true, confidence: 0.88, reason: "new" });
  const save = await smartSave({ url: "https://vitejs.dev/guide/", title: "Vite docs", settings: llmSettings() });
  assert.equal(save.path, "Frontend/Build");
  assert.equal(save.createdFolder, true);
  assert.equal(mock.pathOf(save.bookmarkId), "Frontend/Build");
  assert.equal(mock.rootOf(save.bookmarkId), "1");
});

test("smartSave with low confidence files into Inbox (unsorted) on the bar", async () => {
  model({ path: "News", isNew: false, confidence: 0.2, reason: "unsure" });
  const save = await smartSave({ url: "https://random.example.com/x", title: "Something", settings: llmSettings() });
  assert.equal(save.path, INBOX);
  assert.equal(mock.pathOf(save.bookmarkId), INBOX);
  assert.equal(mock.rootOf(save.bookmarkId), "1");
  assert.equal(save.confidence, 0.2);
});

test("smartSave does not duplicate an already-bookmarked URL", async () => {
  model({ path: "Dev", isNew: false, confidence: 0.99, reason: "" });
  const before = mock.countUrls();
  const existing = mock.findByUrl("https://github.com/");
  const save = await smartSave({ url: "https://github.com/", title: "GitHub again", settings: llmSettings() });
  assert.equal(save.duplicate, true);
  assert.equal(save.bookmarkId, existing.id);
  assert.equal(save.url, "https://github.com/");
  assert.equal(typeof save.path, "string");
  assert.equal(mock.countUrls(), before, "no new bookmark");
  assert.ok(!mock.calls.some((c) => c.method === "bookmarks.create"), "no bookmarks.create call");
  assert.ok(mock.calls.some((c) => c.method === "bookmarks.search"), "duplicate detection uses chrome.bookmarks.search");
});

test("duplicate detection also finds bookmarks outside the bar", async () => {
  model({ path: "Dev", isNew: false, confidence: 0.99, reason: "" });
  const before = mock.countUrls();
  const save = await smartSave({ url: "https://old.example.com/article", title: "Old", settings: llmSettings() });
  assert.equal(save.duplicate, true);
  assert.equal(save.bookmarkId, mock.findByUrl("https://old.example.com/article").id);
  assert.equal(mock.countUrls(), before);
});

test("smartSave forwards context (tweet text) to the classifier", async () => {
  model({ path: "Dev", isNew: false, confidence: 0.9, reason: "" });
  await smartSave({ url: "https://x.com/user/status/1", title: "user: cool thread", context: "Thread about Rust lifetimes", settings: llmSettings() });
  assert.ok(fetchMock.calls[0].body.includes("Thread about Rust lifetimes"));
});

test("smartSave does not create a bookmark when classification fails", async () => {
  fetchMock = fakeLLM(() => apiError(401, "bad key"));
  const before = mock.countUrls();
  await assert.rejects(() => smartSave({ url: "https://vitejs.dev/", title: "Vite", settings: llmSettings() }));
  assert.equal(mock.countUrls(), before);
  assert.ok(!mock.storage.local._data.get("recentSaves")?.length);
});
