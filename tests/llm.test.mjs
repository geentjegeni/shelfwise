import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { installChromeMock, mockFetch, jsonResponse, useFastTimers } from "./chrome-mock.js";
import { GEMINI_URL, llmSettings, openaiSettings, openaiCompletion, apiError, userText, systemText } from "./llm-fake.js";

installChromeMock();
const { LLMError, completeJSON, testConnection, listModels, _resetPacing } = await import("../src/lib/llm.js");

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["folders"],
  properties: { folders: { type: "array", items: { type: "string" } } },
};
const req = (settings, over = {}) => ({ system: "You organize bookmarks.", user: "10 | GitHub | https://github.com/", schema: SCHEMA, settings, ...over });

let fetchMock;
let restoreTimers;
beforeEach(() => {
  installChromeMock();
  _resetPacing();
  restoreTimers = useFastTimers();
});
afterEach(() => {
  fetchMock?.restore();
  fetchMock = undefined;
  restoreTimers();
});

async function expectLLMError(promise, kind) {
  let caught;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, `expected an LLMError of kind "${kind}" but the call resolved`);
  assert.ok(caught instanceof LLMError, `expected LLMError, got ${caught?.constructor?.name}: ${caught?.message}`);
  assert.ok(caught instanceof Error);
  assert.equal(caught.kind, kind, `expected kind "${kind}", got "${caught.kind}" (${caught.message})`);
  return caught;
}

// ---------------------------------------------------------------- LLMError

test("LLMError carries status and kind", () => {
  const e = new LLMError("nope", { status: 401, kind: "auth" });
  assert.ok(e instanceof Error);
  assert.equal(e.message, "nope");
  assert.equal(e.status, 401);
  assert.equal(e.kind, "auth");
});

// ---------------------------------------------------------------- presets

test("gemini preset: posts to the Gemini OpenAI-compatible endpoint with max_tokens", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: ["Dev"] }));
  const out = await completeJSON(req(llmSettings(), { maxTokens: 1234 }));
  assert.deepEqual(out, { folders: ["Dev"] });
  const call = fetchMock.calls[0];
  assert.equal(call.url, GEMINI_URL);
  assert.equal(call.headers.get("authorization"), "Bearer AIza-test");
  assert.equal(call.json.model, "gemini-3.5-flash-lite");
  assert.equal(call.json.max_tokens, 1234);
  assert.ok(systemText(call.json).startsWith("You organize bookmarks."));
  assert.equal(userText(call.json), "10 | GitHub | https://github.com/");
  for (const k of ["temperature", "top_p", "output_config"]) assert.ok(!(k in call.json), `must not send ${k}`);
});

for (const [provider, url] of [
  ["groq", "https://api.groq.com/openai/v1/chat/completions"],
  ["openrouter", "https://openrouter.ai/api/v1/chat/completions"],
  ["mistral", "https://api.mistral.ai/v1/chat/completions"],
]) {
  test(`${provider} preset: ignores any stored baseUrl and uses the preset endpoint`, async () => {
    fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
    await completeJSON(req(llmSettings({ provider, model: "m", baseUrl: "https://evil.example.com/v1" })));
    assert.equal(fetchMock.calls[0].url, url);
  });
}

test("custom provider: requires an https base URL", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await expectLLMError(completeJSON(req(llmSettings({ provider: "custom", model: "m", baseUrl: "http://localhost:11434/v1" }))), "config");
  await expectLLMError(completeJSON(req(llmSettings({ provider: "custom", model: "m", baseUrl: "" }))), "config");
  assert.equal(fetchMock.calls.length, 0);
});

test("unknown/legacy provider -> LLMError config", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await expectLLMError(completeJSON(req(llmSettings({ provider: "anthropic" }))), "config");
  assert.equal(fetchMock.calls.length, 0);
});

test("default maxTokens is 8000", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings()));
  assert.equal(fetchMock.calls[0].json.max_tokens, 8000);
});

for (const status of [401, 403]) {
  test(`HTTP ${status} -> LLMError auth without retrying`, async () => {
    fetchMock = mockFetch(() => apiError(status, "invalid x-api-key"));
    const e = await expectLLMError(completeJSON(req(llmSettings())), "auth");
    assert.equal(e.status, status);
    assert.equal(fetchMock.calls.length, 1);
  });
}

