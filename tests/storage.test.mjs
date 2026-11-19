import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock } from "./chrome-mock.js";

installChromeMock();
const storage = await import("../src/lib/storage.js");
const {
  DEFAULT_SETTINGS,
  getSettings,
  saveSettings,
  addSnapshot,
  listSnapshots,
  getSnapshot,
  addRecentSave,
  listRecentSaves,
  updateRecentSave,
  removeRecentSave,
} = storage;

let mock;
beforeEach(() => {
  mock = installChromeMock();
});

const tree = () => [
  { rootKey: "bookmark_bar", title: "Bookmarks bar", children: [{ title: "A", url: "https://a.example.com/" }, { title: "F", children: [{ title: "B", url: "https://b.example.com/" }] }] },
  { rootKey: "other", title: "Other bookmarks", children: [] },
  { rootKey: "mobile", title: "Mobile bookmarks", children: [] },
];
const snap = (i) => ({ id: `snap-${1000 + i}`, createdAt: 1000 + i, label: `Snapshot ${i}`, tree: tree() });
const save = (i, over = {}) => ({
  bookmarkId: String(100 + i),
  title: `Saved ${i}`,
  url: `https://example.com/${i}`,
  path: "Dev",
  createdFolder: false,
  confidence: 0.9,
  at: 1_700_000_000_000 + i,
  ...over,
});

test("DEFAULT_SETTINGS matches the spec", () => {
  assert.equal(DEFAULT_SETTINGS.provider, "gemini");
  assert.equal(DEFAULT_SETTINGS.apiKey, "");
  assert.equal(DEFAULT_SETTINGS.model, "gemini-3.5-flash-lite");
  assert.equal(DEFAULT_SETTINGS.baseUrl, "");
  assert.equal(DEFAULT_SETTINGS.autoCreateFolders, true);
  assert.equal(DEFAULT_SETTINGS.confidenceThreshold, 0.6);
  assert.equal(DEFAULT_SETTINGS.notify, true);
  assert.equal(DEFAULT_SETTINGS.xButton, true);
});

test("getSettings returns defaults when nothing is stored", async () => {
  assert.deepEqual(await getSettings(), DEFAULT_SETTINGS);
});

test("getSettings merges stored values over defaults", async () => {
  mock = installChromeMock({ storage: { settings: { apiKey: "sk-1", confidenceThreshold: 0.8 } } });
  const s = await getSettings();
  assert.equal(s.apiKey, "sk-1");
  assert.equal(s.confidenceThreshold, 0.8);
  assert.equal(s.provider, "gemini");
  assert.equal(s.model, "gemini-3.5-flash-lite");
  assert.equal(s.xButton, true);
});

test("getSettings does not let callers mutate DEFAULT_SETTINGS", async () => {
  const s = await getSettings();
  s.model = "mutated";
  assert.equal(DEFAULT_SETTINGS.model, "gemini-3.5-flash-lite");
  assert.equal((await getSettings()).model, "gemini-3.5-flash-lite");
});

test("saveSettings merges, persists under 'settings' in local storage and returns full settings", async () => {
  const full = await saveSettings({ apiKey: "sk-secret", notify: false });
  assert.equal(full.apiKey, "sk-secret");
  assert.equal(full.notify, false);
  assert.equal(full.model, "gemini-3.5-flash-lite");
  const stored = mock.storage.local._data.get("settings");
  assert.equal(stored.apiKey, "sk-secret");
  assert.equal(stored.notify, false);

  const again = await saveSettings({ model: "gemini-4-hydrogen" });
  assert.equal(again.apiKey, "sk-secret", "earlier values must survive a partial save");
  assert.equal(again.model, "gemini-4-hydrogen");
  assert.deepEqual(await getSettings(), again);
});

test("API key is never written to sync storage", async () => {
  await saveSettings({ apiKey: "sk-secret" });
  assert.equal(mock.storage.sync._data.size, 0);
  assert.ok(!mock.calls.some((c) => c.method.startsWith("storage.sync.set")));
});

test("addSnapshot keeps only the newest 5; listSnapshots is newest first and omits tree", async () => {
  for (let i = 1; i <= 7; i++) await addSnapshot(snap(i));
  const list = await listSnapshots();
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((s) => s.id), ["snap-1007", "snap-1006", "snap-1005", "snap-1004", "snap-1003"]);
  for (const s of list) {
    assert.equal(s.tree, undefined, "list entries must not include the tree");
    assert.equal(typeof s.createdAt, "number");
    assert.equal(typeof s.label, "string");
    assert.equal(typeof s.count, "number");
    assert.ok(s.count >= 0);
  }
});

test("getSnapshot returns the full snapshot including tree; evicted ones are gone", async () => {
  for (let i = 1; i <= 6; i++) await addSnapshot(snap(i));
  const s = await getSnapshot("snap-1006");
  assert.equal(s.id, "snap-1006");
  assert.equal(s.label, "Snapshot 6");
  assert.deepEqual(s.tree, tree());
  assert.ok(!(await getSnapshot("snap-1001")), "oldest snapshot should have been evicted");
  assert.ok(!(await getSnapshot("snap-nope")));
});

