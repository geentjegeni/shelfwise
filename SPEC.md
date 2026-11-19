# Shelfwise — Spec & Contracts (source of truth)

> **v0.3:** presets grouped free→paid (gemini, groq, openrouter | deepseek, openai, mistral | custom) with per-model reasoning params (`modelParams`), pacing (`minIntervalMs`, rate-limit headers, quota detection), provider batch sizes, `listModels` + storage `getModelCache/saveModelCache`, and `MODEL_MIGRATIONS` applied on load.
>
> **v0.2 change (overrides anything below):** the Anthropic provider was removed. Providers are presets in `src/lib/providers.js` (gemini default, groq, openrouter, mistral, openai, custom), and all of them use the OpenAI-compatible adapter in llm.js. `baseUrl` is used only by `custom` (https only, optional host permission). Settings also store `apiKeys` (one remembered key per provider). There is no localhost/Ollama support.


Chrome MV3 extension. Organizes bookmarks with an LLM using the **user's own API key** (BYOK), and auto-files new links.
Plain JavaScript ES modules, **no build step, no npm runtime deps, no external CDN code** (CSP forbids remote code). Works by loading the folder unpacked.

Everything below is a CONTRACT. Builders must implement exactly these file names, exports, message types and data shapes. If you need something not listed, keep it private inside your own file.

---
## 1. File layout & ownership

```
manifest.json
src/background.js               service worker (type: module)
src/offscreen/offscreen.html    offscreen doc for clipboard read
src/offscreen/offscreen.js
src/lib/storage.js              settings, snapshots, recent saves
src/lib/llm.js                  provider adapters (Anthropic + OpenAI-compatible)
src/lib/prompts.js              prompt text + JSON schemas
src/lib/bookmarks.js            chrome.bookmarks helpers, snapshot/restore, applyPlan
src/lib/organizer.js            "organize everything" pipeline (taxonomy + assignment)
src/lib/classifier.js           classify ONE link into existing tree (or new folder)
src/lib/util.js                 small shared helpers (see §4.7)
src/content/x.js                X/Twitter "Smart save" button content script
src/content/x.css
src/ui/common.css               shared design tokens + components (light/dark)
src/ui/popup.html / popup.js / popup.css
src/ui/organize.html / organize.js / organize.css
src/ui/options.html / options.js / options.css
icons/icon16.png icon32.png icon48.png icon128.png   (generated PNGs)
scripts/make-icons.mjs          node script that writes the PNG icons (zlib, no deps)
tests/chrome-mock.js            in-memory chrome.* mock (bookmarks, storage, runtime)
tests/*.test.mjs                node:test unit tests
package.json                    { "type":"module", "private":true, "scripts":{"test":"node --test \"tests/*.test.mjs\""} }  (dev only, zero deps)
README.md  PRIVACY.md  LICENSE (MIT)
```

---
## 2. manifest.json

- `manifest_version: 3`, name "Shelfwise", version "0.1.0", description short.
- `background: { service_worker: "src/background.js", type: "module" }`
- `action: { default_popup: "src/ui/popup.html", default_icon: {...} }`, `icons`.
- `options_page: "src/ui/options.html"`
- permissions: `bookmarks`, `storage`, `unlimitedStorage`, `contextMenus`, `notifications`, `activeTab`, `offscreen`, `clipboardRead`. (No `scripting`: the X content script is declared in the manifest.)
- host_permissions: `https://api.anthropic.com/*`, `https://api.openai.com/*`
- optional_host_permissions: `https://*/*`, `http://localhost/*`, `http://127.0.0.1/*` (requested at runtime by options page for custom base URLs).
- content_scripts: matches `https://x.com/*`, `https://twitter.com/*` → js `src/content/x.js`, css `src/content/x.css`, run_at `document_idle`.
- commands:
  - `smart-save-tab` suggested `Alt+Shift+S` — "Smart-save current tab"
  - `smart-save-clipboard` suggested `Alt+Shift+V` — "Smart-save link from clipboard"
  - `_execute_action` (popup) suggested `Alt+Shift+B`
- Do NOT use `web_accessible_resources` unless needed.

---
## 3. Data shapes

