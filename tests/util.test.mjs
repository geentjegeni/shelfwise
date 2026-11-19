import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate, escapeHtml, isHttpUrl, extractFirstUrl, sleep, splitPath, joinPath } from "../src/lib/util.js";

const stripEllipsis = (s) => s.replace(/(\u2026|\.\.\.)$/, "");

test("truncate leaves short strings untouched", () => {
  assert.equal(truncate("hello", 10), "hello");
  assert.equal(truncate("hello", 5), "hello");
  assert.equal(truncate("", 5), "");
});

test("truncate shortens long strings to roughly n chars, keeping the prefix", () => {
  const src = "The quick brown fox jumps over the lazy dog";
  const out = truncate(src, 10);
  assert.equal(typeof out, "string");
  assert.ok(out.length < src.length, "result should be shorter than input");
  assert.ok(out.length <= 13, `result too long: ${JSON.stringify(out)}`);
  const core = stripEllipsis(out);
  assert.ok(core.length > 0 && src.startsWith(core), `result should be a prefix of input: ${JSON.stringify(out)}`);
});

test("escapeHtml escapes all HTML-significant characters", () => {
  const out = escapeHtml(`<img src="x" onerror='alert(1)'> & done`);
  assert.ok(!/[<>"']/.test(out), `unescaped characters left in ${out}`);
  assert.ok(out.includes("&lt;img"));
  assert.ok(out.includes("&gt;"));
  assert.ok(out.includes("&amp; done"));
  assert.ok(out.includes("&quot;") || out.includes("&#34;") || out.includes("&#x22;"));
});

test("escapeHtml does not double-escape plain text and handles ampersands first", () => {
  assert.equal(escapeHtml("plain text"), "plain text");
  assert.equal(escapeHtml("a & b"), "a &amp; b");
  assert.equal(escapeHtml("&lt;"), "&amp;lt;");
});

test("isHttpUrl accepts only http(s) URLs", () => {
  assert.equal(isHttpUrl("https://example.com"), true);
  assert.equal(isHttpUrl("http://localhost:3000/path?q=1"), true);
  assert.equal(isHttpUrl("ftp://example.com/file"), false);
  assert.equal(isHttpUrl("javascript:alert(1)"), false);
  assert.equal(isHttpUrl("chrome://extensions"), false);
  assert.equal(isHttpUrl("file:///C:/x.html"), false);
  assert.equal(isHttpUrl("not a url"), false);
  assert.equal(isHttpUrl(""), false);
  assert.equal(isHttpUrl(undefined), false);
});

test("extractFirstUrl returns the first http(s) URL", () => {
  assert.equal(extractFirstUrl("see https://a.example.com/x?y=1 and http://b.example.com"), "https://a.example.com/x?y=1");
  assert.equal(extractFirstUrl("http://first.example.com then https://second.example.com"), "http://first.example.com");
  assert.equal(extractFirstUrl("https://only.example.com/path"), "https://only.example.com/path");
});

test("extractFirstUrl ignores non-http schemes and returns null when none", () => {
  assert.equal(extractFirstUrl("no links here"), null);
  assert.equal(extractFirstUrl(""), null);
  assert.equal(extractFirstUrl("ftp://example.com and javascript:alert(1)"), null);
});

test("extractFirstUrl strips trailing sentence punctuation", () => {
  assert.equal(extractFirstUrl("Check this: https://example.com/page."), "https://example.com/page");
  assert.equal(extractFirstUrl("(see https://example.com/a)"), "https://example.com/a");
});

test("sleep resolves after roughly the given delay", async () => {
  const start = Date.now();
  const p = sleep(30);
  assert.ok(p instanceof Promise);
  await p;
  assert.ok(Date.now() - start >= 20);
});

test("splitPath splits on '/' and drops empty/whitespace segments", () => {
  assert.deepEqual(splitPath("Dev/Tools & APIs"), ["Dev", "Tools & APIs"]);
  assert.deepEqual(splitPath("Dev"), ["Dev"]);
  assert.deepEqual(splitPath("/Dev//Tools/ "), ["Dev", "Tools"]);
  assert.deepEqual(splitPath(" Dev / Tools "), ["Dev", "Tools"]);
  assert.deepEqual(splitPath(""), []);
});

test("splitPath keeps the escaped slash (U+2215) inside a segment", () => {
  assert.deepEqual(splitPath("Work/A\u2215B"), ["Work", "A\u2215B"]);
});

test("joinPath joins with '/' and round-trips with splitPath", () => {
  assert.equal(joinPath(["Dev", "Tools & APIs"]), "Dev/Tools & APIs");
  assert.equal(joinPath(["Dev"]), "Dev");
  assert.equal(joinPath([]), "");
  const p = "Reading/Long Reads";
  assert.equal(joinPath(splitPath(p)), p);
});
