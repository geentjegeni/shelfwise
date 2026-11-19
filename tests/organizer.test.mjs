import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock, useFastTimers } from "./chrome-mock.js";
import { fakeLLM, llmSettings, apiError, userText, stageOf } from "./llm-fake.js";

installChromeMock();
const { buildPlan } = await import("../src/lib/organizer.js");

const makeLinks = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `L${i + 1}`, title: `Page number ${i + 1}`, url: `https://site${i % 7}.example.com/p/${i + 1}` }));

const FOLDERS = ["Dev", "Dev/Tools", "News", "Reading"];
const pick = (id) => FOLDERS[Number(id.slice(1)) % FOLDERS.length];

let mock;
let fetchMock;
let restoreTimers;
beforeEach(() => {
  mock = installChromeMock();
  restoreTimers = useFastTimers();
});
afterEach(() => {
  fetchMock?.restore();
  fetchMock = undefined;
  restoreTimers();
});

/** Every input link appears exactly once, every path is listed in plan.folders, rootId is "1". */
function assertValidPlan(plan, links) {
  assert.equal(plan.rootId, "1");
  assert.ok(Array.isArray(plan.folders));
  assert.ok(Array.isArray(plan.assignments));
  const ids = plan.assignments.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate ids in plan");
  assert.deepEqual([...ids].sort(), links.map((l) => l.id).sort(), "every link exactly once");
  for (const a of plan.assignments) {
    assert.equal(typeof a.path, "string");
    assert.ok(a.path.trim().length > 0, `empty path for ${a.id}`);
    assert.ok(a.path.split("/").length <= 2, `path deeper than 2: ${a.path}`);
    assert.ok(plan.folders.includes(a.path), `assignment path "${a.path}" missing from plan.folders`);
  }
  for (const f of plan.folders) assert.ok(f.split("/").length <= 2, `folder deeper than 2: ${f}`);
  assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan, "plan must be JSON-serializable");
}

test("small library: one taxonomy call with all links, then assignment", async () => {
  const links = makeLinks(30);
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    return { assignments: ids.map((id) => ({ id, path: pick(id) })) };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
  const stages = fetchMock.calls.map((c) => c.json).map((b) => ({taxonomy:"folders",assign:"assignments",classify:"path"})[stageOf(b)]);
  assert.deepEqual(stages, ["folders", "assignments"]);
  const taxonomyIds = userText(fetchMock.calls[0].json).match(/\bL\d+\b/g);
  assert.equal(new Set(taxonomyIds).size, 30, "all links sent for taxonomy when <= 400");
  for (const a of plan.assignments) assert.equal(a.path, pick(a.id));
  for (const f of FOLDERS) assert.ok(plan.folders.includes(f));
});

test("assignment runs in sequential batches of at most 100 links with assign progress", async () => {
  const links = makeLinks(250);
  const batches = [];
  let inFlight = 0;
  let maxInFlight = 0;
  fetchMock = fakeLLM(async ({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    batches.push(ids.length);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setImmediate(r));
    inFlight--;
    return { assignments: ids.map((id) => ({ id, path: pick(id) })) };
  });
  const progress = [];
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [], onProgress: (p) => progress.push(p) });
  assertValidPlan(plan, links);
  assert.deepEqual(batches, [100, 100, 50]);
  assert.equal(maxInFlight, 1, "assignment batches must be sequential");

  const assign = progress.filter((p) => p.stage === "assign");
  assert.ok(assign.length >= 3, "progress per batch");
  const last = assign[assign.length - 1];
  assert.equal(last.total, 250);
  assert.equal(last.done, 250);
  for (let i = 1; i < assign.length; i++) assert.ok(assign[i].done >= assign[i - 1].done, "done is monotonic");
  assert.ok(progress.some((p) => p.stage === "taxonomy"));
  assert.equal(progress[progress.length - 1].stage, "done");
});

