// Shelfwise — options page.
// The API key is never logged; all dynamic text (including fetched model ids/names,
// which are untrusted) is rendered with textContent / option.text — never innerHTML.

import * as storage from "../lib/storage.js";
import * as llm from "../lib/llm.js";
import { PROVIDERS, PROVIDER_IDS, PROVIDER_GROUPS, MODEL_TAGS, DEFAULT_PROVIDER, isProvider } from "../lib/providers.js";

// Namespace imports so an optional export that's missing (listModels, model cache)
// degrades gracefully instead of failing the whole module at link time.
const { DEFAULT_SETTINGS, getSettings, saveSettings } = storage;

const CUSTOM = "__custom__";

const MODELS = Object.fromEntries(PROVIDER_IDS.map((id) => [id, PROVIDERS[id].models]));
const DEFAULT_MODEL = Object.fromEntries(PROVIDER_IDS.map((id) => [id, PROVIDERS[id].defaultModel]));

const SHORTCUT_LABELS = {
  "smart-save-tab": "Smart-save current tab",
  "smart-save-clipboard": "Smart-save link from clipboard",
  _execute_action: "Open the Shelfwise popup",
};
const SHORTCUT_ORDER = ["smart-save-tab", "smart-save-clipboard", "_execute_action"];
const SHORTCUTS_URL = "chrome://extensions/shortcuts";
const REFRESH_LABEL = "↻ Refresh models";
const MAX_MODELS = 2000;

const $ = (id) => document.getElementById(id);

const els = {
  form: $("settings-form"),
  loadError: $("load-error"),
  providerPicker: $("provider-picker"),
  providerHint: $("provider-hint"),
  infoLimits: $("info-limits"),
  infoCost: $("info-cost"),
  infoPrivacy: $("info-privacy"),
  infoFree: $("info-free"),
  infoFreeText: $("info-free-text"),
  infoFreeSteps: $("info-free-steps"),
  infoFreeLink: $("info-free-link"),
  infoFreeCaveat: $("info-free-caveat"),
  keyLinkRow: $("key-link-row"),
  keyLink: $("key-link"),
  apiKey: $("api-key"),
  keyError: $("key-error"),
  toggleKey: $("toggle-key"),
  modelSelect: $("model-select"),
  modelCustom: $("model-custom"),
  modelHint: $("model-hint"),
  modelWarning: $("model-warning"),
  modelsStatus: $("models-status"),
  refreshModels: $("refresh-models"),
  baseUrlField: $("base-url-field"),
  baseUrl: $("base-url"),
  baseUrlError: $("base-url-error"),
  testBtn: $("test-connection"),
  testResult: $("test-result"),
  autoCreate: $("auto-create"),
  threshold: $("threshold"),
  thresholdValue: $("threshold-value"),
  notify: $("notify"),
  xButton: $("x-button"),
  shortcutList: $("shortcut-list"),
  openShortcuts: $("open-shortcuts"),
  copyShortcuts: $("copy-shortcuts"),
  openOrganizer: $("open-organizer"),
  saveStatus: $("save-status"),
  revert: $("revert"),
  save: $("save"),
  toast: $("toast"),
};

const state = {
  saved: { ...DEFAULT_SETTINGS },
  // Remembers the model chosen for each provider while the user flips between them.
  modelByProvider: { ...DEFAULT_MODEL },
  // Remembers the key typed for each provider while the user flips between them.
  keyByProvider: {},
  // Origin the remembered custom-endpoint key belongs to (null = unknown, "pending" =
  // typed before a valid base URL existed; bound to the first valid origin).
  customKeyOrigin: null,
  provider: DEFAULT_PROVIDER,
  saving: false,
  testing: false,
  // { [provider]: { at, models: [{id,label,free}] } } — live model lists (untrusted strings).
  modelCache: {},
  // AbortController of the in-flight Refresh, if any.
  refreshing: null,
  // Last Refresh outcome: { provider, ok, text } — shown instead of "updated … ago".
  refreshStatus: null,
};

// ---------------------------------------------------------------- utilities

let toastTimer = 0;
function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2200);
}

function setBusy(button, busy, label) {
  button.disabled = busy;
  button.setAttribute("aria-busy", busy ? "true" : "false");
  const spinner = button.querySelector(".spinner");
  if (spinner) spinner.hidden = !busy;
  const labelEl = button.querySelector(".btn-label");
  if (labelEl && label) labelEl.textContent = label;
}

function clampThreshold(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.confidenceThreshold ?? 0.6;
  return Math.min(1, Math.max(0, Math.round(n * 100) / 100));
}

function normalizeBaseUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

/**
 * Validate a custom OpenAI-compatible base URL (https only).
 * Returns { url, origin, pattern } or { error }.
 */
