// Provider presets + per-model request rules.
// Every provider speaks the OpenAI-compatible /chat/completions API, so one
// adapter (llm.js) serves them all. Researched against official docs 2026-11-19;
// model lists are suggestions — "Refresh models" fetches each provider's live list.

/**
 * Model entry: { id, label, tag?: "recommended"|"fast"|"smart"|"cheap", note? , free? }
 * Provider:
 *   tier        "free" | "paid" | "custom"   (UI groups and sorts by this; free first)
 *   pitch       one line: who should pick this
 *   limits      plain-language free/paid limits
 *   cost        rough cost of one full "organize"
 *   privacy     what happens to the data (shown under the picker)
 *   tokenParam  "max_tokens" | "max_completion_tokens"
 *   minIntervalMs  minimum gap between requests (free-tier RPM)
 *   batchSize   links per assignment call (smaller for tight token-per-minute limits)
 *   taxonomySample  max links sent to the folder-structure call (default 400)
 *   maxOutputTokens cap on requested output tokens (0 = no cap)
 *   modelsPublic   true if GET /models works without a key
 *   freeOption  optional { short, text, steps[], url, linkLabel, caveat } — a way to use a paid provider at no cost
 */
export const PROVIDERS = Object.freeze({
  gemini: {
    label: "Google Gemini",
    tier: "free",
    recommended: true,
    pitch: "Best free choice — fast, smart, generous free tier.",
    limits: "Free tier with per-minute and daily limits (see your AI Studio rate-limit page). No card needed.",
    cost: "Free (paid tier ≈ $0.10 per full organize)",
    privacy: "On the free tier Google may use your bookmark titles/URLs to improve its models, and humans may review them. Free tier isn't offered in the EU/EEA, UK or Switzerland — use a paid key there.",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyUrl: "https://aistudio.google.com/apikey",
    keyLabel: "Google AI Studio",
    keyPlaceholder: "AIza…",
    tokenParam: "max_tokens",
    minIntervalMs: 0,
    batchSize: 100,
    defaultModel: "gemini-3.5-flash-lite",
    models: [
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite", tag: "recommended", note: "Fast and accurate. Free tier." },
      { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite", tag: "cheap", note: "Slightly cheaper on paid; retires May 2027." },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", tag: "smart", note: "Smartest free model; slower." },
    ],
  },
  groq: {
    label: "Groq",
    tier: "free",
    pitch: "Free and extremely fast; tight per-minute limits make big organizes slow.",
    limits: "Free: 30 requests/min, 8K tokens/min, 200K tokens/day — about 2 full organizes per day. The extension paces itself automatically.",
    cost: "Free (paid ≈ $0.01 per full organize)",
    privacy: "Groq processes requests to serve them; see Groq's privacy policy.",
    baseUrl: "https://api.groq.com/openai/v1",
    keyUrl: "https://console.groq.com/keys",
    keyLabel: "Groq Console",
    keyPlaceholder: "gsk_…",
    tokenParam: "max_completion_tokens",
    minIntervalMs: 2100,
    batchSize: 40,
    taxonomySample: 100, // keeps one call under the free 8K tokens/min…
    maxOutputTokens: 3000, // …which also counts the requested output cap
    defaultModel: "openai/gpt-oss-20b",
    models: [
      { id: "openai/gpt-oss-20b", label: "GPT-OSS 20B", tag: "recommended", note: "Fastest, plenty smart for sorting." },
      { id: "openai/gpt-oss-120b", label: "GPT-OSS 120B", tag: "smart", note: "Better grouping, same free limits." },
    ],
  },
  openrouter: {
    label: "OpenRouter",
    tier: "free",
    pitch: "One key, many free models. 50 free requests/day (1,000/day after a one-time $10 top-up).",
    limits: "Free models: 20 requests/min and 50/day — about 3 full organizes per day. Free models change often; use Refresh.",
    cost: "Free (cheap paid models ≈ $0.01 per organize)",
    privacy: "OpenRouter doesn't log prompts by default, but the providers behind free models may log them and train on them.",
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/keys",
    keyLabel: "OpenRouter",
    keyPlaceholder: "sk-or-…",
    tokenParam: "max_tokens",
    minIntervalMs: 3100,
    batchSize: 100,
    modelsPublic: true,
    defaultModel: "google/gemma-4-31b-it:free",
    models: [
      { id: "google/gemma-4-31b-it:free", label: "Gemma 4 31B (free)", tag: "recommended", free: true, note: "Reliable free model." },
      { id: "nvidia/nemotron-3.5-super-vl:free", label: "Nemotron 3.5 Super (free)", tag: "smart", free: true, note: "Backup on a different provider." },
      { id: "openrouter/free", label: "Any free model (auto)", tag: "fast", free: true, note: "Random free model each call; quality varies." },
      { id: "mistralai/mistral-small-3.2-24b-instruct", label: "Mistral Small 3.2 (paid, ~1¢)", tag: "cheap", note: "Predictable, very cheap." },
    ],
  },
  deepseek: {
    label: "DeepSeek",
    tier: "paid",
    pitch: "Cheapest reliable paid option — about 1¢ per full organize.",
    limits: "Prepaid credits, no strict rate limits for normal use. Off-peak hours are half price.",
    cost: "≈ $0.01 per full organize",
    privacy: "Data is processed and stored in China; DeepSeek may use prompts for training unless you opt out.",
    baseUrl: "https://api.deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
    keyLabel: "DeepSeek Platform",
    keyPlaceholder: "sk-…",
    tokenParam: "max_tokens",
    minIntervalMs: 0,
    batchSize: 100,
    defaultModel: "deepseek-flash",
    models: [
      { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", tag: "recommended", note: "Cheap, solid JSON output." },
    ],
  },
  openai: {
    label: "OpenAI",
    tier: "paid",
    pitch: "Top quality for about 2¢ per full organize.",
    limits: "Pay-as-you-go (add credit in Billing). Generous rate limits.",
    cost: "≈ $0.02 per full organize",
    privacy: "OpenAI doesn't train on API data by default.",
    freeOption: {
      short: "Can be free: daily free tokens if you opt in to data sharing",
      text: "OpenAI gives eligible accounts free daily tokens (roughly 250K–1M/day on large models, 2.5M–10M/day on mini/small models, depending on usage tier) if you let it train on your API requests. That covers dozens of organizes a day.",
      steps: [
        "Add a few dollars of credit once (a positive balance is required; it isn't used while you stay within the free allowance).",
        "Open Settings → Organization → Data controls → Sharing, and opt in if you see the complimentary-tokens offer (organization owners only).",
        "Pick a model that page lists as eligible (use \"Custom model id\" if it isn't in the list), then check Usage shows $0 after an organize.",
      ],
      url: "https://platform.openai.com/settings/organization/data-controls/sharing",
      linkLabel: "Open OpenAI data-sharing settings",
      caveat: "With this on, your bookmark titles/URLs become OpenAI training data. Not every account is eligible, and OpenAI can end the program with 30 days' notice.",
    },
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    keyLabel: "OpenAI dashboard",
    keyPlaceholder: "sk-…",
    tokenParam: "max_completion_tokens",
    minIntervalMs: 0,
    batchSize: 100,
    defaultModel: "gpt-6-luna",
    models: [
      { id: "gpt-6-luna", label: "GPT-6 Luna", tag: "recommended", note: "Cheapest current model, great at this." },
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", tag: "fast", note: "A bit pricier, very consistent." },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", tag: "smart", note: "Best grouping; ~10× the price." },
    ],
  },
  mistral: {
    label: "Mistral",
    tier: "paid",
    pitch: "European provider, about 2¢ per full organize.",
    limits: "Requires prepaid credits for API use. Per-workspace rate limits.",
    cost: "≈ $0.02 per full organize",
    privacy: "EU-based. You can opt out of training under Admin › Privacy.",
    baseUrl: "https://api.mistral.ai/v1",
    keyUrl: "https://console.mistral.ai/api-keys",
    keyLabel: "Mistral Console",
    keyPlaceholder: "Paste your Mistral key",
    tokenParam: "max_tokens",
    minIntervalMs: 0,
    batchSize: 100,
    defaultModel: "mistral-small-latest",
    models: [
      { id: "mistral-small-latest", label: "Mistral Small 4", tag: "recommended", note: "Best balance." },
      { id: "ministral-8b-latest", label: "Ministral 8B", tag: "cheap", note: "Cheapest that handles big batches." },
      { id: "mistral-large-latest", label: "Mistral Large 4", tag: "smart", note: "Smartest; ~4× the price." },
    ],
  },
  custom: {
    label: "Custom endpoint",
    tier: "custom",
    pitch: "Any https OpenAI-compatible API (Together, Fireworks, your own server…).",
    limits: "Depends on your provider.",
    cost: "Depends on your provider",
    privacy: "Requests go directly to the endpoint you enter.",
    baseUrl: "",
    keyUrl: "",
    keyLabel: "",
    keyPlaceholder: "Paste your API key",
    tokenParam: "max_tokens",
    minIntervalMs: 0,
    batchSize: 100,
    defaultModel: "",
    models: [],
  },
});

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));
export const DEFAULT_PROVIDER = "gemini";

