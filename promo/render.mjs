// Renders promo/scene.html to an MP4: headless Chrome (CDP) screenshots each
// frame at a fixed time t, ffmpeg encodes. Deterministic — no screen recording.
// Usage: node promo/render.mjs [out.mp4] [--fps 30] [--frames t1,t2,... (PNG stills)] [--page scene.html] [--width 1920 --height 1080] [--out-prefix still-]
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const out = resolve(args.find((a) => a.endsWith(".mp4")) || join(here, "shelfwise-demo.mp4"));
const fps = Number(opt("--fps", 30));
const stills = opt("--frames", null);
const W = Number(opt("--width", 1920)), H = Number(opt("--height", 1080)), PAGE = opt("--page", "scene.html"), PORT = 9333 + Math.floor(Math.random() * 500);
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

const profile = mkdtempSync(join(tmpdir(), "sbm-render-"));
const chrome = spawn(CHROME, [
  "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-default-browser-check",
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, "--allow-file-access-from-files", "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pageWs() {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((x) => x.type === "page");
      if (p) return p.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("Chrome DevTools endpoint not reachable");
}

let ws, nextId = 1;
const pending = new Map(), waiters = [];
function send(method, params = {}) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}
function waitEvent(method) { return new Promise((res) => waiters.push({ method, res })); }

async function main() {
  ws = new WebSocket(await pageWs());
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    } else if (msg.method) {
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].method === msg.method) { waiters[i].res(msg.params); waiters.splice(i, 1); }
    }
  };
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  const loaded = waitEvent("Page.loadEventFired");
  await send("Page.navigate", { url: pathToFileURL(join(here, PAGE.split("?")[0])).href + (PAGE.includes("?") ? "?" + PAGE.split("?")[1] : "") + "#render" });
  await loaded;
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  await ev("document.fonts.ready.then(() => Promise.all([...document.images].map(i => i.decode().catch(() => null))))");
  await ev("window.__init()");
  const duration = await ev("window.__duration");

  if (stills) {
    for (const t of stills.split(",").map(Number)) {
      await ev(`window.__render(${t})`);
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      const f = join(here, opt("--out-prefix", "still-") + `${String(t).replace(".", "_")}.png`);
      writeFileSync(f, Buffer.from(data, "base64"));
      console.log("wrote", f);
    }
    return;
  }

  const frames = Math.round(duration * fps);
  const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-preset", "medium", "-movflags", "+faststart", "-r", String(fps), out],
    { stdio: ["pipe", "inherit", "inherit"] });
  const ffDone = new Promise((res, rej) => ff.on("close", (c) => (c === 0 ? res() : rej(new Error("ffmpeg exited " + c)))));
  const started = Date.now();
  for (let f = 0; f < frames; f++) {
    await ev(`window.__render(${(f / fps).toFixed(4)})`);
    const { data } = await send("Page.captureScreenshot", { format: "jpeg", quality: 95, optimizeForSpeed: true });
    const buf = Buffer.from(data, "base64");
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
    if (f % 60 === 0) process.stdout.write(`\rframe ${f}/${frames} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  }
  ff.stdin.end();
  await ffDone;
  console.log(`\nwrote ${out}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    try { ws && ws.close(); } catch {}
    chrome.kill();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  });