function checkBaseUrl(raw) {
  const value = normalizeBaseUrl(raw);
  if (!value) return { error: "Enter your endpoint's base URL, e.g. https://api.example.com/v1" };
  let u;
  try {
    u = new URL(value);
  } catch {
    return { error: "Enter a full URL, e.g. https://api.example.com/v1" };
  }
  if (u.username || u.password) {
    return { error: "Don't put credentials in the URL — use the API key field." };
  }
  if (u.protocol !== "https:") return { error: "Use an https:// URL." };
  return { url: value, origin: u.origin, pattern: `https://${u.hostname}/*` };
}

/** Must be called synchronously from a user gesture (first await in a click/submit handler). */
async function ensureHostPermission(check) {
  if (!check) return true; // presets are covered by the manifest's host_permissions
  try {
    return await chrome.permissions.request({ origins: [check.pattern] });
  } catch {
    return false;
  }
}

function friendlyLLMError(err) {
  const kind = err && err.kind;
  const msg = err && typeof err.message === "string" ? err.message : "";
  switch (kind) {
    case "auth":
      return "The provider rejected this API key.";
    case "rate_limit":
      return "Rate limited by the provider — the key works, try again shortly.";
    case "network":
      return "Couldn't reach the provider. Check your connection (and the base URL for Custom).";
    case "config":
      return msg || "Settings are incomplete.";
    case "refusal":
      return "The model refused the test request.";
    case "bad_response":
      return msg ? `Unexpected response: ${msg}` : "The provider returned an unexpected response.";
    default:
      return msg || "Connection failed.";
  }
}

function friendlyRefreshError(err) {
  const kind = err && err.kind;
  const msg = err && typeof err.message === "string" ? err.message : "";
  switch (kind) {
    case "auth":
      return "Key rejected — check your API key.";
    case "config":
      return /key/i.test(msg) ? "Add your API key first." : msg || "Settings are incomplete.";
    case "rate_limit":
      return "Rate limited by the provider — try again in a minute.";
    case "network":
      return "Couldn't reach the provider. Check your connection (and the base URL for Custom).";
    case "bad_response":
      return "The provider returned an unexpected model list.";
    default:
      return msg ? `Couldn't load models: ${msg}` : "Couldn't load models.";
  }
}

function relativeTime(ts) {
  const diff = Date.now() - Number(ts);
  if (!Number.isFinite(diff) || diff < 45000) return "just now";
  const min = Math.round(diff / 60000);
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

/** Defensive copy of a fetched / cached (untrusted) model list. Free models first. */
function cleanModels(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!m || typeof m.id !== "string") continue;
    const id = m.id.trim();
    if (!id || id.length > 300 || id === CUSTOM || seen.has(id)) continue;
    seen.add(id);
    const label = typeof m.label === "string" && m.label.trim() ? m.label.trim().slice(0, 300) : id;
    out.push({ id, label, free: m.free === true });
    if (out.length >= MAX_MODELS) break;
  }
  // Stable sort: free first, otherwise keep the provider's order.
  out.sort((a, b) => (a.free === b.free ? 0 : a.free ? -1 : 1));
  return out;
}

function cachedEntry(provider) {
  const e = state.modelCache[provider];
  if (!e || !Array.isArray(e.models)) return null;
  // A custom list only applies to the endpoint it was fetched from.
  if (provider === "custom" && normalizeBaseUrl(e.baseUrl) !== normalizeBaseUrl(els.baseUrl.value)) return null;
  return e;
}

function originOf(url) {
  const check = checkBaseUrl(url);
  return check.error ? null : check.origin;
}

function showKeyError(msg) {
  els.keyError.textContent = msg;
  els.keyError.hidden = false;
  els.apiKey.setAttribute("aria-invalid", "true");
}

function clearKeyError() {
  els.keyError.hidden = true;
  els.keyError.textContent = "";
  els.apiKey.removeAttribute("aria-invalid");
}

/**
 * Never send a custom endpoint's key to a different endpoint. If the base URL's origin
 * no longer matches the origin the remembered key belongs to, clear the key.
 * Returns false when the key was cleared (caller should stop).
 */
function guardCustomKey() {
  if (currentProvider() !== "custom" || !els.apiKey.value.trim()) return true;
  const origin = originOf(els.baseUrl.value);
  if (!origin) return true; // invalid URL: callers block on that separately
  if (state.customKeyOrigin === "pending") {
    state.customKeyOrigin = origin;
    return true;
  }
  if (state.customKeyOrigin === origin) return true;
  els.apiKey.value = "";
  state.keyByProvider.custom = "";
  state.customKeyOrigin = null;
  showKeyError("Enter the API key for this endpoint.");
  clearTestResult();
  updateDirty();
  return false;
}