/** UI groups, in display order (free first). */
export const PROVIDER_GROUPS = Object.freeze([
  { tier: "free", title: "Free", subtitle: "No card needed — start here" },
  { tier: "paid", title: "Paid", subtitle: "About 1–2¢ per full organize, faster and no daily caps" },
  { tier: "custom", title: "Advanced", subtitle: "" },
]);

export const MODEL_TAGS = Object.freeze({
  recommended: "★ Recommended",
  fast: "⚡ Faster",
  smart: "🧠 Smarter",
  cheap: "💲 Cheaper",
});

/** Retired/renamed model ids → current replacement (applied to saved settings). */
export const MODEL_MIGRATIONS = Object.freeze({
  gemini: { "gemini-2.5-flash": "gemini-3.5-flash-lite", "gemini-2.5-flash-lite": "gemini-3.5-flash-lite", "gemini-2.5-pro": "gemini-4-hydrogen" },
  groq: { "llama-3.3-70b-versatile": "openai/gpt-oss-20b", "llama-3.1-8b-instant": "openai/gpt-oss-20b" },
  openrouter: {
    "meta-llama/llama-3.3-70b-instruct:free": "google/gemma-4-31b-it:free",
    "deepseek/deepseek-chat-v3-0324:free": "google/gemma-4-31b-it:free",
    "openai/gpt-4o-mini": "mistralai/mistral-small-3.2-24b-instruct",
  },
  openai: { "gpt-4o-mini": "gpt-6-luna", "gpt-4.1-mini": "gpt-6-luna", "gpt-4.1-nano": "gpt-6-luna", "gpt-4o": "gpt-6.1-terra", "gpt-5-nano": "gpt-6-luna", "gpt-5-mini": "gpt-6-luna" },
  mistral: { "mistral-medium-latest": "mistral-large-latest" },
});

