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
  const audio = await ev("window.__audio || null");
  if (audio && !args.includes("--no-audio")) await mixAudio(audio, duration);
  const poster = opt("--poster", null);
  if (poster !== null) await setPoster(Number(poster));
  console.log(`\nwrote ${out}`);
}

// --poster <t>: saves the frame at t as <out>.jpg and puts it on frame 0 too, so players and
// feeds show a settled, readable frame as the thumbnail instead of the empty first frame.
async function setPoster(t) {
  const run = (a) => new Promise((res, rej) => {
    const p = spawn("ffmpeg", ["-y", "-loglevel", "error", ...a], { stdio: "inherit" });
    p.on("close", (c) => (c === 0 ? res() : rej(new Error("ffmpeg exited " + c))));
  });
  const jpg = out.replace(/\.mp4$/, ".jpg"), tmp = out.replace(/\.mp4$/, ".poster.mp4");
  await run(["-ss", String(t), "-i", out, "-frames:v", "1", "-q:v", "2", jpg]);
  await run(["-i", out, "-i", jpg, "-filter_complex", "[0:v][1:v]overlay=enable='eq(n,0)'[v]", "-map", "[v]", "-map", "0:a?",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-preset", "medium", "-c:a", "copy", "-movflags", "+faststart", tmp]);
  const { renameSync } = await import("node:fs");
  renameSync(tmp, out);
  console.log(`\nposter ${jpg}`);
}

// Mixes the page's audio plan (window.__audio = { music, cues: [{t, src, vol}] }) into the MP4.
// Paths are relative to the page. Music is trimmed to the video and faded; cues are delayed to their time.
async function mixAudio({ music, cues = [] }, duration) {
  const inputs = [], filters = [], labels = [];
  if (music) {
    inputs.push("-i", join(here, music.src));
    const fo = music.fadeOut || 1;
    filters.push(`[1:a]atrim=0:${duration},asetpts=N/SR/TB,afade=t=in:d=${music.fadeIn || 0.2},afade=t=out:st=${(duration - fo).toFixed(3)}:d=${fo},volume=${music.vol}[m]`);
    labels.push("[m]");
  }
  cues.forEach((c, k) => {
    const idx = inputs.length / 2 + 1;
    inputs.push("-i", join(here, c.src));
    const ms = Math.round(c.t * 1000);
    filters.push(`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${ms}|${ms},volume=${c.vol}[c${k}]`);
    labels.push(`[c${k}]`);
  });
  if (!labels.length) return;
  filters.push(`${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest,atrim=0:${duration},loudnorm=I=-14:TP=-1.2:LRA=11,aresample=48000[a]`);
  const tmp = out.replace(/\.mp4$/, ".mix.mp4");
  await new Promise((res, rej) => {
    const p = spawn("ffmpeg", ["-y", "-loglevel", "error", "-i", out, ...inputs, "-filter_complex", filters.join(";"),
      "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-shortest", tmp], { stdio: "inherit" });
    p.on("close", (c) => (c === 0 ? res() : rej(new Error("audio mix failed: ffmpeg exited " + c))));
  });
  const { renameSync } = await import("node:fs");
  renameSync(tmp, out);
  console.log(`
mixed ${cues.length} cues${music ? " + music" : ""}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(async () => {
    try { ws && ws.close(); } catch {}
    chrome.kill();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  });