function nonEmptyKeys(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    if (isProvider(k) && typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function keysDiffer(a, b) {
  const ka = Object.keys(a);
  return ka.length !== Object.keys(b).length || ka.some((k) => a[k] !== b[k]);
}

function costBadge(p) {
  if (p.tier === "free") return { text: "FREE", cls: "badge-success" };
  if (p.tier === "custom") return { text: "Custom", cls: "" };
  const m = /\$\s*(\d+(?:\.\d+)?)/.exec(p.cost || "");
  if (m) {
    const cents = Math.round(Number(m[1]) * 100);
    if (cents >= 1 && cents < 100) return { text: `≈${cents}¢`, cls: "" };
  }
  return { text: "≈1–2¢", cls: "" };
}

// ---------------------------------------------------------------- form <-> state

function providerRadios() {
  return [...els.providerPicker.querySelectorAll('input[name="provider"]')];
}

function currentProvider() {
  const checked = els.providerPicker.querySelector('input[name="provider"]:checked');
  const v = checked ? checked.value : "";
  return isProvider(v) ? v : DEFAULT_PROVIDER;
}

function setProviderRadio(provider) {
  for (const r of providerRadios()) r.checked = r.value === provider;
}

function currentModel() {
  if (els.modelSelect.value === CUSTOM) return els.modelCustom.value.trim();
  return els.modelSelect.value;
}

function readDraft() {
  const provider = currentProvider();
  return {
    provider,
    apiKey: els.apiKey.value.trim(),
    model: currentModel() || DEFAULT_MODEL[provider],
    baseUrl: provider === "custom" ? normalizeBaseUrl(els.baseUrl.value) : "",
    autoCreateFolders: els.autoCreate.checked,
    confidenceThreshold: clampThreshold(els.threshold.value),
    notify: els.notify.checked,
    xButton: els.xButton.checked,
  };
}

const COMPARED_KEYS = ["provider", "apiKey", "model", "baseUrl", "autoCreateFolders", "confidenceThreshold", "notify", "xButton"];

function normalizedSaved() {
  const s = state.saved;
  const provider = isProvider(s.provider) ? s.provider : DEFAULT_PROVIDER;
  return {
    provider,
    apiKey: String(s.apiKey || "").trim(),
    model: String(s.model || "").trim() || DEFAULT_MODEL[provider],
    baseUrl: provider === "custom" ? normalizeBaseUrl(s.baseUrl) : "",
    autoCreateFolders: !!s.autoCreateFolders,
    confidenceThreshold: clampThreshold(s.confidenceThreshold),
    notify: !!s.notify,
    xButton: !!s.xButton,
  };
}

function isDirty() {
  const a = readDraft();
  const b = normalizedSaved();
  if (COMPARED_KEYS.some((k) => a[k] !== b[k])) return true;
  // Keys typed for other providers count too, or switching back would silently lose them.
  const draftKeys = nonEmptyKeys({ ...state.keyByProvider, [a.provider]: a.apiKey });
  const savedKeys = nonEmptyKeys({ ...(state.saved.apiKeys || {}), [b.provider]: b.apiKey });
  return keysDiffer(draftKeys, savedKeys);
}

// ---------------------------------------------------------------- provider picker

function renderProviderOptions() {
  const frag = document.createDocumentFragment();
  for (const g of PROVIDER_GROUPS) {
    const ids = PROVIDER_IDS.filter((id) => PROVIDERS[id].tier === g.tier);
    if (!ids.length) continue;
    const section = document.createElement("div");
    section.className = `provider-group provider-group-${g.tier}`;
    section.setAttribute("role", "group");

    const head = document.createElement("div");
    head.className = "provider-group-head";
    const title = document.createElement("h3");
    title.className = "provider-group-title";
    title.id = `provider-group-${g.tier}`;
    title.textContent = g.title;
    head.append(title);
    section.setAttribute("aria-labelledby", title.id);
    if (g.subtitle) {
      const sub = document.createElement("p");
      sub.className = "provider-group-sub small muted";
      sub.textContent = g.subtitle;
      head.append(sub);
    }

    const grid = document.createElement("div");
    grid.className = "provider-grid";
    for (const id of ids) grid.append(providerCard(id));
    section.append(head, grid);
    frag.append(section);
  }
  els.providerPicker.replaceChildren(frag);
}

function providerCard(id) {
  const p = PROVIDERS[id];
  const card = document.createElement("label");
  card.className = "provider-card";
  if (p.recommended) card.classList.add("is-recommended");

  const input = document.createElement("input");
  input.type = "radio";
  input.name = "provider";
  input.value = id;
  input.className = "provider-radio";
  const pitchId = `provider-pitch-${id}`;
  input.setAttribute("aria-describedby", pitchId);

  const top = document.createElement("span");
  top.className = "pc-top";
  const name = document.createElement("span");
  name.className = "pc-name";
  name.textContent = p.label;
  const b = costBadge(p);
  const badge = document.createElement("span");
  badge.className = `badge pc-badge ${b.cls}`.trim();
  badge.textContent = b.text;
  top.append(name, badge);

  const pitch = document.createElement("span");
  pitch.className = "pc-pitch";
  pitch.id = pitchId;
  pitch.textContent = p.pitch || "";

  card.append(input, top, pitch);
  if (p.freeOption && p.freeOption.short) {
    const free = document.createElement("span");
    free.className = "pc-free";
    free.textContent = `🎁 ${p.freeOption.short}`;
    card.append(free);
  }
  if (p.recommended) {
    const ribbon = document.createElement("span");
    ribbon.className = "pc-ribbon";
    ribbon.setAttribute("aria-hidden", "true");
    ribbon.textContent = "★ Recommended";
    const sr = document.createElement("span");
    sr.className = "sr-only";
    sr.textContent = " (recommended)";
    name.append(sr);
    card.append(ribbon);
  }
  return card;
}

function renderFreeOption(fo) {
  els.infoFree.hidden = !fo;
  if (!fo) return;
  els.infoFreeText.textContent = fo.text || "";
  els.infoFreeSteps.replaceChildren(
    ...(fo.steps || []).map((step) => {
      const li = document.createElement("li");
      li.textContent = step;
      return li;
    })
  );
  els.infoFreeLink.textContent = `${fo.linkLabel || "Learn more"} ↗`;
  els.infoFreeLink.href = fo.url;
  els.infoFreeLink.parentElement.hidden = !fo.url;
  els.infoFreeCaveat.textContent = fo.caveat || "";
  els.infoFreeCaveat.hidden = !fo.caveat;
}

function applyProviderUI(provider) {
  const p = PROVIDERS[provider];
  const isCustom = provider === "custom";
  els.baseUrlField.hidden = !isCustom;
  els.providerHint.textContent = isCustom
    ? "Stored only in this browser and sent only to your endpoint."
    : `Stored only in this browser and sent only to ${new URL(p.baseUrl).host}.`;
  els.infoLimits.textContent = p.limits || "";
  els.infoCost.textContent = p.cost || "";
  els.infoPrivacy.textContent = p.privacy || "";
  renderFreeOption(p.freeOption);
  if (p.keyUrl) {
    els.keyLinkRow.hidden = false;
    els.keyLink.textContent = `${p.tier === "free" ? "Get a free key from" : "Get a key from"} ${p.keyLabel} ↗`;
    els.keyLink.href = p.keyUrl;
  } else {
    els.keyLinkRow.hidden = true;
  }
  els.apiKey.placeholder = p.keyPlaceholder || "Paste your API key";
}

// ---------------------------------------------------------------- model picker

function addOption(parent, value, text) {
  const opt = document.createElement("option");
  opt.value = value;
  opt.text = text; // plain text only — model ids/names may be untrusted
  parent.append(opt);
  return opt;
}

function curatedText(m) {
  const tag = m.tag && MODEL_TAGS[m.tag] ? `${MODEL_TAGS[m.tag]} · ` : "";
  const note = m.note ? ` — ${m.note}` : "";
  return `${tag}${m.label || m.id}${note}`;
}

function renderModelOptions(provider, model) {
  const p = PROVIDERS[provider];
  const curated = MODELS[provider] || [];
  const entry = cachedEntry(provider);
  const live = entry ? entry.models : [];
  const curatedIds = new Set(curated.map((m) => m.id));
  // "· free" only where free and paid models are mixed (OpenRouter, paid tiers).
  const markFree = provider === "openrouter" || p.tier !== "free";

  els.modelSelect.replaceChildren();
  if (curated.length) {
    const group = document.createElement("optgroup");
    group.label = "Recommended for this provider";
    for (const m of curated) addOption(group, m.id, curatedText(m));
    els.modelSelect.append(group);
  }
  const extra = live.filter((m) => !curatedIds.has(m.id));
  if (extra.length) {
    const group = document.createElement("optgroup");
    group.label = `All models from ${p.label} (${live.length})`;
    for (const m of extra) {
      let text = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
      if (m.free && markFree) text += " · free";
      addOption(group, m.id, text);
    }
    els.modelSelect.append(group);
  }
  addOption(els.modelSelect, CUSTOM, curated.length || extra.length ? "Custom model id…" : "Model id");

  const known = curatedIds.has(model) || live.some((m) => m.id === model);
  if (known) {
    els.modelSelect.value = model;
    els.modelCustom.value = "";
  } else {
    els.modelSelect.value = CUSTOM;
    els.modelCustom.value = model || "";
  }
  els.modelCustom.hidden = els.modelSelect.value !== CUSTOM;
  renderModelHint(provider);
  renderModelWarning(provider);
  renderModelsStatus(provider);
}

function renderModelHint(provider) {
  els.modelHint.textContent = provider === "custom"
    ? "Use any model id your endpoint supports. It should handle JSON output."
    : `Recommended picks are tested for sorting bookmarks; any model ${PROVIDERS[provider].label} offers works.`;
}

/** Warn when a curated pick isn't in the provider's live list (retired or renamed). */
function renderModelWarning(provider) {
  const entry = cachedEntry(provider);
  const value = els.modelSelect.value;
  const curated = (MODELS[provider] || []).some((m) => m.id === value);
  const missing = !!entry && entry.models.length > 0 && curated && !entry.models.some((m) => m.id === value);
  els.modelWarning.hidden = !missing;
  els.modelWarning.textContent = missing
    ? `This model isn't in ${PROVIDERS[provider].label}'s current list — pick another or Refresh.`
    : "";
}

function renderModelsStatus(provider) {
  els.modelsStatus.classList.remove("is-ok", "is-error");
  const rs = state.refreshStatus;
  if (rs && rs.provider === provider) {
    els.modelsStatus.textContent = rs.text;
    els.modelsStatus.classList.add(rs.ok ? "is-ok" : "is-error");
    return;
  }
  const entry = cachedEntry(provider);
  if (entry && entry.at) {
    els.modelsStatus.textContent = `${entry.models.length} models · updated ${relativeTime(entry.at)}`;
  } else if (provider === "custom") {
    els.modelsStatus.textContent = "Refresh to load the models your endpoint offers.";
  } else {
    els.modelsStatus.textContent = `Showing suggested models. Refresh to load ${PROVIDERS[provider].label}'s full list.`;
  }
}

function setRefreshStatus(provider, ok, text) {
  state.refreshStatus = { provider, ok, text };
  if (provider === state.provider) renderModelsStatus(provider);
}

// ---------------------------------------------------------------- misc rendering

function renderThreshold() {
  const v = clampThreshold(els.threshold.value);
  els.thresholdValue.textContent = `${Math.round(v * 100)}%`;
}

function fillForm(settings) {
  const provider = isProvider(settings.provider) ? settings.provider : DEFAULT_PROVIDER;
  abortRefresh();
  state.provider = provider;
  state.modelByProvider = { ...DEFAULT_MODEL, [provider]: String(settings.model || "").trim() || DEFAULT_MODEL[provider] };
  state.keyByProvider = { ...(settings.apiKeys || {}), [provider]: settings.apiKey || "" };
  // The saved custom key belongs to the saved custom base URL (unknown if none was saved).
  state.customKeyOrigin = provider === "custom" ? originOf(settings.baseUrl) : null;
  clearKeyError();

  setProviderRadio(provider);
  els.apiKey.value = settings.apiKey || "";
  els.baseUrl.value = normalizeBaseUrl(settings.baseUrl);
  renderModelOptions(provider, state.modelByProvider[provider]);
  applyProviderUI(provider);

  els.autoCreate.checked = !!settings.autoCreateFolders;
  els.threshold.value = String(clampThreshold(settings.confidenceThreshold));
  renderThreshold();
  els.notify.checked = !!settings.notify;
  els.xButton.checked = !!settings.xButton;

  clearBaseUrlError();
  clearTestResult();
  updateDirty();
}

function setStatus(text, cls) {
  els.saveStatus.textContent = text;
  els.saveStatus.classList.remove("is-dirty", "is-error", "is-ok");
  if (cls) els.saveStatus.classList.add(cls);
}

let statusTimer = 0;
function updateDirty() {
  if (state.saving) return;
  const dirty = isDirty();
  els.save.disabled = !dirty;
  els.revert.disabled = !dirty;
  if (dirty) {
    clearTimeout(statusTimer);
    setStatus("Unsaved changes", "is-dirty");
  } else if (els.saveStatus.classList.contains("is-dirty")) {
    setStatus("", null);
  }
}

function showBaseUrlError(msg) {
  els.baseUrlError.textContent = msg;
  els.baseUrlError.hidden = false;
  els.baseUrl.setAttribute("aria-invalid", "true");
}

function clearBaseUrlError() {
  els.baseUrlError.hidden = true;
  els.baseUrlError.textContent = "";
  els.baseUrl.removeAttribute("aria-invalid");
}

function clearTestResult() {
  els.testResult.textContent = "";
  els.testResult.classList.remove("is-ok", "is-error");
}

function showTestResult(ok, text) {
  els.testResult.textContent = text;
  els.testResult.classList.toggle("is-ok", ok);
  els.testResult.classList.toggle("is-error", !ok);
}

// ---------------------------------------------------------------- actions

function onProviderChange() {
  const prev = state.provider;
  const next = currentProvider();
  if (next === prev) return;
  state.modelByProvider[prev] = currentModel() || DEFAULT_MODEL[prev];
  state.keyByProvider[prev] = els.apiKey.value.trim();
  abortRefresh();
  state.provider = next;
  els.apiKey.value = state.keyByProvider[next] || "";
  renderModelOptions(next, state.modelByProvider[next] || DEFAULT_MODEL[next]);
  applyProviderUI(next);
  clearTestResult();
  clearBaseUrlError();
  clearKeyError();
  updateDirty();
}

function onModelSelectChange() {
  const isCustom = els.modelSelect.value === CUSTOM;
  els.modelCustom.hidden = !isCustom;
  if (isCustom) els.modelCustom.focus();
  state.modelByProvider[state.provider] = currentModel() || DEFAULT_MODEL[state.provider];
  renderModelWarning(state.provider);
  clearTestResult();
  updateDirty();
}

function onToggleKey() {
  const show = els.apiKey.type === "password";
  els.apiKey.type = show ? "text" : "password";
  els.toggleKey.textContent = show ? "Hide" : "Show";
  els.toggleKey.setAttribute("aria-pressed", show ? "true" : "false");
}

function validateDraft(draft) {
  if (draft.provider === "custom") {
    const check = checkBaseUrl(els.baseUrl.value);
    if (check.error) {
      showBaseUrlError(check.error);
      return { ok: false };
    }
    clearBaseUrlError();
    return { ok: true, check };
  }
  clearBaseUrlError();
  return { ok: true, check: null };
}

async function onSubmit(event) {
  event.preventDefault();
  if (state.saving) return;
  if (!guardCustomKey()) {
    setStatus("Enter the API key for this endpoint.", "is-error");
    els.apiKey.focus();
    return;
  }
  const draft = readDraft();
  const v = validateDraft(draft);
  if (!v.ok) {
    setStatus("Fix the highlighted field.", "is-error");
    els.baseUrl.focus();
    return;
  }

  state.saving = true;
  setBusy(els.save, true, "Saving…");
  els.revert.disabled = true;
  try {
    // Permission request must be the first await so it still counts as a user gesture.
    const granted = await ensureHostPermission(v.check);
    if (!granted) {
      showBaseUrlError(`Permission for ${v.check.origin} was not granted. The extension can't reach this endpoint without it.`);
      setStatus("Not saved — permission needed.", "is-error");
      return;
    }
    if (v.check) draft.baseUrl = v.check.url;
    state.keyByProvider[draft.provider] = draft.apiKey;
    draft.apiKeys = Object.fromEntries(
      Object.entries(state.keyByProvider).filter(([k, val]) => isProvider(k) && typeof val === "string" && val.trim())
    );
    const saved = await saveSettings(draft);
    state.saved = { ...DEFAULT_SETTINGS, ...(saved || draft) };
    els.baseUrl.value = normalizeBaseUrl(state.saved.baseUrl);
    if (draft.provider === "custom") state.customKeyOrigin = draft.apiKey && v.check ? v.check.origin : null;
    setStatus("Saved", "is-ok");
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      if (els.saveStatus.classList.contains("is-ok")) setStatus("", null);
    }, 2500);
    toast("Settings saved");
  } catch (err) {
    setStatus(`Couldn't save: ${err && err.message ? err.message : "unknown error"}`, "is-error");
  } finally {
    state.saving = false;
    setBusy(els.save, false, "Save changes");
    updateDirty();
  }
}