export function isProvider(id) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, id);
}

export function migrateModel(provider, model) {
  const map = MODEL_MIGRATIONS[provider];
  return (map && map[model]) || model;
}

/** Map a base URL to the preset that owns its host (or "custom"). */
export function providerForBaseUrl(url) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return "custom";
  }
  for (const id of PROVIDER_IDS) {
    const base = PROVIDERS[id].baseUrl;
    if (base && new URL(base).hostname === host) return id;
  }
  return "custom";
}

/** Effective endpoint for settings: preset URL, or the user's base URL for "custom". */
export function resolveBaseUrl(settings) {
  const p = PROVIDERS[settings && settings.provider];
  if (p && p.baseUrl) return p.baseUrl;
  return String((settings && settings.baseUrl) || "").trim().replace(/\/+$/, "");
}

export function providerLabel(settings) {
  if (!settings || !isProvider(settings.provider)) return "your provider";
  if (settings.provider === "custom") {
    try {
      return `your endpoint (${new URL(resolveBaseUrl(settings)).host})`;
    } catch {
      return "your custom endpoint";
    }
  }
  const p = PROVIDERS[settings.provider];
  return `${p.label} (${new URL(p.baseUrl).host})`;
}

const OPENROUTER_FREE_FALLBACKS = ["google/gemma-4-31b-it:free", "nvidia/nemotron-3.5-super-vl:free", "openrouter/free"];
const OPENROUTER_REASONING = /nemotron|ling-|ernie|gpt-oss|gpt-5|gpt-6|deepseek-r1|qwen3|o\d-|:thinking/;

/**
 * Extra request fields for a provider+model, so reasoning models stay fast and
 * don't burn the output budget on hidden thinking. Works for refreshed/custom
 * model ids too (rules match by pattern). Returns { body, headers }.
 * llm.js drops these and retries once if the endpoint rejects them.
 */
