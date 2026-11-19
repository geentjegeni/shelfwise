# Chrome Web Store listing — Shelfwise

Copy-paste these into the Chrome Web Store developer dashboard.

> **Note:** Don't list AI provider brand names in the store description. v1.0.0 was rejected for "Keyword Spam" (Yellow Argon) because it named six providers.

## Store listing tab

**Name:** Shelfwise

**Summary (max 132 chars):**
AI organizes your bookmarks into tidy folders and auto-files new links. Free AI options, your own key, open source.

**Category:** Productivity (alternative: Tools)

**Language:** English

**Description:**

Messy bookmarks → tidy folders in 30 seconds.

Shelfwise uses AI to organize your whole bookmarks bar, and automatically files every new link into the right folder. It works with free AI options, runs entirely in your browser, and is open source.

✨ ORGANIZE EVERYTHING
• One click: AI designs a clean folder structure and sorts every bookmark
• Review the plan first: move links, rename or add folders before anything changes
• A snapshot is saved before every change. Nothing is deleted, and one click restores your old layout

⚡ AUTO-FILE NEW LINKS
• Smart-save the current tab (Alt+Shift+S) or a copied link (Alt+Shift+V)
• Right-click any link, page or selected text → "Smart save"
• On X (Twitter): a small button on every post files it into the right folder, using the post's text so it's sorted properly
• Already bookmarked? It won't create a duplicate

🆓 BRING YOUR OWN AI KEY
• Works with popular AI providers, including several with free tiers
• Settings shows which options are free and which cost about a cent per organize
• Built-in recommendations help you pick a model, and the list stays up to date

🔒 PRIVATE BY DESIGN
• No servers, no accounts, no analytics, no tracking
• Your API key stays in this browser only
• Only bookmark titles, URLs and folder names (plus a post's text when you use the X button) are sent, directly to the AI provider you choose
• Open source: read every line on GitHub

Privacy policy: https://geentjegeni.github.io/shelfwise/privacy.html
Source code: https://github.com/geentjegeni/shelfwise

**Graphic assets** (in `store/`):
- Store icon 128×128: `icons/icon128.png`
- Screenshots 1280×800: `store/screenshot-1…5-1280x800.png`
- Small promo tile 440×280: `store/promo-tile-440x280-0.png`
- Marquee promo tile 1400×560 (optional): `store/marquee-1400x560-0.png`
- Promo video (optional, YouTube link): upload `promo/shelfwise-demo.mp4` to YouTube (unlisted is fine) and paste the link

**Official URL / Homepage:** https://geentjegeni.github.io/shelfwise/
**Support URL:** https://github.com/geentjegeni/shelfwise/issues

## Privacy practices tab

**Single purpose description:**
Shelfwise organizes the user's bookmarks into folders and files newly saved links into the right folder, using an AI provider the user configures with their own API key.

**Permission justifications:**

| Permission | Justification |
|---|---|
| bookmarks | Core feature: read the user's bookmarks to propose a folder structure, move them into folders after the user approves, and create bookmarks when the user smart-saves a link. |
| storage | Store the user's settings (provider, model, API key) and undo snapshots locally on the device. |
| unlimitedStorage | Undo snapshots of large bookmark libraries can exceed the default local storage quota; snapshots are what let users restore their previous layout. |
| contextMenus | Adds "Smart save link / page / selection" to the right-click menu. |
| notifications | Shows "Saved to <folder>" confirmations and error messages after a smart-save. |
| activeTab | Reads the current tab's title and URL only when the user clicks "Smart-save this tab" or presses its shortcut. |
| offscreen | Needed to read the clipboard in Manifest V3 when the user presses the "smart-save copied link" shortcut. |
| clipboardRead | Reads a URL from the clipboard only when the user presses the "smart-save copied link" shortcut (Alt+Shift+V). |
| Host permissions (generativelanguage.googleapis.com, api.groq.com, openrouter.ai, api.mistral.ai, api.deepseek.com, api.openai.com) | Send bookmark titles/URLs to the AI provider the user selected, using the user's own API key, to get folder suggestions. |
| Optional host permission https://*/* | Requested at runtime only if the user configures a custom OpenAI-compatible endpoint; access is limited to that one host. |
| Content script on x.com / twitter.com | Adds a "Smart save" button to posts. It reads a post's text and link only when the user clicks that button. |

**Remote code:** No, I am not using remote code. (All JavaScript is packaged in the extension. Network requests only exchange JSON data with the user's chosen AI API.)

**Data usage, what to tick:**
- ✅ **Website content**: post text when the user clicks the X button, selected text when saving a selection
- ✅ **Web history**: *only if the dashboard counts bookmark titles/URLs as web history.* Bookmarks the user organizes and links they save are sent to their AI provider. If unsure, tick it; under-declaring gets rejected more often than over-declaring.
- ❌ Personally identifiable info, health, financial, authentication info, personal communications, location, user activity: not collected
- Note: the API key is stored locally and only sent to the provider the user chose. It's the user's own credential, not collected by the developer.

**Certifications, tick all three:**
- ✅ I do not sell or transfer user data to third parties, outside of the approved use cases
- ✅ I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- ✅ I do not use or transfer user data to determine creditworthiness or for lending purposes

(Data goes to the AI provider *the user* selects, to perform the extension's single purpose. That counts as an approved use case.)

**Privacy policy URL:** https://geentjegeni.github.io/shelfwise/privacy.html

## Distribution tab
- Visibility: **Public** (or **Unlisted** first to share with beta testers via link)
- Regions: all

## Account setup (one-time)
- Developer account: $5 one-time fee, paid with your Google account
- **Trader status: Non-trader** (free, no monetization)
- Publisher display name: **Shelfwise**
- Contact email: a project email (e.g. a new Gmail), not your personal one