function onRevert() {
  fillForm(state.saved);
  setStatus("Changes discarded", null);
}

async function onTest() {
  if (state.testing) return;
  if (!guardCustomKey()) {
    showTestResult(false, "Enter the API key for this endpoint.");
    els.apiKey.focus();
    return;
  }
  const draft = readDraft();
  if (!draft.apiKey) {
    showTestResult(false, "Enter an API key first.");
    els.apiKey.focus();
    return;
  }
  const v = validateDraft(draft);
  if (!v.ok) {
    showTestResult(false, "Fix the base URL first.");
    return;
  }

  state.testing = true;
  setBusy(els.testBtn, true, "Testing…");
  clearTestResult();
  try {
    const granted = await ensureHostPermission(v.check);
    if (!granted) {
      showTestResult(false, `Permission for ${v.check.origin} is needed to reach this endpoint.`);
      return;
    }
    if (v.check) draft.baseUrl = v.check.url;
    const res = await llm.testConnection({ ...DEFAULT_SETTINGS, ...state.saved, ...draft });
    const model = res && res.model ? res.model : draft.model;
    showTestResult(true, `Connected · ${model}`);
  } catch (err) {
    showTestResult(false, friendlyLLMError(err));
  } finally {
    state.testing = false;
    setBusy(els.testBtn, false, "Test connection");
  }
}

