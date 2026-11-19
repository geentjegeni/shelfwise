// Small shared helpers (SPEC §4.7). Pure functions, no chrome.* usage,
// safe to import from the service worker, UI pages, offscreen doc and tests.

/**
 * Truncate a string to at most `n` characters. If it is cut, the last
 * character is replaced by an ellipsis ("…") so the result length is <= n.
 * Non-string input is coerced (null/undefined -> "").
 * @param {unknown} str
 * @param {number} n
 * @returns {string}
 */
export function truncate(str, n) {
  const s = str == null ? "" : String(str);
  const max = Math.floor(Number(n));
  if (!Number.isFinite(max)) return s;
  if (max <= 0) return "";
  // Count by code points so surrogate pairs (emoji) are never split.
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  if (max === 1) return "…";
  return chars.slice(0, max - 1).join("").trimEnd() + "…";
}

const HTML_ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/**
 * Escape a string for safe interpolation into HTML text or quoted attributes.
 * @param {unknown} str
 * @returns {string}
 */
export function escapeHtml(str) {
  const s = str == null ? "" : String(str);
  return s.replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]);
}

/**
 * True if `str` is an absolute http: or https: URL with a host.
 * @param {unknown} str
 * @returns {boolean}
 */
export function isHttpUrl(str) {
  if (typeof str !== "string") return false;
  const s = str.trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
}

// Candidate URL: scheme + any run of non-whitespace, non-quote/bracket chars.
const URL_CANDIDATE_RE = /https?:\/\/[^\s<>"'`{}|\\^\[\]]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?…'"»”’]+$/;

function trimUrlCandidate(candidate) {
  let url = candidate;
  // Repeatedly strip trailing punctuation and unbalanced closing parens.
  for (;;) {
    const before = url;
    url = url.replace(TRAILING_PUNCT_RE, "");
    if (url.endsWith(")")) {
      const open = (url.match(/\(/g) || []).length;
      const close = (url.match(/\)/g) || []).length;
      if (close > open) url = url.slice(0, -1);
    }
    if (url === before) break;
  }
  return url;
}

/**
 * Return the first http(s) URL found in free text, or null.
 * Trailing sentence punctuation and unbalanced ")" are stripped
 * (e.g. "see (https://a.com/x)." -> "https://a.com/x").
 * @param {unknown} text
 * @returns {string|null}
 */
export function extractFirstUrl(text) {
  if (text == null) return null;
  const s = String(text);
  URL_CANDIDATE_RE.lastIndex = 0;
  let m;
  while ((m = URL_CANDIDATE_RE.exec(s)) !== null) {
    const url = trimUrlCandidate(m[0]);
    if (isHttpUrl(url)) return url;
  }
  return null;
}

/**
 * Resolve after `ms` milliseconds. If an AbortSignal is passed and it aborts,
 * the promise rejects with the signal's reason.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export function sleep(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Split a "/"-separated folder path into trimmed, non-empty segments.
 * "Dev / Tools & APIs/" -> ["Dev", "Tools & APIs"]. Non-string -> [].
 * @param {unknown} path
 * @returns {string[]}
 */
export function splitPath(path) {
  if (typeof path !== "string") return [];
  return path
    .split("/")
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Join path segments with "/", trimming each and dropping empty ones.
 * Segments are not escaped; callers that build paths from real folder titles
 * must escape "/" themselves (bookmarks.js uses U+2215 per SPEC §4.4).
 * @param {unknown[]} parts
 * @returns {string}
 */
export function joinPath(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (p == null ? "" : String(p).trim()))
    .filter(Boolean)
    .join("/");
}
