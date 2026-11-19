// Builds the Chrome Web Store upload: dist/shelfwise-<version>.zip
// containing only what the extension needs (manifest, src, icons, LICENSE).
import { readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version, name } = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const outDir = join(root, "dist");
const out = join(outDir, `${slug}-${version}.zip`);
const include = ["manifest.json", "src", "icons", "LICENSE"];

for (const p of include) if (!existsSync(join(root, p))) throw new Error(`missing ${p}`);
mkdirSync(outDir, { recursive: true });
rmSync(out, { force: true });

// Windows ships bsdtar (zip-capable); elsewhere use `zip`.
const winTar = "C:\\Windows\\System32\\tar.exe";
const r = process.platform === "win32" && existsSync(winTar)
  ? spawnSync(winTar, ["-a", "-c", "-f", out, ...include], { cwd: root, stdio: "inherit" })
  : spawnSync("zip", ["-r", "-q", out, ...include, "-x", "*.DS_Store"], { cwd: root, stdio: "inherit" });
if (r.status !== 0) throw new Error("zip failed");
console.log(`wrote ${out}`);