test("large library: taxonomy gets an evenly spread sample of 400 plus the total count", async () => {
  const links = makeLinks(900);
  let taxonomyIds = null;
  let taxonomyText = "";
  fetchMock = fakeLLM(({ stage, ids, user, system }) => {
    if (stage === "taxonomy") {
      taxonomyIds = ids;
      taxonomyText = `${system}\n${user}`;
      return { folders: FOLDERS };
    }
    return { assignments: ids.map((id) => ({ id, path: pick(id) })) };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
  assert.equal(taxonomyIds.length, 400);
  assert.ok(taxonomyText.includes("900"), "taxonomy prompt should mention the total count");
  const nums = taxonomyIds.map((id) => Number(id.slice(1)));
  assert.ok(Math.max(...nums) > 800, "sample must reach the end of the list (spread evenly)");
  assert.ok(Math.min(...nums) <= 10, "sample must start near the beginning");
  const assignCalls = fetchMock.calls.filter((c) => stageOf(c.json) === "assign");
  assert.equal(assignCalls.length, 9, "900 links -> 9 batches of 100");
});

test("links the model skipped are retried once in a repair batch", async () => {
  const links = makeLinks(20);
  const skipped = new Set(["L3", "L7", "L15"]);
  let repairIds = null;
  let assignCalls = 0;
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    assignCalls++;
    if (assignCalls === 1) return { assignments: ids.filter((id) => !skipped.has(id)).map((id) => ({ id, path: "News" })) };
    repairIds = ids;
    return { assignments: ids.map((id) => ({ id, path: "Reading" })) };
  });
  const progress = [];
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [], onProgress: (p) => progress.push(p) });
  assertValidPlan(plan, links);
  assert.deepEqual([...repairIds].sort(), [...skipped].sort(), "repair batch contains exactly the missing ids");
  for (const a of plan.assignments) assert.equal(a.path, skipped.has(a.id) ? "Reading" : "News");
  assert.ok(progress.some((p) => p.stage === "repair"));
});

test("links still missing after repair fall back to Unsorted", async () => {
  const links = makeLinks(10);
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    return { assignments: ids.filter((id) => id !== "L4").map((id) => ({ id, path: "Dev" })) };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
  assert.equal(plan.assignments.find((a) => a.id === "L4").path, "Unsorted");
  assert.ok(plan.folders.includes("Unsorted"));
  const assignCalls = fetchMock.calls.filter((c) => stageOf(c.json) === "assign");
  assert.equal(assignCalls.length, 2, "one assignment batch + exactly one repair attempt");
});

test("unknown paths: depth <= 2 accepted (added to folders), deeper mapped to Unsorted", async () => {
  const links = makeLinks(4);
  fetchMock = fakeLLM(({ stage }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    return {
      assignments: [
        { id: "L1", path: "Dev" },
        { id: "L2", path: "Hobbies/Woodworking" },
        { id: "L3", path: "A/B/C" },
        { id: "L4", path: "Cooking" },
      ],
    };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
  const pathOf = (id) => plan.assignments.find((a) => a.id === id).path;
  assert.equal(pathOf("L1"), "Dev");
  assert.equal(pathOf("L2"), "Hobbies/Woodworking");
  assert.equal(pathOf("L3"), "Unsorted");
  assert.equal(pathOf("L4"), "Cooking");
  assert.ok(plan.folders.includes("Hobbies/Woodworking"));
  assert.ok(plan.folders.includes("Cooking"));
  assert.ok(!plan.folders.some((f) => f.startsWith("A/B")));
});

test("duplicate and hallucinated ids from the model are dropped", async () => {
  const links = makeLinks(5);
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    return {
      assignments: [
        ...ids.map((id) => ({ id, path: "Dev" })),
        { id: "L2", path: "News" },
        { id: "L999", path: "News" },
        { id: "not-a-link", path: "Reading" },
      ],
    };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
  assert.equal(plan.assignments.length, 5);
});

test("duplicate input links are deduped by id", async () => {
  const base = makeLinks(5);
  const links = [...base, { ...base[1] }, { ...base[3] }];
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    return { assignments: ids.map((id) => ({ id, path: "Dev" })) };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, base);
});

test("deep taxonomy folders from the model never leak into the plan", async () => {
  const links = makeLinks(6);
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: ["Dev", "Dev/Tools/CLI", "News"] };
    return { assignments: ids.map((id, i) => ({ id, path: i % 2 ? "Dev/Tools/CLI" : "News" })) };
  });
  const plan = await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  assertValidPlan(plan, links);
});

