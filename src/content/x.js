/*
 * Shelfwise - X/Twitter content script.
 *
 * Adds a small "Smart save" button to the action bar of every post on
 * x.com / twitter.com. Clicking it sends SMART_SAVE {url, title, context}
 * to the background service worker, which classifies and files the link.
 *
 * Classic content script (not an ES module): self-contained IIFE, no imports.
 * Every DOM query is guarded because X's markup changes often.
 *
 * Privacy:
 * - The widget lives in a CLOSED shadow root, so X's own scripts cannot read
 *   the status text (folder paths such as "Saved to Health/Therapy") from the
 *   DOM or via MutationObservers. The light-DOM host carries no status text.
 * - Raw error text from the background (which may contain provider error
 *   bodies) is never shown; errors are mapped to fixed strings by `kind`.
 * - This script never reads chrome.storage (the settings object holds the API
 *   key). The xButton flag is fetched from the background with the private
 *   message GET_X_BUTTON -> {ok:true, xButton}; live changes arrive as
 *   {type:"X_BUTTON", value} pushed by the background via chrome.tabs.sendMessage.
 */
(function () {
  "use strict";

  // Guard against double injection (e.g. extension reload re-running the script).
  if (window.__sbmXContentLoaded) return;
  window.__sbmXContentLoaded = true;

  var SVG_NS = "http://www.w3.org/2000/svg";
  var ARTICLE_SELECTOR = 'article[data-testid="tweet"]';
  var DONE_ATTR = "data-sbm-done";
  var WRAP_CLASS = "sbm-host"; // light-DOM host element (closed shadow root inside)
  var MAX_CONTEXT = 1000;
  var TITLE_TEXT_LEN = 80;
  var RESET_SUCCESS_MS = 6000;
  var RESET_ERROR_MS = 8000;

  var enabled = false;
  var observer = null;
  var scanScheduled = false;
  var scanHandle = null;
  var scanHandleKind = null; // "idle" | "raf"
  // Shadow-root stylesheet (manifest-injected x.css cannot reach into a shadow
  // root). Built from a string in this file: no remote code, no
  // web_accessible_resources.
  var SHADOW_CSS = [
    ":host{all:initial;position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;min-width:0;margin:0 0 0 4px;padding:0;box-sizing:border-box;line-height:0;vertical-align:middle;}",
    ".sbm-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;line-height:0;}",
    ".sbm-btn{all:unset;position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;margin:0;padding:0;border:0;border-radius:9999px;background:transparent;color:var(--sbm-fg,rgb(113,118,123));cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background-color .2s ease,color .2s ease;}",
    ".sbm-btn:hover{color:var(--sbm-accent,rgb(29,155,240));background-color:color-mix(in srgb,var(--sbm-accent,rgb(29,155,240)) 12%,transparent);}",
    ".sbm-btn:focus-visible{outline:2px solid var(--sbm-accent,rgb(29,155,240));outline-offset:1px;}",
    ".sbm-icon{display:none;width:19px;height:19px;flex:0 0 auto;pointer-events:none;}",
    ".sbm-spinner{display:none;box-sizing:border-box;width:16px;height:16px;border:2px solid color-mix(in srgb,var(--sbm-accent,rgb(29,155,240)) 25%,transparent);border-top-color:var(--sbm-accent,rgb(29,155,240));border-radius:50%;animation:sbm-spin .75s linear infinite;pointer-events:none;}",
    "@keyframes sbm-spin{to{transform:rotate(360deg);}}",
    '.sbm-wrap[data-sbm-state="idle"] .sbm-icon-idle{display:block;}',
    '.sbm-wrap[data-sbm-state="busy"] .sbm-spinner{display:block;}',
    '.sbm-wrap[data-sbm-state="busy"] .sbm-btn{cursor:progress;}',
    '.sbm-wrap[data-sbm-state="ok"] .sbm-icon-ok{display:block;}',
    '.sbm-wrap[data-sbm-state="ok"] .sbm-btn{color:rgb(0,186,124);}',
    '.sbm-wrap[data-sbm-state="ok"] .sbm-btn:hover{background-color:rgba(0,186,124,.1);}',
    '.sbm-wrap[data-sbm-state="error"] .sbm-icon-err{display:block;}',
    '.sbm-wrap[data-sbm-state="error"] .sbm-btn{color:rgb(244,33,46);}',
    '.sbm-wrap[data-sbm-state="error"] .sbm-btn:hover{background-color:rgba(244,33,46,.1);}',
    ".sbm-tip{position:absolute;bottom:calc(100% + 6px);right:0;z-index:2147483000;box-sizing:border-box;max-width:260px;width:max-content;padding:4px 8px;border-radius:4px;background:rgba(91,112,131,.95);color:#fff;font:400 12px/16px -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:normal;text-align:left;white-space:normal;overflow-wrap:anywhere;pointer-events:none;opacity:0;visibility:hidden;transform:translateY(2px);transition:opacity .15s ease,transform .15s ease,visibility 0s linear .15s;}",
    '.sbm-wrap:hover .sbm-tip,.sbm-btn:focus-visible + .sbm-tip,.sbm-wrap[data-sbm-state="ok"] .sbm-tip,.sbm-wrap[data-sbm-state="error"] .sbm-tip{opacity:1;visibility:visible;transform:translateY(0);transition:opacity .15s ease,transform .15s ease,visibility 0s;}',
    '.sbm-wrap[data-sbm-state="ok"] .sbm-tip{background:rgb(0,140,94);}',
    '.sbm-wrap[data-sbm-state="error"] .sbm-tip{background:rgb(200,25,38);}',
    "@media (prefers-reduced-motion: reduce){.sbm-btn,.sbm-tip{transition:none;}.sbm-spinner{animation-duration:1.6s;}}"
  ].join("\n");
  var sharedSheet = null; // lazily-built constructable stylesheet

  // article -> host element we inserted (lets us detect React re-renders).
  var wrapByArticle = new WeakMap();

  // ---------------------------------------------------------------- helpers

  function safe(fn, fallback) {
    try {
      return fn();
    } catch (_e) {
      return fallback;
    }
  }

  function qs(root, selector) {
    return safe(function () {
      return root ? root.querySelector(selector) : null;
    }, null);
  }

  function qsa(root, selector) {
    return safe(function () {
      return root ? Array.prototype.slice.call(root.querySelectorAll(selector)) : [];
    }, []);
  }

  function collapseWs(str) {
    return String(str || "").replace(/\s+/g, " ").trim();
  }

  function truncate(str, n) {
    var s = String(str || "");
    if (s.length <= n) return s;
    return s.slice(0, Math.max(0, n - 1)).trimEnd() + "…";
  }

  function extensionAlive() {
    return safe(function () {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    }, false);
  }

  // ---------------------------------------------------------------- icons

  function svgEl(tag, attrs) {
    var el = document.createElementNS(SVG_NS, tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, attrs[k]);
    }
    return el;
  }

  function makeSvg(className) {
    return svgEl("svg", {
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      focusable: "false",
      class: "sbm-icon " + className
    });
  }

  // Bookmark outline with a "+" inside.
  function iconBookmarkPlus() {
    var svg = makeSvg("sbm-icon-idle");
    svg.appendChild(
      svgEl("path", {
        d: "M6 3.75h12c.69 0 1.25.56 1.25 1.25v15.6l-7.25-4.6-7.25 4.6V5c0-.69.56-1.25 1.25-1.25z",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linejoin": "round"
      })
    );
    svg.appendChild(
      svgEl("path", {
        d: "M12 7.5v6M9 10.5h6",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "1.8",
        "stroke-linecap": "round"
      })
    );
    return svg;
  }

  function iconCheck() {
    var svg = makeSvg("sbm-icon-ok");
    svg.appendChild(
      svgEl("path", {
        d: "M5 12.5l4.5 4.5L19 7.5",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2.2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
    return svg;
  }

  function iconError() {
    var svg = makeSvg("sbm-icon-err");
    svg.appendChild(
      svgEl("circle", { cx: "12", cy: "12", r: "8.5", fill: "none", stroke: "currentColor", "stroke-width": "1.8" })
    );
    svg.appendChild(
      svgEl("path", {
        d: "M12 7.5v5.5",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round"
      })
    );
    svg.appendChild(svgEl("circle", { cx: "12", cy: "16.25", r: "1.15", fill: "currentColor" }));
    return svg;
  }

  // ---------------------------------------------------------------- extraction

  // Canonical https://x.com/<user>/status/<id> for an article, or null.
  function canonicalStatusUrl(article) {
    var anchors = qsa(article, 'a[href*="/status/"]');
    var withTime = anchors.filter(function (a) {
      return !!qs(a, "time");
    });
    var ordered = withTime.concat(
      anchors.filter(function (a) {
        return withTime.indexOf(a) === -1;
      })
    );
    for (var i = 0; i < ordered.length; i++) {
      var url = normalizeStatusHref(ordered[i].getAttribute("href"));
      if (url) return url;
    }
    // Last resort: we are on a single-post page and this is the focal post.
    return normalizeStatusHref(safe(function () { return location.pathname; }, ""));
  }

  function normalizeStatusHref(href) {
    if (!href) return null;
    return safe(function () {
      var u = new URL(href, location.origin);
      var host = u.hostname.replace(/^www\.|^mobile\./, "");
      if (host !== "x.com" && host !== "twitter.com") return null;
      var m = u.pathname.match(/^\/([A-Za-z0-9_]{1,50})\/status(?:es)?\/(\d{5,25})(?:\/|$)/);
      if (!m) {
        // e.g. /i/web/status/<id>
        var m2 = u.pathname.match(/^\/i\/(?:web\/)?status\/(\d{5,25})(?:\/|$)/);
        return m2 ? "https://x.com/i/web/status/" + m2[1] : null;
      }
      return "https://x.com/" + m[1] + "/status/" + m[2];
    }, null);
  }

  function tweetText(article) {
    var el = qs(article, '[data-testid="tweetText"]');
    if (!el) return "";
    var raw = safe(function () { return el.innerText || el.textContent || ""; }, "");
    return truncate(String(raw).trim(), MAX_CONTEXT);
  }

  // Returns "Display Name (@handle)", or whichever part is available.
  function authorName(article) {
    var el = qs(article, '[data-testid="User-Name"]');
    if (!el) return "";
    var raw = safe(function () { return el.innerText || el.textContent || ""; }, "");
    var lines = String(raw)
      .split(/\n+/)
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s !== "·"; });
    var name = "";
    var handle = "";
    for (var i = 0; i < lines.length; i++) {
      if (!handle && /^@[A-Za-z0-9_]{1,50}$/.test(lines[i])) handle = lines[i];
      else if (!name && lines[i].charAt(0) !== "@") name = lines[i];
      if (name && handle) break;
    }
    if (!name && !handle) return truncate(collapseWs(raw), 60);
    if (name && handle) return truncate(name, 50) + " (" + handle + ")";
    return truncate(name || handle, 50);
  }

  function buildPayload(article) {
    var url = canonicalStatusUrl(article);
    if (!url) return null;
    var text = tweetText(article);
    var author = authorName(article) || "Post on X";
    var snippet = truncate(collapseWs(text), TITLE_TEXT_LEN);
    var title = snippet ? author + ": " + snippet : author + " on X";
    var payload = { url: url, title: title };
    if (text) payload.context = text;
    return payload;
  }

  // ---------------------------------------------------------------- button UI

  function setState(wrap, state, message) {
    var btn = wrap.__sbmBtn;
    var tip = wrap.__sbmTip;
    if (!btn || !tip) return;

    if (wrap.__sbmResetTimer) {
      clearTimeout(wrap.__sbmResetTimer);
      wrap.__sbmResetTimer = null;
    }

    wrap.setAttribute("data-sbm-state", state);
    btn.setAttribute("aria-busy", state === "busy" ? "true" : "false");

    if (state === "idle") {
      btn.setAttribute("aria-label", "Smart save");
      tip.textContent = "Smart save";
    } else if (state === "busy") {
      btn.setAttribute("aria-label", "Smart save: saving…");
      tip.textContent = "Saving…";
    } else if (state === "ok") {
      btn.setAttribute("aria-label", "Smart save: " + message);
      tip.textContent = message;
      wrap.__sbmResetTimer = setTimeout(function () { setState(wrap, "idle"); }, RESET_SUCCESS_MS);
    } else if (state === "error") {
      btn.setAttribute("aria-label", "Smart save failed: " + message);
      tip.textContent = message;
      wrap.__sbmResetTimer = setTimeout(function () { setState(wrap, "idle"); }, RESET_ERROR_MS);
    }
  }

  // Fixed, non-sensitive strings only: raw background/provider error text is
  // never rendered on a third-party page.
  var RELOAD_MSG = "Shelfwise was updated. Reload this page to use it.";

  function messageForKind(kind) {
    switch (kind) {
      case "auth":
      case "config":
        return "Check Shelfwise settings";
      case "rate_limit":
        return "Rate limited, try again";
      case "network":
        return "Network error, try again";
      case "refusal":
        return "The model declined to file this post";
      default:
        return "Couldn't save this post";
    }
  }

  function sendSmartSave(payload) {
    return new Promise(function (resolve, reject) {
      if (!extensionAlive()) {
        reject(new Error(RELOAD_MSG));
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: "SMART_SAVE", url: payload.url, title: payload.title, context: payload.context, payload: payload }, function (response) {
          var lastErr = safe(function () { return chrome.runtime.lastError; }, null);
          if (lastErr) {
            reject(new Error("Extension did not respond"));
            return;
          }
          resolve(response);
        });
      } catch (e) {
        var msg = e && e.message ? String(e.message) : String(e);
        reject(new Error(/context invalidated/i.test(msg) ? RELOAD_MSG : "Extension did not respond"));
      }
    });
  }

  function onButtonClick(event) {
    // Keep X from navigating to the post / triggering its own handlers.
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();

    var btn = event.currentTarget;
    var wrap = btn && btn.__sbmWrap;
    var host = btn && btn.__sbmHost;
    if (!wrap || !host || wrap.getAttribute("data-sbm-state") === "busy") return;

    // closest() does not cross the shadow boundary, so start from the host.
    var article = safe(function () { return host.closest(ARTICLE_SELECTOR); }, null);
    var payload = article ? buildPayload(article) : null;
    if (!payload) {
      setState(wrap, "error", "Couldn't find this post's link");
      return;
    }

    setState(wrap, "busy");
    sendSmartSave(payload).then(
      function (res) {
        if (!host.isConnected) return;
        if (res && res.ok && res.save) {
          var path = res.save.path || "Bookmarks";
          var msg = res.save.duplicate ? "Already saved in " + path : "Saved to " + path;
          setState(wrap, "ok", msg);
        } else {
          setState(wrap, "error", messageForKind(res && res.kind));
        }
      },
      function (err) {
        if (!host.isConnected) return;
        // Only our own local messages (reload / no response) are shown.
        setState(wrap, "error", err && err.message === RELOAD_MSG ? RELOAD_MSG : "Couldn't reach Shelfwise");
      }
    );
  }

  // Swallow pointer events so X's article-level handlers don't fire.
  function stopOnly(event) {
    event.stopPropagation();
  }

  function applyShadowStyles(root) {
    try {
      if (!sharedSheet) {
        var sheet = new CSSStyleSheet();
        sheet.replaceSync(SHADOW_CSS);
        sharedSheet = sheet;
      }
      root.adoptedStyleSheets = [sharedSheet];
      return;
    } catch (_e) {
      /* fall through */
    }
    // Fallback: <style> element inside the shadow root.
    var style = document.createElement("style");
    style.textContent = SHADOW_CSS;
    root.appendChild(style);
  }

  function createButton() {
    // Light-DOM host carries no status text; everything stateful lives inside
    // a closed shadow root that page scripts cannot reach.
    var host = document.createElement("span");
    host.className = WRAP_CLASS;
    var root;
    try {
      root = host.attachShadow({ mode: "closed" });
    } catch (_e) {
      return null; // never fall back to light DOM (would expose status text)
    }
    applyShadowStyles(root);

    var wrap = document.createElement("div");
    wrap.className = "sbm-wrap"; // must match SHADOW_CSS selectors
    wrap.setAttribute("data-sbm-state", "idle");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sbm-btn";
    btn.setAttribute("aria-label", "Smart save");

    var spinner = document.createElement("span");
    spinner.className = "sbm-spinner";
    spinner.setAttribute("aria-hidden", "true");

    btn.appendChild(iconBookmarkPlus());
    btn.appendChild(spinner);
    btn.appendChild(iconCheck());
    btn.appendChild(iconError());

    var tip = document.createElement("span");
    tip.className = "sbm-tip";
    tip.setAttribute("role", "status");
    tip.setAttribute("aria-live", "polite");
    tip.textContent = "Smart save";

    btn.addEventListener("click", onButtonClick);
    ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "keydown"].forEach(function (t) {
      btn.addEventListener(t, stopOnly);
    });

    wrap.appendChild(btn);
    wrap.appendChild(tip);
    root.appendChild(wrap);
    // Expandos live in the content script's isolated world: invisible to X.
    wrap.__sbmBtn = btn;
    wrap.__sbmTip = tip;
    btn.__sbmWrap = wrap;
    btn.__sbmHost = host;
    host.__sbmWrap = wrap;
    return host;
  }

  // ---------------------------------------------------------------- injection

  // The post's own action bar (not one belonging to a nested article).
  function findActionBar(article) {
    var groups = qsa(article, '[role="group"]').filter(function (g) {
      return safe(function () { return g.closest(ARTICLE_SELECTOR) === article; }, false);
    });
    if (!groups.length) return null;
    for (var i = groups.length - 1; i >= 0; i--) {
      if (qs(groups[i], '[data-testid="reply"], [data-testid="like"], [data-testid="unlike"], [data-testid="retweet"], [data-testid="unretweet"]')) {
        return groups[i];
      }
    }
    return groups[groups.length - 1];
  }

  // Copy colours from X's own UI so the button matches any theme (light/dim/dark,
  // any accent colour). Custom properties inherit into the shadow root.
  function applyThemeColors(host, bar) {
    safe(function () {
      var icon = qs(bar, '[data-testid="reply"] svg') || qs(bar, "svg");
      var fg = icon ? getComputedStyle(icon).color : "";
      if (fg) host.style.setProperty("--sbm-fg", fg);
      var accentEl = qs(document, '[data-testid="SideNav_NewTweet_Button"]');
      var accent = accentEl ? getComputedStyle(accentEl).backgroundColor : "";
      if (accent && !/rgba\(0, 0, 0, 0\)|transparent/.test(accent)) host.style.setProperty("--sbm-accent", accent);
    });
  }

  function processArticle(article) {
    var existing = wrapByArticle.get(article);
    if (existing && existing.isConnected && article.contains(existing)) return;

    var bar = findActionBar(article);
    if (!bar) return; // not rendered yet; a later mutation will retry

    // Our wrapper may already be inside the bar (e.g. WeakMap lost on re-mount).
    var already = qs(bar, ":scope > ." + WRAP_CLASS);
    if (already) {
      wrapByArticle.set(article, already);
      article.setAttribute(DONE_ATTR, "1");
      return;
    }

    var wrap = createButton();
    if (!wrap) return;
    applyThemeColors(wrap, bar);
    try {
      bar.appendChild(wrap);
    } catch (_e) {
      return;
    }
    wrapByArticle.set(article, wrap);
    article.setAttribute(DONE_ATTR, "1");
  }

  function scan() {
    scanScheduled = false;
    scanHandle = null;
    scanHandleKind = null;
    if (!enabled) return;
    if (!extensionAlive()) {
      // Extension reloaded/removed: stop doing work in this orphaned script.
      teardown();
      return;
    }
    var articles = qsa(document, ARTICLE_SELECTOR);
    for (var i = 0; i < articles.length; i++) {
      safe(function () { processArticle(articles[i]); });
    }
  }

  function scheduleScan() {
    if (scanScheduled || !enabled) return;
    scanScheduled = true;
    if (typeof window.requestIdleCallback === "function") {
      scanHandleKind = "idle";
      scanHandle = window.requestIdleCallback(scan, { timeout: 400 });
    } else {
      scanHandleKind = "raf";
      scanHandle = window.requestAnimationFrame(scan);
    }
  }

  function cancelScheduledScan() {
    if (!scanScheduled) return;
    safe(function () {
      if (scanHandleKind === "idle" && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(scanHandle);
      } else if (scanHandleKind === "raf") {
        window.cancelAnimationFrame(scanHandle);
      }
    });
    scanScheduled = false;
    scanHandle = null;
    scanHandleKind = null;
  }

  function onMutations(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var added = mutations[i].addedNodes;
      if (!added || !added.length) continue;
      for (var j = 0; j < added.length; j++) {
        var n = added[j];
        if (n.nodeType !== 1) continue;
        // Ignore our own insertions.
        if (n.classList && n.classList.contains(WRAP_CLASS)) continue;
        scheduleScan();
        return;
      }
    }
  }

  function startObserving() {
    if (observer || !document.body) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleScan();
  }

  function removeAllButtons() {
    qsa(document, "." + WRAP_CLASS).forEach(function (w) {
      var inner = w.__sbmWrap;
      if (inner && inner.__sbmResetTimer) clearTimeout(inner.__sbmResetTimer);
      safe(function () { w.remove(); });
    });
    qsa(document, "[" + DONE_ATTR + "]").forEach(function (a) {
      safe(function () { a.removeAttribute(DONE_ATTR); });
    });
    wrapByArticle = new WeakMap();
  }

  function teardown() {
    enabled = false;
    cancelScheduledScan();
    if (observer) {
      safe(function () { observer.disconnect(); });
      observer = null;
    }
    removeAllButtons();
  }

  function setEnabled(next) {
    next = !!next;
    if (next === enabled) return;
    if (next) {
      enabled = true;
      if (document.body) {
        startObserving();
      } else {
        document.addEventListener("DOMContentLoaded", function onReady() {
          document.removeEventListener("DOMContentLoaded", onReady);
          if (enabled) startObserving();
        });
      }
    } else {
      teardown();
    }
  }

  // ---------------------------------------------------------------- init

  // Ask the background for the xButton flag. Never touches chrome.storage
  // (the settings object contains the API key). If the background does not
  // answer (unknown type, worker error), fall back to the SPEC default (on).
  function requestXButton() {
    try {
      chrome.runtime.sendMessage({ type: "GET_X_BUTTON" }, function (res) {
        var lastErr = safe(function () { return chrome.runtime.lastError; }, null);
        if (lastErr || !res || res.ok !== true || typeof res.xButton !== "boolean") {
          setEnabled(true);
          return;
        }
        setEnabled(res.xButton);
      });
    } catch (_e) {
      setEnabled(true);
    }
  }

  function init() {
    if (!extensionAlive()) return;
    requestXButton();

    try {
      chrome.runtime.onMessage.addListener(function (message, sender) {
        var ownId = safe(function () { return chrome.runtime.id; }, null);
        // Only the extension's own background (not another tab) pushes this.
        if (!sender || !ownId || sender.id !== ownId || sender.tab) return false;
        if (message && message.type === "X_BUTTON" && typeof message.value === "boolean") {
          setEnabled(message.value);
        }
        return false;
      });
    } catch (_e) {
      /* messaging unavailable; keep initial state */
    }
  }

  init();
})();