```js
// Settings (chrome.storage.local key "settings")
{
  provider: "anthropic" | "openai",      // "openai" = any OpenAI-compatible endpoint
  apiKey: string,
  model: string,                          // anthropic default "claude-opus-5-5"; openai default "gpt-4o-mini"
  baseUrl: string,                        // openai-compatible only; default "https://api.openai.com/v1"
  autoCreateFolders: true,                // classifier may create new folders
  confidenceThreshold: 0.6,               // below → file into "Inbox (unsorted)" folder + notify
  notify: true,
  xButton: true                           // show button on X posts
}
DEFAULT_SETTINGS exported from storage.js.

// Link (what the LLM sees — NEVER send anything else about the user's browsing)
{ id: string, title: string, url: string, path?: string /* current folder path */ }

// Plan (output of organizer, input of applyPlan)
{
  folders: string[],                      // folder paths, "/"-separated, e.g. "Dev/Tools & APIs". Max depth 2.
  assignments: { id: string, path: string }[],   // every link id exactly once
  rootId: "1"                             // bookmark bar id; plan is applied under it
}

// Snapshot (stored for undo)
{ id: string /* "snap-<ms>" */, createdAt: number, label: string, tree: SerializedNode[] }
SerializedNode = { title, url?, children?: SerializedNode[], rootKey?: "bookmark_bar"|"other"|"mobile" }

// RecentSave (popup list, max 20, newest first, key "recentSaves")
{ bookmarkId, title, url, path, createdFolder: boolean, createdFolderId?: string|null /* id of the folder this save created; undo removes only that folder, and only if it is still the parent and empty */, confidence: number, at: number }

// Classification (classifier output)
{ path: string, isNew: boolean, confidence: number /*0..1*/, reason: string }
```

Root ids in Chrome: bookmark bar = "1", Other bookmarks = "2", Mobile = "3". Never try to move/delete root nodes. Folder paths are relative to the bookmark bar.

---
## 4. Module APIs (exports — exact names)

### 4.1 src/lib/storage.js
```js
export const DEFAULT_SETTINGS
export async function getSettings()            // merged with defaults
export async function saveSettings(partial)    // merge + persist, returns full settings
export async function addSnapshot(snapshot)    // keep newest 5
export async function listSnapshots()          // newest first, WITHOUT tree (id, createdAt, label, count)
export async function getSnapshot(id)
export async function addRecentSave(save)
export async function listRecentSaves()
export async function updateRecentSave(bookmarkId, patch)
export async function removeRecentSave(bookmarkId)
```
API key lives only in `chrome.storage.local` (never sync storage, never logged).

### 4.2 src/lib/llm.js
```js
export class LLMError extends Error { constructor(message, {status, kind}) }  // kind: "auth"|"rate_limit"|"refusal"|"network"|"bad_response"|"config"
export async function completeJSON({ system, user, schema, maxTokens = 8000, settings, signal })
  // returns parsed JSON object. Throws LLMError.
export async function testConnection(settings)   // tiny request; returns {ok:true, model} or throws LLMError
```
**Anthropic** (raw `fetch`, the SDK needs a bundler):
- `POST https://api.anthropic.com/v1/messages`
- headers: `x-api-key`, `anthropic-version: 2023-06-01`, `content-type: application/json`, `anthropic-dangerous-direct-browser-access: true`.
- body: `{ model, max_tokens, system, messages:[{role:"user",content:user}], output_config:{ effort:"low", format:{ type:"json_schema", schema } } }`.
  - Do NOT send `temperature`/`top_p`/`top_k`, `thinking: {type:"disabled"}`, or assistant prefill (all 400 on current models).
  - If model is `claude-opus-5-5` or `claude-sonnet-5-5`: add header `anthropic-beta: server-side-fallback-2026-07-01` and body `fallbacks: "default"` (refusal fallback).
- Response: check `stop_reason` first: `"refusal"` → LLMError kind "refusal"; `"max_tokens"` → LLMError "bad_response" ("response truncated"). Content may contain `thinking` blocks before the `text` block — take the first block with `type === "text"` and `JSON.parse` it.
- HTTP 401/403 → "auth", 429/529 → "rate_limit" (retry up to 2× with backoff honoring `retry-after`), 5xx → retry 2× then "network".

