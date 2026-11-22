<p align="center">
  <img src="docs/icon128.png" width="96" height="96" alt="Shelfwise icon">
</p>

<h1 align="center">Shelfwise</h1>

<p align="center"><b>Messy bookmarks, filed in 30 seconds.</b><br>A free, open-source Chrome extension that sorts your bookmarks with AI and files every new link.</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/shelfwise/ppefjecdgnbojgfpbdippjiiegapajjk"><img src="https://img.shields.io/chrome-web-store/v/ppefjecdgnbojgfpbdippjiiegapajjk?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=f46a2b" alt="Shelfwise on the Chrome Web Store"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2b2a28" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/shelfwise/ppefjecdgnbojgfpbdippjiiegapajjk"><b>Add to Chrome</b></a> &nbsp;|&nbsp;
  <a href="https://geentjegeni.github.io/shelfwise/">Website</a> &nbsp;|&nbsp;
  <a href="https://geentjegeni.github.io/shelfwise/privacy.html">Privacy</a> &nbsp;|&nbsp;
  <a href="docs/shelfwise-demo.mp4">Demo video</a>
</p>

> **Now live on the Chrome Web Store.** Install it in one click from the [Shelfwise listing](https://chromewebstore.google.com/detail/shelfwise/ppefjecdgnbojgfpbdippjiiegapajjk); updates arrive automatically.

A Chrome extension (Manifest V3) that **organizes your bookmarks with an LLM** and **auto-files every new link** you save. It uses **your own API key** (Google Gemini, Groq, OpenRouter, Mistral, OpenAI, or any OpenAI-compatible endpoint), talks to your provider directly from your browser, and has no servers, accounts, telemetry or analytics.

- **Organize everything**: one click turns a messy bookmark bar into a clean structure of 5 to 12 top-level folders (max 2 levels deep). You review the proposed tree, tweak it, then apply. Undo restores the previous layout exactly.
- **Smart-save**: save the current tab, a link, a selection or the URL on your clipboard, and it lands in the right folder automatically, creating a new folder when nothing fits.
- **X/Twitter button**: a "Smart save" button on every post files the tweet together with its text as context.

## Install from the Chrome Web Store

The easiest way: open [Shelfwise on the Chrome Web Store](https://chromewebstore.google.com/detail/shelfwise/ppefjecdgnbojgfpbdippjiiegapajjk), click **Add to Chrome**, then pin it from the puzzle-piece menu. Chrome keeps it up to date.

## Install (unpacked)

Prefer to run it straight from the source? There is no build step and no dependency to install.

1. Download or clone this repository.
2. Open `chrome://extensions` and switch on **Developer mode** (top right).
3. Click **Load unpacked** and select the repository folder (the one containing `manifest.json`).
4. Pin **Shelfwise** from the puzzle-piece menu so the icon is always visible.

On first install the settings page opens automatically.

## Set your API key

1. Open the extension's **Settings** (gear icon in the popup, or right-click the icon and choose *Options*).
2. Pick a provider and paste its key. **Start with a free one**:

   **Free (no card needed)**

   | Provider | Default model | Limits | Get a key |
   |---|---|---|---|
   | **Google Gemini** ⭐ recommended | `gemini-3.5-flash-lite` | Free tier (per-minute + daily caps) | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
   | **Groq** | `openai/gpt-oss-20b` | 8K tokens/min, 200K/day ≈ 2 organizes/day (auto-paced) | [console.groq.com/keys](https://console.groq.com/keys) |
   | **OpenRouter** | `google/gemma-4-31b-it:free` | 50 requests/day (1,000 after a one-time $10 top-up) | [openrouter.ai/keys](https://openrouter.ai/keys) |

   **Paid (about 1–2¢ per full organize)**

   | Provider | Default model | Get a key |
   |---|---|---|
   | **DeepSeek** | `deepseek-flash` (~1¢) | [platform.deepseek.com](https://platform.deepseek.com/api_keys) |
   | **OpenAI** | `gpt-6-luna` (~2¢, or free daily tokens if you opt in to data sharing; see the OpenAI card) | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
   | **Mistral** | `mistral-small-latest` (~2¢) | [console.mistral.ai/api-keys](https://console.mistral.ai/api-keys) |
   | **Custom** | any https OpenAI-compatible endpoint | — |

   Each provider also offers a ⚡ faster and a 🧠 smarter option. **↻ Refresh models** fetches the provider's live model list, so you're never stuck with a renamed model. Keys are remembered per provider. Free tiers are paced automatically, and when a daily limit is hit you get a clear message suggesting another free provider.

   Privacy differs by provider (e.g. Gemini's free tier may use your bookmark titles to improve Google's models; DeepSeek stores data in China). The settings page shows this under each provider.

3. Click **Test connection**. A green result means you are ready.

The key is stored only in this browser's `chrome.storage.local`. It is never synced, never logged, and is sent only to the provider you chose.

## Features

### Organize all bookmarks
Popup, then **Organize all bookmarks…** opens a full-page flow:

1. **Intro**: shows how many links and folders you have and exactly what will be sent (titles and URLs only). You can include or exclude *Other bookmarks* and *Mobile bookmarks*, and add optional instructions such as "keep a Work folder".
2. **Working**: the model first designs a folder taxonomy, then assigns links in batches of 100, with a progress bar and a Cancel button.
3. **Review**: a collapsible tree of the proposed structure. Move any link to another folder, rename folders inline, add folders, or regenerate. You can also **export the plan** as a standard HTML bookmark file.
4. **Apply**: a snapshot of your current bookmarks is saved first, links are moved (never deleted), and folders that ended up empty are cleaned up.
5. **Undo**: restore the previous layout at any time from the **History** list (the last 5 snapshots are kept).

### Smart-save
- **Popup**: **Smart-save this tab**, then **Undo** or **Move…** if you disagree with the folder.
- **Right-click** a link, the page, or selected text (the first URL in the selection is saved, or the page with the selection as context).
- **Keyboard shortcuts** (see below), including saving a URL straight from the clipboard.
- **Low confidence?** The link goes to an `Inbox (unsorted)` folder and you get a notification, so nothing is filed somewhere surprising.
- **Already bookmarked?** It is not saved twice; you are shown where the existing bookmark lives.
- **Recent saves** in the popup lets you undo or move any of the last 20 saves.

### X / Twitter
A small bookmark-plus button appears in the action bar of every post on x.com and twitter.com. It saves the post's canonical URL and uses the tweet text as extra context for classification. You can turn it off in Settings.

### Settings
Auto-create folders (on by default; when off, links only go to existing folders), confidence threshold, notifications, and the X button.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Alt+Shift+S` | Smart-save the current tab |
| `Alt+Shift+V` | Smart-save the link on your clipboard |
| `Alt+Shift+B` | Open the popup |

Change them at `chrome://extensions/shortcuts`.

## Privacy

- **Bring your own key.** Requests go directly from your browser to your chosen provider. There is no Shelfwise server.
- **Minimal data.** Only bookmark titles, URLs and current folder paths are sent, plus a tweet's text when you use the X button, or selected text when you save from a selection. Never your history, open tabs or page contents.
- **No telemetry, no analytics, no third-party calls.**
- **Safe by design.** Every reorganization is preceded by a snapshot and can be undone. Organizing never deletes a bookmark.

See [PRIVACY.md](PRIVACY.md) for the full policy.

## Development

Plain JavaScript ES modules, no build step, no runtime dependencies, no remote code.

```sh
npm test            # runs node:test unit tests (Node 22+, zero deps)
npm run icons       # regenerates icons/*.png
```

The tests run the real library modules against an in-memory `chrome.*` mock (`tests/chrome-mock.js`) and a stubbed `fetch`, so they need no browser and no network.

Project layout:

```
manifest.json
src/background.js        service worker: messages, context menus, commands, badge
src/offscreen/           offscreen document for reading the clipboard
src/lib/                 storage, llm, prompts, bookmarks, organizer, classifier, util
src/content/x.js         X/Twitter "Smart save" button
src/ui/                  popup, organize page, options page
tests/                   unit tests and the chrome mock
```

After editing, click the reload icon on the extension card in `chrome://extensions`.

### Promo video

The launch video is plain HTML ([`promo/motion.html`](promo/motion.html)): one container morphs through the real product flow, and every frame is a pure function of time. `promo/render.mjs` drives headless Chrome frame by frame, encodes with ffmpeg and mixes the audio cues the page declares. It needs Chrome and ffmpeg on your PATH.

```sh
node promo/render.mjs promo/shelfwise-demo.mp4 --page motion.html --poster 10.6
node promo/render.mjs promo/shelfwise-square.mp4 --page "motion.html?size=square" --width 1080 --height 1080 --poster 10.6
```

Open `promo/motion.html` in a browser to preview it live, or add `?t=12` to freeze one moment. Music: "Happy Beats / Business Moves Vol. 1" by Sascha Ende, [ende.app](https://ende.app/en) (CC BY 4.0). Sound effects: Kenney and unicae_games (CC0), from the [brag](https://github.com/latent-spaces/brag) library. Details in [`promo/audio/CREDITS.md`](promo/audio/CREDITS.md).

## Roadmap

- **Hosted tier**: an optional subscription for people who do not want to manage an API key, with the same privacy guarantees.
- **Dead-link check**: find bookmarks that return 404s or have moved, and offer to fix or archive them.
- **Duplicates**: detect duplicate and near-duplicate bookmarks (same page, tracking parameters, http/https, mirrors) and merge them safely.

## License

[MIT](LICENSE) © Shelfwise contributors
