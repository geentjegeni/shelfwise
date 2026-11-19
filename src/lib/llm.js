// LLM adapter: every supported provider (Gemini, Groq, OpenRouter, Mistral,
// OpenAI, custom) speaks the OpenAI-compatible /chat/completions API.
// Raw fetch only — no SDK, no build step. See SPEC §4.2.

import { PROVIDERS, isProvider, resolveBaseUrl, modelParams, parseModelList } from "./providers.js";

const MAX_RETRIES = 2; // retries after the first attempt (network / 5xx)
const RATE_LIMIT_RETRIES = 4; // 429s get a little more patience (free tiers reset within a minute)
const LOW_TOKENS_THRESHOLD = 3000; // pause until the per-minute token window resets below this
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const MAX_RETRY_AFTER_MS = 60000;
const REQUEST_TIMEOUT_MS = 180000;

const KINDS = new Set(["auth", "rate_limit", "refusal", "network", "bad_response", "config"]);

export class LLMError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, kind?: "auth"|"rate_limit"|"refusal"|"network"|"bad_response"|"config"}} [opts]
   */
  constructor(message, { status, kind } = {}) {
    super(message);
    this.name = "LLMError";
    this.status = typeof status === "number" ? status : undefined;
    this.kind = KINDS.has(kind) ? kind : "bad_response";
  }
}

/** Error thrown when the caller's AbortSignal fires. Still an LLMError (kind "network"),
 *  but with name "AbortError" and `aborted: true` so callers can tell a cancel from a failure. */
function abortError() {
  const err = new LLMError("Request cancelled", { kind: "network" });
  err.name = "AbortError";
  err.aborted = true;
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(abortError());
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfter(headers) {
  const raw = headers && typeof headers.get === "function" ? headers.get("retry-after") : null;
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
  return null;
}

/** "Please retry in 37.5s" / "retryDelay": "38s" hints in error bodies (Gemini sends no Retry-After). */
function retryHintMs(message) {
  const m = String(message || "").match(/retry in (\d+(?:\.\d+)?)\s*s|retryDelay\"?\s*[:=]\s*\"?(\d+(?:\.\d+)?)s/i);
  if (!m) return null;
  const secs = Number(m[1] || m[2]);
  return Number.isFinite(secs) ? Math.min(Math.ceil(secs * 1000) + 250, MAX_RETRY_AFTER_MS) : null;
}

function backoffDelay(attempt, headers, message) {
  const ra = parseRetryAfter(headers);
  if (ra !== null) return ra;
  const hint = retryHintMs(message);
  if (hint !== null) return hint;
  const exp = Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return exp + Math.floor(Math.random() * 250);
}

/** Extract a human-readable message from an error response body. */
function apiErrorMessage(body, fallback) {
  // Gemini's OpenAI-compatible endpoint wraps errors in an array: [{error:{...}}].
  if (Array.isArray(body) && body.length) return apiErrorMessage(body[0], fallback);
  if (body && typeof body === "object") {
    const e = body.error;
    if (e && typeof e === "object" && typeof e.message === "string") return e.message;
    if (typeof e === "string") return e;
    if (typeof body.message === "string") return body.message;
  }
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 300);
  return fallback;
}

function classifyHttpError(status, message) {
  if (status === 400 && /API key not valid|API_KEY_INVALID|invalid api key|incorrect api key/i.test(String(message || ""))) {
    return new LLMError(`Authentication failed: ${message}`, { status: 401, kind: "auth" });
  }
  if (status === 413) {
    return new LLMError(`Request too large for this provider's limits (try a smaller model tier or a paid key): ${message}`, { status, kind: "rate_limit" });
  }
  if (status === 401 || status === 403) {
    return new LLMError(`Authentication failed: ${message}`, { status, kind: "auth" });
  }
  if (status === 429 || status === 529) {
    return new LLMError(`Rate limited or overloaded: ${message}`, { status, kind: "rate_limit" });
  }
  if (status >= 500) {
    return new LLMError(`Provider error (${status}): ${message}`, { status, kind: "network" });
  }
  if (status === 404) {
    return new LLMError(`Not found (check model name / base URL): ${message}`, { status, kind: "config" });
  }
  return new LLMError(`Request rejected (${status}): ${message}`, { status, kind: "bad_response" });
}

function isRetryableStatus(status) {
  return status === 429 || status === 529 || status >= 500;
}

/** A 429 that won't clear within a minute (daily / monthly quota). */
function isQuotaExhausted(message, headers) {
  const m = String(message || "");
  // Per-minute limits (e.g. Gemini's "…quota… Please retry in 37.5s") clear soon: retry instead.
  if (/per[ -]?minute|PerMinute|retry in \d|retryDelay|\bRPM\b|\bTPM\b/i.test(m)) return false;
  const ra = parseRetryAfter(headers);
  if (ra !== null && ra <= MAX_RETRY_AFTER_MS) return false;
  return /per[ -]?day|daily|requests per day|\bRPD\b|tokens per day|\bTPD\b|free-models-per-day|per month|monthly|quota exceeded|exceeded your current quota|insufficient[_ ]quota/i.test(m);
}

// ---------------------------------------------------------------- pacing
// Keeps free tiers happy: a minimum gap between requests per endpoint, plus a
// pause when rate-limit headers say the per-minute token window is nearly spent.

const pacing = new Map(); // baseUrl -> { last: number, notBefore: number }

/** "7.66s", "1m30s", "120ms", "2h", "0.5" (seconds) -> ms, or null. */
function parseDurationMs(raw) {
  if (raw == null) return null;
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) return Math.round(Number(str) * 1000);
  let total = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let m;
  while ((m = re.exec(str))) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === "ms" ? n : m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60000 : n * 3600000;
  }
  return matched ? Math.round(total) : null;
}