// ---------------------------------------------------------------- model refresh

function abortRefresh() {
  if (state.refreshing) state.refreshing.abort();
  state.refreshing = null;
  state.refreshStatus = null;
  setBusy(els.refreshModels, false, REFRESH_LABEL);
}

async function onRefreshModels() {
  if (state.refreshing) return;
  const provider = currentProvider();
  const p = PROVIDERS[provider];
  if (!guardCustomKey()) {
    setRefreshStatus(provider, false, "Enter the API key for this endpoint.");
    els.apiKey.focus();
    return;
  }
  const draft = readDraft();

  // Synchronous checks only before the permission prompt, so it stays inside the click gesture.
  let check = null;
  if (provider === "custom") {
    check = checkBaseUrl(els.baseUrl.value);
    if (check.error) {
      showBaseUrlError(check.error);
      setRefreshStatus(provider, false, "Enter your endpoint's base URL first.");
      els.baseUrl.focus();
      return;
    }
  }
  if (!draft.apiKey && !p.modelsPublic) {
    setRefreshStatus(provider, false, "Add your API key first.");
    els.apiKey.focus();
    return;
  }
  if (typeof llm.listModels !== "function") {
    setRefreshStatus(provider, false, "Refreshing models isn't available in this version.");
    return;
  }

  const controller = new AbortController();
  state.refreshing = controller;
  state.refreshStatus = null;
  setBusy(els.refreshModels, true, "Refreshing…");
  els.modelsStatus.classList.remove("is-ok", "is-error");
  els.modelsStatus.textContent = `Loading ${p.label}'s models…`;
  try {
    // Must be the first await: Chrome only shows the permission prompt during a user gesture.
    const granted = await ensureHostPermission(check);
    if (!granted) {
      setRefreshStatus(provider, false, `Permission for ${check.origin} is needed to reach this endpoint.`);
      return;
    }
    if (check) draft.baseUrl = check.url;
    const raw = await llm.listModels({ ...DEFAULT_SETTINGS, ...state.saved, ...draft }, { signal: controller.signal });
    if (controller.signal.aborted) return;
    const models = cleanModels(raw);
    // Custom lists are tied to the endpoint they came from.
    const meta = check ? { baseUrl: check.url } : undefined;
    state.modelCache = { ...state.modelCache, [provider]: { at: Date.now(), models, ...(meta || {}) } };
    if (typeof storage.saveModelCache === "function") {
      try {
        await storage.saveModelCache(provider, models, meta);
      } catch {
        /* keep the in-memory list; it just won't survive a reload */
      }
    }
    if (state.refreshing !== controller) return; // provider changed / form refilled meanwhile
    const text = models.length
      ? `Found ${models.length} model${models.length === 1 ? "" : "s"} · just now`
      : "The provider returned no chat models.";
    state.refreshStatus = { provider, ok: models.length > 0, text };
    // Re-render, keeping what the user has selected or typed.
    renderModelOptions(provider, currentModel() || state.modelByProvider[provider] || DEFAULT_MODEL[provider]);
    updateDirty();
  } catch (err) {
    if (controller.signal.aborted || (err && (err.name === "AbortError" || err.kind === "aborted"))) return;
    setRefreshStatus(provider, false, friendlyRefreshError(err));
  } finally {
    if (state.refreshing === controller) {
      state.refreshing = null;
      setBusy(els.refreshModels, false, REFRESH_LABEL);
    }
  }
}