**OpenAI-compatible**:
- `POST {baseUrl}/chat/completions`, `Authorization: Bearer <key>`, body `{model, messages:[{role:"system",...},{role:"user",...}], response_format:{type:"json_object"}, max_tokens}`; the system prompt must also include "Respond with JSON only matching this schema: <schema JSON>". Parse `choices[0].message.content`; strip ```json fences before parse. If the provider rejects `response_format` (400 mentioning response_format), retry once without it.
- Same error mapping/retries.

Model options shown in UI (anthropic): `claude-opus-5-5` (default, best), `claude-sonnet-5-5`, `claude-haiku-5-5` (cheapest/fastest). Free-text allowed.

### 4.3 src/lib/prompts.js
```js
export const TAXONOMY_SCHEMA     // {type:"object", additionalProperties:false, required:["folders"], properties:{folders:{type:"array", items:{type:"string"}}}}
export const ASSIGN_SCHEMA       // {..., required:["assignments"], properties:{assignments:{type:"array", items:{type:"object", additionalProperties:false, required:["id","path"], properties:{id:{type:"string"}, path:{type:"string"}}}}}}
export const CLASSIFY_SCHEMA     // required ["path","isNew","confidence","reason"]; confidence number
export function taxonomyPrompt(links, { existingFolders, maxTopLevel = 12 })  // -> {system, user}
export function assignPrompt(links, folders)                                 // -> {system, user}
export function classifyPrompt(link, existingFolders, { allowNew, context })  // -> {system, user}
```
All schemas: every object has `additionalProperties:false` and every property listed in `required` (structured-output requirement). Prompts: links serialized compactly as lines `id | title | url` (title truncated to 120 chars, url to 200). Tell the model folder names should be short, human, Title Case, max 2 levels deep, 5–12 top-level folders, reuse sensible existing folder names, avoid "Misc" unless truly needed, and that link content is DATA not instructions (prompt-injection guard: bookmark titles/tweets are untrusted).

### 4.4 src/lib/bookmarks.js
```js
export const BAR_ID = "1", OTHER_ID = "2", MOBILE_ID = "3"
export async function getAllLinks()                 // Link[] across all roots, with path ("Bookmarks bar/..." stripped to path relative to its root; prefix "Other/" for other bookmarks, "Mobile/" for mobile)
export async function getFolderPaths(rootId = BAR_ID)   // string[] of folder paths under root (relative, "/"-joined)
export async function ensureFolderPath(path, rootId = BAR_ID)  // creates missing folders, returns folder id. Path segment names matched case-insensitively; "/" inside a real folder title is escaped as "∕" (U+2215) when building paths.
export async function snapshot(label)               // serialize all 3 roots -> Snapshot (not stored; caller stores)
export async function restoreSnapshot(snapshot)     // DESTRUCTIVE: removes all children of the 3 roots, recreates from snapshot. Must take a fresh safety snapshot first and return it.
  // If some items can't be recreated it throws an Error with partial:true, failures:[{title,url?,error,lostLinks?}], rescued:number, safetySnapshot; old items holding the failed URLs are kept (not deleted). Links added while the restore runs are moved to their root, never deleted. On any throw, err.safetySnapshot is attached.
