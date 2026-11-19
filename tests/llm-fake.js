// Helpers that fake LLM provider HTTP responses on top of mockFetch().
import { mockFetch, jsonResponse } from "./chrome-mock.js";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

export const llmSettings = (over = {}) => ({
  provider: "gemini",
  apiKey: "AIza-test",
  model: "gemini-3.5-flash-lite",
  baseUrl: "",
  autoCreateFolders: true,
  confidenceThreshold: 0.6,
  notify: false,
  xButton: true,
  ...over,
});

export const openaiSettings = (over = {}) => ({
  ...llmSettings(),
  provider: "openai",
  apiKey: "sk-openai-test",
  model: "gpt-4o-mini",
  ...over,
});

/** A successful OpenAI chat completion whose message content is `content` (string) or JSON of obj. */
export function openaiCompletion(objOrContent, { model = "gpt-4o-mini" } = {}) {
  const content = typeof objOrContent === "string" ? objOrContent : JSON.stringify(objOrContent);
  return jsonResponse({
    id: "chatcmpl-test",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  });
}

export function apiError(status, message = "error", headers = {}) {
  return jsonResponse({ type: "error", error: { type: "api_error", message } }, { status, headers });
}

/** Concatenate the text of the user message(s) in a chat-completions request body. */
export function userText(body) {
  const msgs = (body?.messages || []).filter((m) => m.role === "user");
  return msgs
    .map((m) => (typeof m.content === "string" ? m.content : (m.content || []).map((b) => b.text ?? "").join("\n")))
    .join("\n");
}

/** System prompt text (the system message). */
export function systemText(body) {
  if (typeof body?.system === "string") return body.system;
  if (Array.isArray(body?.system)) return body.system.map((b) => b.text ?? "").join("\n");
  const sys = (body?.messages || []).find((m) => m.role === "system");
  return sys ? (typeof sys.content === "string" ? sys.content : JSON.stringify(sys.content)) : "";
}

/** Which pipeline stage a request belongs to, judged by the JSON schema embedded in its system prompt. */
export function stageOf(body) {
  const sys = systemText(body);
  const marker = "matching this schema: ";
  const i = sys.lastIndexOf(marker);
  let req = [];
  if (i !== -1) {
    try {
      req = JSON.parse(sys.slice(i + marker.length)).required || [];
    } catch {
      req = [];
    }
  }
  if (req.includes("folders")) return "taxonomy";
  if (req.includes("assignments")) return "assign";
  if (req.includes("isNew")) return "classify";
  return "unknown";
}

/** Link ids (matching `pattern`) that appear as `id | title | url` lines in the user prompt. */
export function idsInPrompt(body, pattern = /\bL\d+\b(?=\s*\|)/g) {
  return [...new Set(userText(body).match(pattern) || [])];
}

/**
 * Install a fake chat-completions endpoint. `responder({ stage, body, ids, user, system, call, index })`
 * returns a plain object (sent as the JSON message content) or a Response.
 */
export function fakeLLM(responder) {
  return mockFetch(async (call, index) => {
    const body = call.json;
    const ctx = { stage: stageOf(body), body, ids: idsInPrompt(body), user: userText(body), system: systemText(body), call, index };
    const out = await responder(ctx);
    return out instanceof Response ? out : openaiCompletion(out);
  });
}