async function loadModelCache() {
  if (typeof storage.getModelCache !== "function") return;
  try {
    const cache = await storage.getModelCache();
    const next = {};
    if (cache && typeof cache === "object") {
      for (const id of PROVIDER_IDS) {
        const e = cache[id];
        if (e && Array.isArray(e.models)) {
          next[id] = { at: Number(e.at) || 0, models: cleanModels(e.models) };
          if (typeof e.baseUrl === "string") next[id].baseUrl = normalizeBaseUrl(e.baseUrl);
        }
      }
    }
    state.modelCache = next;
  } catch {
    state.modelCache = {};
  }
}

// ---------------------------------------------------------------- shortcuts

async function renderShortcuts() {
  let commands = [];
  try {
    commands = await chrome.commands.getAll();
  } catch {
    commands = [];
  }
  const byName = new Map(commands.map((c) => [c.name, c]));
  const names = [...SHORTCUT_ORDER, ...commands.map((c) => c.name).filter((n) => !SHORTCUT_ORDER.includes(n))];

  const frag = document.createDocumentFragment();
  for (const name of names) {
    const cmd = byName.get(name);
    if (!cmd && !SHORTCUT_LABELS[name]) continue;
    const li = document.createElement("li");
    const desc = document.createElement("span");
    desc.className = "desc";
    desc.textContent = SHORTCUT_LABELS[name] || (cmd && cmd.description) || name;
    const key = document.createElement("span");
    if (cmd && cmd.shortcut) {
      key.className = "kbd";
      key.textContent = cmd.shortcut;
    } else {
      key.className = "unset";
      key.textContent = "Not set";
    }
    li.append(desc, key);
    frag.append(li);
  }
  els.shortcutList.replaceChildren(frag);
}