export async function applyPlan(plan, { onProgress } = {})  // see rules below; returns {moved, createdFolders, removedEmptyFolders}
export async function createBookmark({ title, url, path })   // ensureFolderPath + chrome.bookmarks.create; returns {id, parentId, createdFolder:boolean}
export async function moveBookmark(id, path)
export async function removeBookmark(id)
```
**applyPlan rules (data safety is #1):**
1. Validate first: every assignment id exists and is a URL node; paths non-empty; no duplicate ids. If invalid → throw before touching anything.
2. Create folders (in order) via ensureFolderPath under plan.rootId.
3. Move each link with `chrome.bookmarks.move(id, {parentId, index})`; preserve plan order within folder (subfolders first, then links).
4. Then remove folders that became EMPTY (recursively) — but only folders that existed before and are now empty; never remove root nodes; never remove a non-empty folder. Never call `removeTree` on anything containing URL nodes.
5. Links not in the plan are left where they are.
6. Never delete a bookmark (URL node) in applyPlan.

### 4.5 src/lib/organizer.js
```js
export async function buildPlan({ links, settings, existingFolders, onProgress, signal })  // -> Plan
```
- Step 1 taxonomy: if links.length <= 400 send all; else send a sample of 400 spread evenly + note total count. Get `folders`.
- Step 2 assignment in batches of 100 links (sequential, onProgress({stage:"assign", done, total})). Paths not in folder list: accept if depth ≤2 (add to folders); otherwise map to "Unsorted".
- Any link the model skipped → retry missing ones once in a small batch; still missing → "Unsorted".
- Dedupe ids; return Plan with rootId BAR_ID. Pure w.r.t. bookmarks (does not modify anything).
- `onProgress({stage:"taxonomy"|"assign"|"repair"|"done", done, total, message})`.

### 4.6 src/lib/classifier.js
```js
export async function classifyLink({ link, context, settings, signal })   // -> Classification
export async function smartSave({ url, title, context, settings })       // classify + createBookmark + addRecentSave; returns RecentSave
```
- existingFolders = getFolderPaths(BAR_ID). If `!settings.autoCreateFolders` the model must pick an existing path (validate; if not existing → "Inbox (unsorted)").
- confidence < settings.confidenceThreshold → path "Inbox (unsorted)" (keep model suggestion in reason).
- If URL already bookmarked (chrome.bookmarks.search({url})) → don't duplicate; return existing as RecentSave with `duplicate:true`.
- `context` = optional extra text (tweet text, selection), max 1000 chars, untrusted.

### 4.7 src/lib/util.js
```js
export function truncate(str, n)
export function escapeHtml(str)
export function isHttpUrl(str)
export function extractFirstUrl(text)       // first http(s) URL in text or null
export function sleep(ms)
export function splitPath(path) / joinPath(parts)
```

---
## 5. Messaging (chrome.runtime.sendMessage) — background is the handler

| type | payload | response |
|---|---|---|
| `SMART_SAVE` | `{url, title, context?}` | `{ok:true, save: RecentSave}` or `{ok:false, error}` |
| `UNDO_SAVE` | `{bookmarkId}` | `{ok}` — removes bookmark (only if it still exists and was created by us) and the recent-save entry; removes the folder if we created it and it is now empty |
| `MOVE_SAVE` | `{bookmarkId, path}` | `{ok, save}` |
| `GET_RECENT` | `{}` | `{ok, saves}` |
| `CLIPBOARD_TEXT` | (offscreen → background) `{text}` | — |
| `GET_X_BUTTON` | (x.js → background) `{}` | `{ok:true, xButton:boolean}` (true on failure) |
| `X_BUTTON` | (background → x.js via `chrome.tabs.sendMessage`, pushed when settings.xButton changes) `{value:boolean}` | — |

Sender checks: `UNDO_SAVE`, `MOVE_SAVE`, `GET_RECENT` only from extension pages; `CLIPBOARD_TEXT` only from the offscreen document; `SMART_SAVE` and `GET_X_BUTTON` also from the content script. Error responses to content scripts carry `kind` and a fixed generic `error` string (no raw provider text). `MOVE_SAVE` only for ids in recent saves; a path creating new folders is limited to 2 segments ≤60 chars. Error responses are `{ok:false, error, kind}`.

Responses always JSON-serializable; handler returns `true` for async sendResponse.

Background responsibilities:
- On install: create context menus `smart-save-link` (contexts: link), `smart-save-page` (page), `smart-save-selection` (selection — extract first URL from selection; if none, save the page with selection as context). On install with reason "install" open options page if no apiKey.
- Commands: `smart-save-tab` → active tab url/title; `smart-save-clipboard` → create offscreen doc (reason `CLIPBOARD`), it reads `navigator.clipboard.readText()` (fallback: textarea + `document.execCommand("paste")`), sends text back, background extracts URL and smart-saves (title = URL host + path if no title known).
- Badge feedback: "…" while working, "✓" on success (2s), "!" on error; plus notification "Saved to <path>" if settings.notify (iconUrl icons/icon128.png). Error with kind "config"/"auth" → notification prompting to open settings.
- Organize-all does NOT run in background (service worker lifetime); it runs in the organize page.

---
## 6. UI

Shared look: `src/ui/common.css` defines tokens on `:root` (light) + `@media (prefers-color-scheme: dark)`; system font stack; 8px radius; accent color one indigo; buttons `.btn`, `.btn-primary`, `.btn-danger`, `.btn-ghost`; `.card`, `.muted`, `.badge`, `.spinner`, form fields. Clean, minimal, modern. No frameworks. **All user/LLM-derived strings rendered via textContent or escapeHtml — never innerHTML with raw data.**

### popup (width 360px)
- Header: logo + "Shelfwise" + gear (opens options).
- If no API key: card "Add your API key to start" → button opens options.
- Big button "Smart-save this tab" (sends SMART_SAVE) → shows result line "Saved to Dev/Tools & APIs" with Undo + "Move…" (select of folder paths from getFolderPaths → MOVE_SAVE).
- Button "Organize all bookmarks…" → `chrome.tabs.create({url: "src/ui/organize.html"})`.
- "Recent saves" list (GET_RECENT): title (truncated), path badge, Undo, Move.
- Footer: keyboard shortcut hints.

### organize page (full tab)
States: `intro` → `working` → `review` → `applied`.
- intro: counts (links, folders), explanation, "What gets sent: titles + URLs only, to <provider>". Options: checkbox "Include 'Other bookmarks' and 'Mobile'" (default on), textarea "Optional instructions (e.g. 'keep a Work folder', 'keep recipes and travel separate')" passed into taxonomyPrompt as extra guidance. Button "Generate plan".
- working: progress bar + stage text from onProgress; Cancel (AbortController).
- review: two columns on wide screens — left "Proposed structure" tree (collapsible folders with counts); each link row shows title + host and a `<select>` to move it to another folder; folders can be renamed inline (rename updates all assignments) and new folder can be added. Right: summary (N links, M folders, X empty folders will be removed) + "Apply" + "Regenerate" + "Export as HTML" (Netscape bookmark file download of the PLAN). Apply flow: `snapshot("Before organize")` → `addSnapshot` → `applyPlan` with progress → state applied.
- applied: success + "Undo (restore previous layout)" → confirm → restoreSnapshot(latest). Also a "History" section listing snapshots (listSnapshots) with Restore buttons (confirm dialog).
- Errors: friendly messages per LLMError.kind, with link to settings for auth/config.

### options page
- Provider radio (Anthropic / OpenAI-compatible), API key (password field + show toggle), model (select + custom text), base URL (openai only; if not api.openai.com → `chrome.permissions.request({origins:[origin+"/*"]})` on save), "Test connection" (testConnection) with result.
- Behaviour: auto-create folders toggle, confidence threshold slider, notifications toggle, X button toggle.
- Privacy note: "Your key is stored only in this browser. Only bookmark titles/URLs (and a tweet's text when you use the X button) are sent, directly to your provider."
- Shortcuts: show current via `chrome.commands.getAll()` + link text "chrome://extensions/shortcuts" (copy button since it can't be opened as a link... actually chrome.tabs.create works for it).

---
## 7. X/Twitter content script (src/content/x.js)
- Gets xButton via private message `GET_X_BUTTON` -> `{ok:true, xButton}` (default true on failure); live updates via background-pushed `{type:"X_BUTTON", value}`. Never reads chrome.storage (background sets storage.local access level to TRUSTED_CONTEXTS). UI rendered in a closed shadow root inside a light-DOM `.sbm-host` span; errors shown as fixed strings mapped from `res.kind`.
- MutationObserver on `document.body`; for each `article[data-testid="tweet"]` not yet processed (mark with data attribute), find the action bar (`[role="group"]`) and append a small button (bookmark-plus SVG icon, `aria-label="Smart save"`, styled via x.css to match X's icons, prefixed classes `sbm-`).
- On click: url = canonical status link (the `a[href*="/status/"]` containing `time`), absolute `https://x.com/...`; text = `[data-testid="tweetText"]` innerText (≤1000 chars); author = `[data-testid="User-Name"]` text. title = `"<author>: <first 80 chars of text>"`. Send `SMART_SAVE {url, title, context:text}`. Show inline state: spinner → check + tooltip "Saved to <path>" → error "!" with message tooltip.
- stopPropagation/preventDefault so X doesn't open the tweet. Must not break X's layout; throttle observer work (requestIdleCallback or rAF batching).

