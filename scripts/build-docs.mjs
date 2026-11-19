// Generates docs/privacy.html from PRIVACY.md (GitHub Pages serves docs/).
// Tiny Markdown subset: headings, paragraphs, lists, tables, **bold**, _italic_, `code`, links.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const md = readFileSync(join(root, "PRIVACY.md"), "utf8");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (s) =>
  esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,]|$)/g, "$1<em>$2</em>")
    .replace(/(https:\/\/[^\s<)]+[^\s<).,])/g, '<a href="$1">$1</a>');

const lines = md.split(/\r?\n/);
let html = "";
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  if (!l.trim()) continue;
  let m;
  if ((m = l.match(/^(#{1,3}) (.*)/))) { html += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>\n`; continue; }
  if (l.startsWith("|")) {
    const rows = [];
    while (i < lines.length && lines[i].startsWith("|")) rows.push(lines[i++]);
    i--;
    const cells = (r) => r.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    html += "<table><thead><tr>" + cells(rows[0]).map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>";
    for (const r of rows.slice(2)) html += "<tr>" + cells(r).map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>";
    html += "</tbody></table>\n";
    continue;
  }
  if (l.startsWith("- ")) {
    html += "<ul>";
    while (i < lines.length && lines[i].startsWith("- ")) html += `<li>${inline(lines[i++].slice(2))}</li>`;
    i--;
    html += "</ul>\n";
    continue;
  }
  html += `<p>${inline(l)}</p>\n`;
}

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shelfwise — Privacy Policy</title>
<link rel="icon" href="icon128.png">
<style>
  :root { --bg:#f7f7fb; --fg:#1d2230; --muted:#5b6476; --line:#e3e6ee; --accent:#5b5bf0; --card:#fff; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1020; --fg:#e8e9f3; --muted:#a3a9bd; --line:#2a2c45; --accent:#a5b4fc; --card:#171831; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.65 "Segoe UI", system-ui, -apple-system, sans-serif; }
  main { max-width: 780px; margin: 0 auto; padding: 40px 16px 80px; }
  header { display:flex; align-items:center; gap:12px; margin-bottom: 8px; }
  header img { width:40px; height:40px; border-radius:10px; }
  header a { color:var(--fg); text-decoration:none; font-weight:800; font-size:20px; }
  h1 { font-size: 34px; letter-spacing:-.02em; margin: 18px 0 4px; }
  h2 { font-size: 22px; margin-top: 34px; }
  a { color: var(--accent); }
  code { background: var(--card); border:1px solid var(--line); padding: 1px 5px; border-radius: 5px; font-size: 14px; }
  table { width:100%; border-collapse: collapse; background:var(--card); border:1px solid var(--line); border-radius:10px; overflow:hidden; display:block; overflow-x:auto; }
  th, td { text-align:left; padding: 10px 12px; border-bottom:1px solid var(--line); vertical-align: top; }
  th { font-size: 14px; color: var(--muted); }
  p em { color: var(--muted); }
</style>
</head>
<body><main>
<header><img src="icon128.png" alt=""><a href="./">Shelfwise</a></header>
${html}</main></body></html>
`;
mkdirSync(join(root, "docs"), { recursive: true });
writeFileSync(join(root, "docs", "privacy.html"), page);
console.log("wrote docs/privacy.html");
