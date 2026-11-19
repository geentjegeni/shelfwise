// Offscreen document (reason: CLIPBOARD). Created by the service worker,
// which cannot touch the clipboard itself. On load it reads the clipboard
// text once and reports it back with a CLIPBOARD_TEXT message; the service
// worker then closes this document.

const MAX_TEXT = 10000;

async function readViaClipboardApi() {
  if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
    throw new Error("Clipboard API unavailable");
  }
  // Usually rejects in offscreen documents because they never have focus;
  // the execCommand fallback below covers that case.
  return navigator.clipboard.readText();
}

function readViaExecCommand() {
  const area = document.getElementById("paste-target") || document.createElement("textarea");
  if (!area.isConnected) document.body.appendChild(area);
  area.value = "";
  area.focus();
  const ok = document.execCommand("paste");
  const text = area.value;
  area.value = "";
  if (!ok) throw new Error("Paste command was rejected");
  return text;
}

async function readClipboardText() {
  try {
    const text = await readViaClipboardApi();
    if (typeof text === "string" && text) return text;
  } catch {
    // fall through to execCommand
  }
  return readViaExecCommand();
}

async function report() {
  let message;
  try {
    const text = await readClipboardText();
    message = { type: "CLIPBOARD_TEXT", text: String(text || "").slice(0, MAX_TEXT) };
  } catch (err) {
    message = {
      type: "CLIPBOARD_TEXT",
      text: "",
      error: (err && err.message) || "Clipboard read failed",
    };
  }
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // Service worker went away; nothing else to do.
  }
}

report();