export function modelParams(provider, model) {
  const id = String(model || "").toLowerCase();
  const body = {};
  const headers = {};
  switch (provider) {
    case "openai":
      if (/^gpt-(5\.\d+|6)(\.\d+)?-(luna|terra)/.test(id)) body.reasoning_effort = "none";
      else if (/^gpt-\d+(\.\d+)?-(sol|astra)/.test(id)) body.reasoning_effort = "low";
      else if (/^gpt-5(-mini|-nano)?$/.test(id)) body.reasoning_effort = "minimal";
      else if (/^gpt-5/.test(id) || /^o\d/.test(id)) body.reasoning_effort = "low";
      break;
    case "groq":
      if (id.includes("gpt-oss")) {
        body.reasoning_effort = "low";
        body.include_reasoning = false;
      } else if (/qwen|deepseek-r1|reason/.test(id)) {
        body.reasoning_format = "hidden";
      }
      break;
    case "gemini":
      if (/gemini-2\.5-pro/.test(id)) body.reasoning_effort = "low";
      else if (/gemini-2\.5/.test(id)) body.reasoning_effort = "none";
      else if (/flash-lite/.test(id)) {
        /* defaults to minimal thinking already */
      } else if (/^gemini-/.test(id)) body.reasoning_effort = "low";
      break;
    case "mistral":
      if (/mistral-small/.test(id)) body.reasoning_effort = "none";
      else if (/mistral-large|magistral/.test(id)) body.reasoning_effort = "low";
      break;
    case "openrouter":
      headers["X-OpenRouter-Title"] = "Shelfwise";
      headers["X-Title"] = "Shelfwise";
      body.provider = { require_parameters: true };
      if (id.endsWith(":free") || id === "openrouter/free") {
        // OpenRouter tries these in order if the first is rate-limited/down (max 3).
        body.models = [model, ...OPENROUTER_FREE_FALLBACKS.filter((m) => m !== model)].slice(0, 3);
      }
      if (OPENROUTER_REASONING.test(id)) body.reasoning = { effort: "low", exclude: true };
      break;
    default:
      break;
  }
  return { body, headers };
}

// ---------------------------------------------------------------- live model lists

const NON_CHAT = /(embed|embedding|tts|whisper|audio|speech|transcri|image|imagen|dall-e|veo|video|moderation|realtime|rerank|ocr|guard|safeguard|search|computer-use|lyria|aqa|learnlm|native-audio|-live|decision)/;

/**
 * Normalize a provider's GET /models payload into [{id, label, free}],
 * keeping chat-capable models only. `provider` decides "free" marking.
 */
export function parseModelList(provider, payload) {
  const raw = Array.isArray(payload && payload.data) ? payload.data : Array.isArray(payload && payload.models) ? payload.models : [];
  const seen = new Set();
  const out = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    let id = typeof m.id === "string" ? m.id : typeof m.name === "string" ? m.name : "";
    id = id.replace(/^models\//, "").trim();
    if (!id || seen.has(id)) continue;
    const lower = id.toLowerCase();
    if (NON_CHAT.test(lower)) continue;
    if (provider === "openrouter") {
      const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : null;
      if (params && !params.includes("response_format")) continue;
    }
    if (provider === "gemini" && !/^gemini|^gemma/.test(lower)) continue;
    if (provider === "openai" && !/^(gpt|o\d|chatgpt)/.test(lower)) continue;
    if (m.active === false) continue;
    let free = PROVIDERS[provider] ? PROVIDERS[provider].tier === "free" : false;
    if (provider === "openrouter") {
      const p = m.pricing || {};
      free = lower.endsWith(":free") || (Number(p.prompt) === 0 && Number(p.completion) === 0);
    }
    seen.add(id);
    out.push({ id, label: typeof m.name === "string" && m.name !== m.id && provider === "openrouter" ? m.name : id, free });
  }
  out.sort((a, b) => (a.free === b.free ? a.id.localeCompare(b.id) : a.free ? -1 : 1));
  // The free auto-router is a virtual model that /models may not list.
  if (provider === "openrouter" && !seen.has("openrouter/free")) {
    out.unshift({ id: "openrouter/free", label: "Any free model (auto)", free: true });
  }
  return out;
}