async function paceBefore(cfg, signal) {
  const st = pacing.get(cfg.baseUrl);
  if (!st) return;
  const wait = Math.max(st.notBefore - Date.now(), st.last + (cfg.minIntervalMs || 0) - Date.now());
  if (wait > 0) await sleep(Math.min(wait, MAX_RETRY_AFTER_MS), signal);
}

function paceAfter(cfg, headers) {
  const st = pacing.get(cfg.baseUrl) || { last: 0, notBefore: 0 };
  st.last = Date.now();
  const get = (k) => (headers && typeof headers.get === "function" ? headers.get(k) : null);
  const remainingTokens = Number(get("x-ratelimit-remaining-tokens"));
  const resetTokens = parseDurationMs(get("x-ratelimit-reset-tokens"));
  if (Number.isFinite(remainingTokens) && remainingTokens < LOW_TOKENS_THRESHOLD && resetTokens != null && resetTokens <= MAX_RETRY_AFTER_MS) {
    st.notBefore = Math.max(st.notBefore, Date.now() + resetTokens);
  }
  pacing.set(cfg.baseUrl, st);
}

/** Test hook: forget pacing state. */
export function _resetPacing() {
  pacing.clear();
}

/**
 * fetch with retries/backoff + abort + per-attempt timeout.
 * Returns {status, headers, body} for 2xx and for non-retryable errors (caller decides),
 * throws LLMError when retries are exhausted or the network fails.
 */
async function requestJSON(url, init, signal, cfg) {
  let lastErr = null;
  let rateLimitRetries = 0;
  for (let attempt = 0; attempt <= MAX_RETRIES + RATE_LIMIT_RETRIES; attempt++) {
    throwIfAborted(signal);
    if (cfg) await paceBefore(cfg, signal);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);

    let res;
    let text;
    try {
      res = await fetch(url, { ...init, signal: ctrl.signal });
      text = await res.text();
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      const timedOut = ctrl.signal.aborted;
      lastErr = new LLMError(
        timedOut ? "Request timed out" : `Network error: ${(e && e.message) || "fetch failed"}`,
        { kind: "network" }
      );
      if (attempt - rateLimitRetries < MAX_RETRIES) {
        await sleep(backoffDelay(attempt, null), signal);
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }

    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    if (cfg) paceAfter(cfg, res.headers);
    if (res.ok) return { status: res.status, headers: res.headers, body };

    if (isRetryableStatus(res.status)) {
      const message = apiErrorMessage(body, res.statusText || "error");
      if (res.status === 429 && isQuotaExhausted(message, res.headers)) {
        const label = cfg && PROVIDERS[cfg.provider] ? PROVIDERS[cfg.provider].label : "the provider";
        const err = new LLMError(
          `Free/plan limit reached on ${label}. Try again tomorrow when free limits reset, switch to another free provider, or use a paid key. — Details: ${message}`,
          { status: 429, kind: "rate_limit" }
        );
        err.quota = true;
        throw err;
      }
      lastErr = classifyHttpError(res.status, message);
      const isRate = res.status === 429 || res.status === 529;
      const canRetry = isRate ? rateLimitRetries < (cfg ? RATE_LIMIT_RETRIES : MAX_RETRIES) : attempt - rateLimitRetries < MAX_RETRIES;
      if (canRetry) {
        if (isRate) rateLimitRetries++;
        await sleep(backoffDelay(isRate ? rateLimitRetries - 1 : attempt - rateLimitRetries, res.headers, message), signal);
        continue;
      }
      throw lastErr;
    }

    return { status: res.status, headers: res.headers, body };
  }
  throw lastErr || new LLMError("Request failed", { kind: "network" });
}