test("429 is retried (honouring retry-after) and can then succeed", async () => {
  fetchMock = mockFetch((_c, i) => (i === 0 ? apiError(429, "rate limited", { "retry-after": "1" }) : openaiCompletion({ folders: ["Ok"] })));
  assert.deepEqual(await completeJSON(req(llmSettings())), { folders: ["Ok"] });
  assert.equal(fetchMock.calls.length, 2);
});

test("persistent 429 -> LLMError rate_limit after 4 retries", async () => {
  fetchMock = mockFetch(() => apiError(429, "rate limited", { "retry-after": "0" }));
  const e = await expectLLMError(completeJSON(req(llmSettings())), "rate_limit");
  assert.equal(e.status, 429);
  assert.equal(fetchMock.calls.length, 5);
});

test("persistent 529 (overloaded) -> LLMError rate_limit", async () => {
  fetchMock = mockFetch(() => apiError(529, "overloaded"));
  await expectLLMError(completeJSON(req(llmSettings())), "rate_limit");
  assert.equal(fetchMock.calls.length, 5);
});

test("persistent 5xx -> retried twice then LLMError network", async () => {
  fetchMock = mockFetch(() => apiError(500, "internal"));
  await expectLLMError(completeJSON(req(llmSettings())), "network");
  assert.equal(fetchMock.calls.length, 3);
});

test("transient 5xx then success", async () => {
  fetchMock = mockFetch((_c, i) => (i < 2 ? apiError(503, "unavailable") : openaiCompletion({ folders: ["X"] })));
  assert.deepEqual(await completeJSON(req(llmSettings())), { folders: ["X"] });
  assert.equal(fetchMock.calls.length, 3);
});

test("fetch failure (offline) -> LLMError network", async () => {
  fetchMock = mockFetch(() => {
    throw new TypeError("Failed to fetch");
  });
  await expectLLMError(completeJSON(req(llmSettings())), "network");
});

test("missing API key -> LLMError config without any request", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await expectLLMError(completeJSON(req(llmSettings({ apiKey: "" }))), "config");
  assert.equal(fetchMock.calls.length, 0);
});

test("an aborted signal rejects and does not succeed", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => completeJSON(req(llmSettings(), { signal: ac.signal })));
});

test("the API key never appears in error messages", async () => {
  fetchMock = mockFetch(() => apiError(401, "invalid x-api-key"));
  const e = await expectLLMError(completeJSON(req(llmSettings({ apiKey: "AIza-SUPERSECRET" }))), "auth");
  assert.ok(!String(e.message).includes("SUPERSECRET"));
});

// ---------------------------------------------------------------- OpenAI-compatible

test("openai: request URL, auth header and body follow the contract", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: ["Dev"] }));
  const out = await completeJSON(req(openaiSettings(), { maxTokens: 900 }));
  assert.deepEqual(out, { folders: ["Dev"] });
  const call = fetchMock.calls[0];
  assert.equal(call.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("authorization"), "Bearer sk-openai-test");
  assert.equal(call.headers.get("x-api-key"), null);
  const body = call.json;
  assert.equal(body.model, "gpt-4o-mini");
  assert.equal(body.max_completion_tokens, 900, "OpenAI preset uses max_completion_tokens");
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[1].role, "user");
  assert.equal(body.messages[1].content, "10 | GitHub | https://github.com/");
  const sys = body.messages[0].content;
  assert.ok(sys.includes("You organize bookmarks."));
  assert.ok(sys.includes("Respond with JSON only matching this schema"), "system prompt must carry the schema instruction");
  assert.ok(sys.includes('"folders"'), "schema JSON must be embedded in the system prompt");
  assert.ok(!("output_config" in body));
});

test("custom provider: base URL (with trailing slash) is honoured", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings({ provider: "custom", model: "m", baseUrl: "https://api.together.xyz/v1/" })));
  assert.equal(fetchMock.calls[0].url, "https://api.together.xyz/v1/chat/completions");
  assert.equal(fetchMock.calls[0].json.max_tokens, 8000);
});