test("existing folders are offered to the taxonomy step", async () => {
  const links = makeLinks(3);
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: ["Work/Clients"] };
    return { assignments: ids.map((id) => ({ id, path: "Work/Clients" })) };
  });
  await buildPlan({ links, settings: llmSettings(), existingFolders: ["Work/Clients", "Personal"] });
  const first = fetchMock.calls[0].json;
  const text = `${JSON.stringify(first.system)}\n${JSON.stringify(first.messages)}`;
  assert.ok(text.includes("Work/Clients") && text.includes("Personal"));
});

test("buildPlan is pure with respect to bookmarks", async () => {
  mock = installChromeMock({ tree: { bar: [{ title: "Dev", children: [{ title: "x", url: "https://x.example.com/" }] }] } });
  const before = JSON.stringify(mock.dump());
  const links = makeLinks(12);
  fetchMock = fakeLLM(({ stage, ids }) => (stage === "taxonomy" ? { folders: FOLDERS } : { assignments: ids.map((id) => ({ id, path: pick(id) })) }));
  await buildPlan({ links, settings: llmSettings(), existingFolders: ["Dev"] });
  assert.equal(mock.mutations().length, 0);
  assert.equal(JSON.stringify(mock.dump()), before);
});

test("only id/title/url/path of links are sent to the model", async () => {
  const links = makeLinks(3).map((l) => ({ ...l, dateAdded: 1234567890123, secretField: "DO-NOT-SEND" }));
  fetchMock = fakeLLM(({ stage, ids }) => (stage === "taxonomy" ? { folders: FOLDERS } : { assignments: ids.map((id) => ({ id, path: "Dev" })) }));
  await buildPlan({ links, settings: llmSettings(), existingFolders: [] });
  for (const c of fetchMock.calls) {
    assert.ok(!c.body.includes("DO-NOT-SEND"));
    assert.ok(!c.body.includes("1234567890123"));
  }
});

test("an aborted signal stops the pipeline", async () => {
  const links = makeLinks(250);
  const ac = new AbortController();
  let assignCalls = 0;
  fetchMock = fakeLLM(({ stage, ids }) => {
    if (stage === "taxonomy") return { folders: FOLDERS };
    assignCalls++;
    ac.abort();
    return { assignments: ids.map((id) => ({ id, path: "Dev" })) };
  });
  await assert.rejects(() => buildPlan({ links, settings: llmSettings(), existingFolders: [], signal: ac.signal }));
  assert.ok(assignCalls <= 1, "no further batches after abort");
});

test("LLM errors propagate out of buildPlan", async () => {
  const links = makeLinks(3);
  fetchMock = fakeLLM(() => apiError(401, "bad key"));
  await assert.rejects(
    () => buildPlan({ links, settings: llmSettings(), existingFolders: [] }),
    (e) => e.kind === "auth",
  );
});

test("groq preset uses smaller assignment batches and taxonomy sample (free 8K tokens/min)", async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ id: `L${i}`, title: `Link ${i}`, url: `https://ex${i}.com/` }));
  fetchMock = fakeLLM(({ stage, ids }) =>
    stage === "taxonomy" ? { folders: ["Dev"] } : { assignments: ids.map((id) => ({ id, path: "Dev" })) },
  );
  const plan = await buildPlan({ links: many, settings: llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" }), existingFolders: [] });
  assert.equal(plan.assignments.length, 150);
  const calls = fetchMock.calls.map((c) => c.json);
  assert.equal(stageOf(calls[0]), "taxonomy");
  const taxIds = new Set(userText(calls[0]).match(/\bL\d+\b/g));
  assert.ok(taxIds.size <= 100, `taxonomy sample ${taxIds.size} should be <= 100`);
  const assignSizes = calls.filter((b) => stageOf(b) === "assign").map((b) => new Set(userText(b).match(/\bL\d+\b/g)).size);
  assert.ok(assignSizes.every((n) => n <= 40), `batches ${assignSizes}`);
  assert.equal(assignSizes.length, 4);
});