test("recent saves: newest first, capped at 20", async () => {
  for (let i = 1; i <= 25; i++) await addRecentSave(save(i));
  const list = await listRecentSaves();
  assert.equal(list.length, 20);
  assert.equal(list[0].bookmarkId, "125");
  assert.equal(list[19].bookmarkId, "106");
  assert.deepEqual(list[0], save(25));
});

test("listRecentSaves returns [] when empty", async () => {
  assert.deepEqual(await listRecentSaves(), []);
});

test("updateRecentSave patches the matching entry only", async () => {
  await addRecentSave(save(1));
  await addRecentSave(save(2));
  await updateRecentSave("101", { path: "Reading", confidence: 1 });
  const list = await listRecentSaves();
  const one = list.find((s) => s.bookmarkId === "101");
  const two = list.find((s) => s.bookmarkId === "102");
  assert.equal(one.path, "Reading");
  assert.equal(one.confidence, 1);
  assert.equal(one.title, "Saved 1");
  assert.equal(two.path, "Dev");
  assert.equal(list.length, 2);
});

test("removeRecentSave removes the matching entry only", async () => {
  await addRecentSave(save(1));
  await addRecentSave(save(2));
  await removeRecentSave("101");
  const list = await listRecentSaves();
  assert.deepEqual(list.map((s) => s.bookmarkId), ["102"]);
  await removeRecentSave("does-not-exist");
  assert.equal((await listRecentSaves()).length, 1);
});

test("recent saves persist under the 'recentSaves' key", async () => {
  await addRecentSave(save(1));
  const stored = mock.storage.local._data.get("recentSaves");
  assert.ok(Array.isArray(stored));
  assert.equal(stored[0].bookmarkId, "101");
});

test("legacy anthropic settings migrate to the default provider without carrying the key", async () => {
  mock = installChromeMock({ storage: { settings: { provider: "anthropic", apiKey: "sk-ant-old", model: "claude-opus-5-5" } } });
  const s = await getSettings();
  assert.equal(s.provider, "gemini");
  assert.equal(s.apiKey, "");
  assert.equal(s.model, "gemini-3.5-flash-lite");
});

test("legacy openai + groq base URL migrates to the groq preset", async () => {
  mock = installChromeMock({ storage: { settings: { provider: "openai", apiKey: "gsk_1", model: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1" } } });
  const s = await getSettings();
  assert.equal(s.provider, "groq");
  assert.equal(s.apiKey, "gsk_1");
});

test("switching provider uses that provider's remembered key, never the previous one", async () => {
  await saveSettings({ provider: "gemini", apiKey: "AIza-1" });
  const g = await saveSettings({ provider: "groq" });
  assert.equal(g.apiKey, "", "gemini key must not leak to groq");
  assert.equal(g.model, "openai/gpt-oss-20b");
  await saveSettings({ apiKey: "gsk_2" });
  const back = await saveSettings({ provider: "gemini" });
  assert.equal(back.apiKey, "AIza-1");
  assert.equal((await saveSettings({ provider: "groq" })).apiKey, "gsk_2");
});

test("clearing the key forgets it for that provider", async () => {
  await saveSettings({ provider: "groq", apiKey: "gsk_9" });
  const cleared = await saveSettings({ apiKey: "" });
  assert.equal(cleared.apiKey, "");
  assert.ok(!("groq" in cleared.apiKeys));
});

test("retired model ids are migrated to their replacement on load", async () => {
  mock = installChromeMock({ storage: { settings: { provider: "openai", apiKey: "sk-1", model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1" } } });
  const s = await getSettings();
  assert.equal(s.provider, "openai");
  assert.equal(s.model, "gpt-6-luna");
  mock = installChromeMock({ storage: { settings: { provider: "groq", apiKey: "gsk", model: "llama-3.3-70b-versatile" } } });
  assert.equal((await getSettings()).model, "openai/gpt-oss-20b");
});

test("model cache: save + read per provider, sanitized", async () => {
  const { getModelCache, saveModelCache } = await import("../src/lib/storage.js");
  assert.deepEqual(await getModelCache(), {});
  await saveModelCache("groq", [{ id: "openai/gpt-oss-20b", label: "x", free: true }, { id: "" }, null]);
  const c = await getModelCache();
  assert.equal(c.groq.models.length, 1);
  assert.equal(c.groq.models[0].id, "openai/gpt-oss-20b");
  assert.equal(typeof c.groq.at, "number");
  await assert.rejects(() => saveModelCache("nope", []));
});

test("legacy openai+groq settings: re-selecting groq keeps the key", async () => {
  mock = installChromeMock({ storage: { settings: { provider: "openai", apiKey: "gsk_legacy", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" } } });
  const s = await saveSettings({ provider: "groq" });
  assert.equal(s.apiKey, "gsk_legacy");
});

test("model cache stores baseUrl for custom endpoints", async () => {
  const { getModelCache, saveModelCache } = await import("../src/lib/storage.js");
  await saveModelCache("custom", [{ id: "m1" }], { baseUrl: "https://api.together.xyz/v1/" });
  assert.equal((await getModelCache()).custom.baseUrl, "https://api.together.xyz/v1");
});