test("openai: strips ```json fences before parsing", async () => {
  fetchMock = mockFetch(() => openaiCompletion('```json\n{"folders":["Fenced"]}\n```'));
  assert.deepEqual(await completeJSON(req(openaiSettings())), { folders: ["Fenced"] });
});

test("openai: strips bare ``` fences too", async () => {
  fetchMock = mockFetch(() => openaiCompletion('```\n{"folders":["Bare"]}\n```'));
  assert.deepEqual(await completeJSON(req(openaiSettings())), { folders: ["Bare"] });
});

test("openai: 400 mentioning response_format -> retried once without it", async () => {
  fetchMock = mockFetch((call) =>
    call.json.response_format
      ? jsonResponse({ error: { message: "Invalid parameter: 'response_format' is not supported with this model." } }, { status: 400 })
      : openaiCompletion({ folders: ["Retried"] }),
  );
  assert.deepEqual(await completeJSON(req(openaiSettings())), { folders: ["Retried"] });
  assert.equal(fetchMock.calls.length, 2);
  assert.ok(fetchMock.calls[0].json.response_format);
  assert.ok(!("response_format" in fetchMock.calls[1].json));
});

test("openai: 401 -> LLMError auth", async () => {
  fetchMock = mockFetch(() => jsonResponse({ error: { message: "Incorrect API key provided" } }, { status: 401 }));
  await expectLLMError(completeJSON(req(openaiSettings())), "auth");
  assert.equal(fetchMock.calls.length, 1);
});

test("openai: persistent 429 -> LLMError rate_limit after 4 retries", async () => {
  fetchMock = mockFetch(() => jsonResponse({ error: { message: "Rate limit reached" } }, { status: 429, headers: { "retry-after": "0" } }));
  await expectLLMError(completeJSON(req(openaiSettings())), "rate_limit");
  assert.equal(fetchMock.calls.length, 5);
});

test("openai: non-JSON content -> LLMError bad_response", async () => {
  fetchMock = mockFetch(() => openaiCompletion("I think you should make a Dev folder."));
  await expectLLMError(completeJSON(req(openaiSettings())), "bad_response");
});

// ---------------------------------------------------------------- testConnection

test("testConnection (gemini) resolves {ok:true, model}", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ ok: true }, { model: "gemini-3.5-flash-lite" }));
  const r = await testConnection(llmSettings());
  assert.equal(r.ok, true);
  assert.match(r.model, /gemini-3.5-flash-lite/);
  assert.equal(fetchMock.calls[0].url, GEMINI_URL);
});

test("testConnection (openai) resolves {ok:true, model}", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ ok: true }));
  const r = await testConnection(openaiSettings());
  assert.equal(r.ok, true);
  assert.match(r.model, /gpt-4o-mini/);
});

test("testConnection throws LLMError auth on a bad key", async () => {
  fetchMock = mockFetch(() => apiError(401, "invalid x-api-key"));
  await expectLLMError(testConnection(llmSettings()), "auth");
});

// ---------------------------------------------------------------- model params, quotas, pacing, model lists

test("openai gpt-6-luna sends reasoning_effort none + max_completion_tokens", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(openaiSettings({ model: "gpt-6-luna" }), { maxTokens: 500 }));
  const b = fetchMock.calls[0].json;
  assert.equal(b.reasoning_effort, "none");
  assert.equal(b.max_completion_tokens, 500);
  assert.ok(!("max_tokens" in b));
});

test("groq gpt-oss sends reasoning_effort low + include_reasoning false", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" })));
  const b = fetchMock.calls[0].json;
  assert.equal(b.reasoning_effort, "low");
  assert.equal(b.include_reasoning, false);
  assert.ok("max_completion_tokens" in b);
});

test("mistral small sends reasoning_effort none and max_tokens", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings({ provider: "mistral", model: "mistral-small-latest" })));
  const b = fetchMock.calls[0].json;
  assert.equal(b.reasoning_effort, "none");
  assert.ok("max_tokens" in b);
});