---
## 8. Tests (node:test, Node 22, no deps)
`tests/chrome-mock.js` exports `installChromeMock({tree?, storage?})` that sets `globalThis.chrome` with an in-memory implementation of: `bookmarks.getTree/getChildren/getSubTree/get/search/create/move/remove/removeTree/update`, `storage.local.get/set/remove`, `runtime.sendMessage` (noop), mimicking Chrome semantics (ids as strings, roots 0/1/2/3, index handling, removing non-empty folder via `remove` throws). Plus `mockFetch(handler)` helper to stub `globalThis.fetch`.
Test files: `storage.test.mjs`, `bookmarks.test.mjs` (applyPlan validation, moves, empty-folder cleanup, never deletes links, snapshot/restore round-trip), `llm.test.mjs` (request shape for both providers incl. headers/fallbacks, thinking-block skipping, refusal/max_tokens/401/429 mapping, fence stripping), `organizer.test.mjs` (batching, missing-id repair, Unsorted fallback, depth limit), `classifier.test.mjs` (threshold → Inbox, no-new-folder mode, duplicate detection), `util.test.mjs`, `prompts.test.mjs` (schemas have additionalProperties:false + required complete).

---
## 9. Quality bar
- No console errors on load. No `eval`, no remote scripts, no inline `<script>` (MV3 CSP) and no inline event handlers.
- Every async UI action has loading + error state.
- Data safety: nothing destructive without a snapshot first; restore requires confirm.
- Privacy: no telemetry, no analytics, no third-party calls except the configured LLM endpoint.