function stripFences(text) {
  let t = String(text).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const m = t.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```\s*$/);
  if (m) t = m[1].trim();
  return t;
}

function parseJSONObject(text) {
  const t = stripFences(text);
  let parsed;
  try {
    parsed = JSON.parse(t);
  } catch {
    // Last resort: take the outermost {...} span (models occasionally add prose).
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        parsed = JSON.parse(t.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    if (parsed === undefined) {
      throw new LLMError("Model returned invalid JSON", { kind: "bad_response" });
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LLMError("Model returned JSON that is not an object", { kind: "bad_response" });
  }
  return parsed;
}

function validateSettings(settings) {
  if (!settings || typeof settings !== "object") {
    throw new LLMError("Missing settings", { kind: "config" });
  }
  const provider = settings.provider;
  if (!isProvider(provider)) {
    throw new LLMError(`Unknown provider "${provider}" — pick one in settings`, { kind: "config" });
  }
  const preset = PROVIDERS[provider];
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey.trim() : "";
  if (!apiKey) throw new LLMError("No API key configured", { kind: "config" });
  const model = (typeof settings.model === "string" && settings.model.trim()) || preset.defaultModel;
  if (!model) throw new LLMError("No model configured", { kind: "config" });
  const baseUrl = resolveBaseUrl(settings);
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new LLMError("Invalid base URL", { kind: "config" });
  }
  if (u.protocol !== "https:") {
    throw new LLMError("Base URL must use https://", { kind: "config" });
  }
  return { provider, apiKey, model, baseUrl, tokenParam: preset.tokenParam || "max_tokens", minIntervalMs: preset.minIntervalMs || 0, maxOutputTokens: preset.maxOutputTokens || 0 };
}

// ---------------------------------------------------------------- OpenAI-compatible

async function openaiComplete({ system, user, schema, maxTokens, cfg, signal }) {
  const url = `${cfg.baseUrl}/chat/completions`;
  const sys = `${system}\n\nRespond with JSON only matching this schema: ${JSON.stringify(schema)}`;
  let useResponseFormat = true;
  let tokenParam = cfg.tokenParam;
  const extras = modelParams(cfg.provider, cfg.model);
  let useExtras = Object.keys(extras.body).length > 0 || Object.keys(extras.headers).length > 0;

  const send = () => {
    const body = {
      model: cfg.model,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
      [tokenParam]: maxTokens,
    };
    if (useExtras) Object.assign(body, extras.body);
    if (useResponseFormat) body.response_format = { type: "json_object" };
    return requestJSON(
      url,
      {
        method: "POST",
        headers: { ...(useExtras ? extras.headers : {}), "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
      },
      signal,
      cfg
    );
  };

  let res = await send();
  // Compatibility retries (each at most once).
  for (let i = 0; i < 3 && (res.status === 400 || res.status === 422 || res.status === 404); i++) {
    const msg = apiErrorMessage(res.body, "");
    if (res.status === 404 && !(useExtras && /no endpoints found/i.test(msg))) break;
    if (useExtras && /no endpoints found|reasoning|include_reasoning|provider|\bmodels\b|unrecognized|unknown (field|parameter|argument)|extra (fields|inputs)|not permitted/i.test(msg)) {
      useExtras = false; // endpoint rejected a model-specific extra: retry plain
    } else if (useResponseFormat && /response_format/i.test(msg)) {
      useResponseFormat = false;
    } else if (/max_completion_tokens/i.test(msg) || (tokenParam !== "max_tokens" && /unrecognized|unknown|unsupported/i.test(msg))) {
      tokenParam = tokenParam === "max_tokens" ? "max_completion_tokens" : "max_tokens";
    } else {
      break;
    }
    res = await send();
  }
  if (res.status < 200 || res.status >= 300) {
    throw classifyHttpError(res.status, apiErrorMessage(res.body, "error"));
  }

  const data = res.body;
  if (!data || typeof data !== "object") {
    throw new LLMError("Empty or non-JSON response from provider", { status: res.status, kind: "bad_response" });
  }
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  const message = choice && choice.message;
  if (!message) {
    throw new LLMError("Response contained no choices", { status: res.status, kind: "bad_response" });
  }
  if (message.refusal) {
    throw new LLMError("The model declined to answer this request", { status: res.status, kind: "refusal" });
  }
  if (choice.finish_reason === "content_filter") {
    throw new LLMError("Response blocked by the provider's content filter", { status: res.status, kind: "refusal" });
  }
  if (choice.finish_reason === "length") {
    throw new LLMError("Response truncated (max_tokens reached)", { status: res.status, kind: "bad_response" });
  }
  let text = message.content;
  if (Array.isArray(text)) {
    text = text.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  }
  if (typeof text !== "string" || !text.trim()) {
    throw new LLMError("Response was empty", { status: res.status, kind: "bad_response" });
  }
  return { data: parseJSONObject(text), model: data.model || cfg.model };
}

// ---------------------------------------------------------------- public API

async function complete({ system, user, schema, maxTokens = 8000, settings, signal }) {
  throwIfAborted(signal);
  const cfg = validateSettings(settings);
  if (!schema || typeof schema !== "object") {
    throw new LLMError("Missing JSON schema", { kind: "config" });
  }
  const args = {
    system: String(system ?? ""),
    user: String(user ?? ""),
    schema,
    maxTokens: Math.min(
      Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 8000,
      cfg.maxOutputTokens > 0 ? cfg.maxOutputTokens : Infinity // e.g. Groq counts the requested cap against 8K tokens/min
    ),
    cfg,
    signal,
  };
  return openaiComplete(args);
}

/**
 * Send one prompt and return the parsed JSON object. Throws LLMError.
 * @param {{system: string, user: string, schema: object, maxTokens?: number, settings: object, signal?: AbortSignal}} opts
 */
export async function completeJSON({ system, user, schema, maxTokens = 8000, settings, signal } = {}) {
  const { data } = await complete({ system, user, schema, maxTokens, settings, signal });
  return data;
}

/**
 * Fetch the provider's live chat-model list (GET {baseUrl}/models).
 * Key optional only for providers whose list is public (OpenRouter).
 * @returns {Promise<Array<{id:string,label:string,free:boolean}>>}
 */
export async function listModels(settings, { signal } = {}) {
  throwIfAborted(signal);
  if (!settings || !isProvider(settings.provider)) {
    throw new LLMError("Pick a provider first", { kind: "config" });
  }
  const preset = PROVIDERS[settings.provider];
  const apiKey = typeof settings.apiKey === "string" ? settings.apiKey.trim() : "";
  if (!apiKey && !preset.modelsPublic) throw new LLMError("Add your API key first", { kind: "config" });
  const baseUrl = resolveBaseUrl(settings);
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new LLMError("Invalid base URL", { kind: "config" });
  }
  if (u.protocol !== "https:") throw new LLMError("Base URL must use https://", { kind: "config" });
  const headers = { accept: "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await requestJSON(`${baseUrl}/models`, { method: "GET", headers }, signal);
  if (res.status < 200 || res.status >= 300) {
    throw classifyHttpError(res.status, apiErrorMessage(res.body, "error"));
  }
  if (!res.body || typeof res.body !== "object") {
    throw new LLMError("The provider returned an unexpected model list", { status: res.status, kind: "bad_response" });
  }
  return parseModelList(settings.provider, res.body);
}

const PING_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok"],
  properties: { ok: { type: "boolean" } },
};

/** Tiny request to verify key/model/endpoint. Returns {ok:true, model} or throws LLMError. */
export async function testConnection(settings) {
  const { model } = await complete({
    system: "You are a connectivity check. Reply with the JSON object {\"ok\": true}.",
    user: "Ping.",
    schema: PING_SCHEMA,
    maxTokens: 2048,
    settings,
  });
  return { ok: true, model };
}