test("gemini flash-lite sends no reasoning param; gemini-4 sends low", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings()));
  assert.ok(!("reasoning_effort" in fetchMock.calls[0].json));
  await completeJSON(req(llmSettings({ model: "gemini-4-hydrogen" })));
  assert.equal(fetchMock.calls[1].json.reasoning_effort, "low");
});

test("openrouter free model: attribution headers, require_parameters and fallback models", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings({ provider: "openrouter", model: "google/gemma-4-31b-it:free" })));
  const c = fetchMock.calls[0];
  assert.equal(c.headers.get("x-openrouter-title"), "Shelfwise");
  assert.deepEqual(c.json.provider, { require_parameters: true });
  assert.equal(c.json.models[0], "google/gemma-4-31b-it:free");
  assert.ok(c.json.models.length <= 3);
  assert.equal(c.json.model, "google/gemma-4-31b-it:free");
});

test("endpoint rejecting a model extra -> retried once without extras", async () => {
  fetchMock = mockFetch((call) =>
    "reasoning_effort" in call.json
      ? jsonResponse({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }, { status: 400 })
      : openaiCompletion({ folders: ["Plain"] }),
  );
  assert.deepEqual(await completeJSON(req(openaiSettings({ model: "gpt-6-luna" }))), { folders: ["Plain"] });
  assert.equal(fetchMock.calls.length, 2);
  assert.ok(!("reasoning_effort" in fetchMock.calls[1].json));
});

test("<think> blocks are stripped before parsing", async () => {
  fetchMock = mockFetch(() => openaiCompletion('<think>hmm, folders…</think>\n{"folders":["T"]}'));
  assert.deepEqual(await completeJSON(req(llmSettings())), { folders: ["T"] });
});

test("daily quota 429 fails fast with a clear message (no retries)", async () => {
  fetchMock = mockFetch(() => jsonResponse({ error: { message: "Rate limit exceeded: free-models-per-day" } }, { status: 429 }));
  const e = await expectLLMError(completeJSON(req(llmSettings({ provider: "openrouter", model: "openrouter/free" }))), "rate_limit");
  assert.equal(fetchMock.calls.length, 1);
  assert.equal(e.quota, true);
  assert.match(e.message, /limit reached on OpenRouter/);
  assert.match(e.message.split(" — Details:")[0], /switch to another free provider/);
});