async function onOpenShortcuts() {
  try {
    await chrome.tabs.create({ url: SHORTCUTS_URL });
  } catch {
    await onCopyShortcuts();
  }
}

async function onCopyShortcuts() {
  try {
    await navigator.clipboard.writeText(SHORTCUTS_URL);
    toast("Copied — paste it into the address bar");
  } catch {
    toast(`Open ${SHORTCUTS_URL} in a new tab`);
  }
}

// ---------------------------------------------------------------- init

function bindEvents() {
  els.providerPicker.addEventListener("change", (e) => {
    if (e.target && e.target.name === "provider") onProviderChange();
  });
  els.modelSelect.addEventListener("change", onModelSelectChange);
  els.modelCustom.addEventListener("input", () => {
    state.modelByProvider[state.provider] = currentModel() || DEFAULT_MODEL[state.provider];
    clearTestResult();
    updateDirty();
  });
  els.refreshModels.addEventListener("click", onRefreshModels);
  els.apiKey.addEventListener("input", () => {
    clearTestResult();
    clearKeyError();
    if (currentProvider() === "custom") {
      // A key the user types belongs to the endpoint currently entered.
      state.customKeyOrigin = els.apiKey.value.trim() ? originOf(els.baseUrl.value) || "pending" : null;
    }
    if (state.refreshStatus && !state.refreshStatus.ok) {
      state.refreshStatus = null;
      renderModelsStatus(state.provider);
    }
    updateDirty();
  });
  els.baseUrl.addEventListener("input", () => {
    clearBaseUrlError();
    clearTestResult();
    // The cached custom model list only applies to the endpoint it came from.
    if (state.modelCache.custom && currentProvider() === "custom") {
      renderModelOptions("custom", currentModel() || state.modelByProvider.custom || "");
    }
    updateDirty();
  });
  // Once the user finishes editing the URL, drop a key that belongs to another endpoint.
  els.baseUrl.addEventListener("change", () => {
    guardCustomKey();
  });
  els.toggleKey.addEventListener("click", onToggleKey);
  els.threshold.addEventListener("input", () => {
    renderThreshold();
    updateDirty();
  });
  for (const el of [els.autoCreate, els.notify, els.xButton]) {
    el.addEventListener("change", updateDirty);
  }
  els.testBtn.addEventListener("click", onTest);
  els.form.addEventListener("submit", onSubmit);
  els.revert.addEventListener("click", onRevert);
  els.openShortcuts.addEventListener("click", onOpenShortcuts);
  els.copyShortcuts.addEventListener("click", onCopyShortcuts);
  els.openOrganizer.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("src/ui/organize.html") });
  });

  window.addEventListener("beforeunload", (e) => {
    if (!state.saving && isDirty()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // Keep in sync if settings change elsewhere (e.g. another options tab) and we have no local edits.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.settings || state.saving) return;
    const dirty = isDirty();
    state.saved = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    if (!dirty) fillForm(state.saved);
    else updateDirty();
  });

  // Re-read shortcuts when the user comes back from chrome://extensions/shortcuts.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      renderShortcuts();
      renderModelsStatus(state.provider); // keeps "updated … ago" fresh
    }
  });
}

async function init() {
  renderProviderOptions();
  bindEvents();
  renderShortcuts();
  const cacheLoaded = loadModelCache();
  try {
    state.saved = { ...DEFAULT_SETTINGS, ...(await getSettings()) };
  } catch (err) {
    state.saved = { ...DEFAULT_SETTINGS };
    els.loadError.textContent = `Couldn't load saved settings (${err && err.message ? err.message : "unknown error"}). Showing defaults.`;
    els.loadError.hidden = false;
  }
  await cacheLoaded;
  fillForm(state.saved);
  if (!String(state.saved.apiKey || "").trim()) els.apiKey.focus();
}

init();