test("low remaining-token headers make the next request wait for the reset", async () => {
  let t = 0;
  const waits = [];
  const realSetTimeout = globalThis.setTimeout;
  fetchMock = mockFetch(() =>
    jsonResponse(
      { choices: [{ message: { content: '{"folders":[]}' }, finish_reason: "stop" }], model: "m" },
      { headers: { "x-ratelimit-remaining-tokens": "500", "x-ratelimit-reset-tokens": "7.5s" } },
    ),
  );
  globalThis.setTimeout = (fn, ms, ...a) => {
    if (ms >= 1000) waits.push(ms);
    return realSetTimeout(fn, 0, ...a);
  };
  try {
    await completeJSON(req(llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" })));
    await completeJSON(req(llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" })));
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(waits.some((ms) => ms > 5000 && ms <= 7600), `expected a ~7.5s pause, got ${waits}`);
  void t;
});

test("listModels: gemini strips models/ prefix and drops non-chat models", async () => {
  fetchMock = mockFetch(() =>
    jsonResponse({ object: "list", data: [{ id: "models/gemini-3.5-flash-lite" }, { id: "models/text-embedding-005" }, { id: "models/gemini-4-hydrogen" }, { id: "models/imagen-4" }] }),
  );
  const models = await listModels(llmSettings());
  assert.deepEqual(models.map((m) => m.id), ["gemini-3.5-flash-lite", "gemini-4-hydrogen"]);
  assert.equal(fetchMock.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/models");
  assert.equal(fetchMock.calls[0].headers.get("authorization"), "Bearer AIza-test");
});

test("listModels: openrouter works without a key, keeps response_format models, free first", async () => {
  fetchMock = mockFetch(() =>
    jsonResponse({
      data: [
        { id: "a/paid", name: "Paid A", pricing: { prompt: "0.0000001", completion: "0.0000002" }, supported_parameters: ["response_format"] },
        { id: "b/free:free", name: "Free B", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["response_format", "tools"] },
        { id: "c/nojson:free", name: "No JSON", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
      ],
    }),
  );
  const models = await listModels(llmSettings({ provider: "openrouter", apiKey: "" }));
  assert.deepEqual(models.map((m) => [m.id, m.free]), [["openrouter/free", true], ["b/free:free", true], ["a/paid", false]]);
  assert.equal(models[1].label, "Free B");
  assert.equal(fetchMock.calls[0].headers.get("authorization"), null);
});

test("listModels: needs a key for non-public providers", async () => {
  fetchMock = mockFetch(() => jsonResponse({ data: [] }));
  await expectLLMError(listModels(llmSettings({ provider: "groq", apiKey: "" })), "config");
  assert.equal(fetchMock.calls.length, 0);
});

test("listModels: 401 -> auth", async () => {
  fetchMock = mockFetch(() => apiError(401, "bad key"));
  await expectLLMError(listModels(llmSettings({ provider: "groq" })), "auth");
});

// ---------------------------------------------------------------- review fixes

test("gemini array-wrapped 400 'API key not valid' -> auth with the real message", async () => {
  fetchMock = mockFetch(() => jsonResponse([{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } }], { status: 400 }));
  const e = await expectLLMError(completeJSON(req(llmSettings())), "auth");
  assert.match(e.message, /API key not valid/);
});

test("gemini per-minute quota 429 is retried (using 'retry in Xs'), not treated as daily", async () => {
  fetchMock = mockFetch((_c, i) =>
    i === 0
      ? jsonResponse([{ error: { code: 429, message: "You exceeded your current quota. Quota exceeded for metric: generate_content_free_tier_requests, limit: 15. Please retry in 2.5s.", status: "RESOURCE_EXHAUSTED" } }], { status: 429 })
      : openaiCompletion({ folders: ["Ok"] }),
  );
  assert.deepEqual(await completeJSON(req(llmSettings())), { folders: ["Ok"] });
  assert.equal(fetchMock.calls.length, 2);
});

test("gemini daily quota 429 still fails fast", async () => {
  fetchMock = mockFetch(() => jsonResponse([{ error: { code: 429, message: "Quota exceeded for metric: generate_content_free_tier_requests per day", status: "RESOURCE_EXHAUSTED" } }], { status: 429 }));
  const e = await expectLLMError(completeJSON(req(llmSettings())), "rate_limit");
  assert.equal(e.quota, true);
  assert.equal(fetchMock.calls.length, 1);
  assert.match(e.message, /— Details:/);
});

test("groq caps requested output tokens at 3000 (free TPM counts the cap)", async () => {
  fetchMock = mockFetch(() => openaiCompletion({ folders: [] }));
  await completeJSON(req(llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" }), { maxTokens: 8000 }));
  assert.equal(fetchMock.calls[0].json.max_completion_tokens, 3000);
});

test("413 request too large -> rate_limit, not bad_response", async () => {
  fetchMock = mockFetch(() => jsonResponse({ error: { message: "Request too large for model: Limit 8000, Requested 9500 (TPM)" } }, { status: 413 }));
  await expectLLMError(completeJSON(req(llmSettings({ provider: "groq", model: "openai/gpt-oss-20b" }))), "rate_limit");
});

test("openrouter 404 'No endpoints found' -> retried without extras", async () => {
  fetchMock = mockFetch((call) =>
    call.json.provider
      ? jsonResponse({ error: { message: "No endpoints found that can handle the requested parameters." } }, { status: 404 })
      : openaiCompletion({ folders: ["OR"] }),
  );
  assert.deepEqual(await completeJSON(req(llmSettings({ provider: "openrouter", model: "nvidia/nemotron-3.5-super-vl:free" }))), { folders: ["OR"] });
  assert.equal(fetchMock.calls.length, 2);
});

test("plain 404 (bad model) is still a config error, no extra retry", async () => {
  fetchMock = mockFetch(() => jsonResponse({ error: { message: "The model `nope` does not exist" } }, { status: 404 }));
  await expectLLMError(completeJSON(req(openaiSettings({ model: "nope" }))), "config");
  assert.equal(fetchMock.calls.length, 1);
});
