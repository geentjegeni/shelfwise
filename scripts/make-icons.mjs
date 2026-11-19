#!/usr/bin/env node
// Generates icons/icon{16,32,48,128}.png with zero dependencies.
// Draws a white bookmark ribbon with an amber sparkle on an indigo rounded
// square, using analytic shapes + supersampling for anti-aliasing, then
// encodes RGBA PNGs with node:zlib.
//
// Usage: node scripts/make-icons.mjs

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "icons");
const SIZES = [16, 32, 48, 128];

// ---------------------------------------------------------------------------
// PNG encoding
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

/** @param {Uint8Array} rgba width*height*4 bytes, non-premultiplied */
function encodePNG(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Shapes (normalized coordinates 0..1, origin top-left)
// ---------------------------------------------------------------------------

function hex(h) {
  const n = parseInt(h.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const INDIGO_TOP = hex("#6366F1");
const INDIGO_BOTTOM = hex("#4338CA");
const WHITE = hex("#FFFFFF");
const AMBER = hex("#FBBF24");

function insideRoundedRect(x, y, l, t, r, b, radius) {
  if (x < l || x > r || y < t || y > b) return false;
  const cx = Math.min(Math.max(x, l + radius), r - radius);
  const cy = Math.min(Math.max(y, t + radius), b - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

// Bookmark ribbon: rounded top, V-notch at the bottom.
const BM = { l: 0.27, r: 0.61, t: 0.2, b: 0.8, notch: 0.17, radius: 0.05 };

function insideBookmark(x, y) {
  const { l, r, t, b, notch, radius } = BM;
  if (x < l || x > r || y < t || y > b) return false;
  // Rounded top corners.
  if (y < t + radius && !insideRoundedRect(x, y, l, t, r, b, radius)) return false;
  const cx = (l + r) / 2;
  const hw = (r - l) / 2;
  const limit = b - notch * (1 - Math.abs(x - cx) / hw);
  return y <= limit;
}

// Four-point sparkle: |dx|^p + |dy|^p <= r^p with p < 1 gives concave arms.
function insideSparkle(x, y, cx, cy, r) {
  const p = 0.55;
  const dx = Math.abs(x - cx) / r;
  const dy = Math.abs(y - cy) / r;
  return Math.pow(dx, p) + Math.pow(dy, p) <= 1;
}

// Thin indigo halo around the sparkle so it separates from the ribbon.
function insideSparkleHalo(x, y, cx, cy, r) {
  return insideSparkle(x, y, cx, cy, r * 1.32);
}

const SPARK_BIG = { cx: 0.71, cy: 0.31, r: 0.17 };
const SPARK_SMALL = { cx: 0.79, cy: 0.56, r: 0.075 };

/** Returns [r,g,b,a] (a in 0..1) for a sample point. */
function sample(x, y, size) {
  // Slightly smaller corner radius on tiny sizes keeps the square readable.
  const radius = size <= 16 ? 0.2 : 0.23;
  if (!insideRoundedRect(x, y, 0, 0, 1, 1, radius)) return [0, 0, 0, 0];

  const showSmallSpark = size >= 32;
  if (insideSparkle(x, y, SPARK_BIG.cx, SPARK_BIG.cy, SPARK_BIG.r)) return [...AMBER, 1];
  if (showSmallSpark && insideSparkle(x, y, SPARK_SMALL.cx, SPARK_SMALL.cy, SPARK_SMALL.r)) {
    return [...AMBER, 1];
  }

  const bg = INDIGO_TOP.map((c, i) => c + (INDIGO_BOTTOM[i] - c) * y);
  const inHalo =
    insideSparkleHalo(x, y, SPARK_BIG.cx, SPARK_BIG.cy, SPARK_BIG.r) ||
    (showSmallSpark && insideSparkleHalo(x, y, SPARK_SMALL.cx, SPARK_SMALL.cy, SPARK_SMALL.r));
  if (!inHalo && insideBookmark(x, y)) return [...WHITE, 1];
  return [...bg, 1];
}

function render(size) {
  const ss = size <= 32 ? 8 : 4; // supersampling factor per axis
  const rgba = new Uint8Array(size * size * 4);
  const n = ss * ss;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          const [cr, cg, cb, ca] = sample(x, y, size);
          // Accumulate premultiplied to avoid dark fringes at the edges.
          r += cr * ca;
          g += cg * ca;
          b += cb * ca;
          a += ca;
        }
      }
      const o = (py * size + px) * 4;
      if (a > 0) {
        rgba[o] = Math.round(r / a);
        rgba[o + 1] = Math.round(g / a);
        rgba[o + 2] = Math.round(b / a);
      }
      rgba[o + 3] = Math.round((a / n) * 255);
    }
  }
  return rgba;
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = encodePNG(size, size, render(size));
  const file = join(OUT_DIR, `icon${size}.png`);
  writeFileSync(file, png);
  console.log(`wrote ${file} (${png.length} bytes)`);
}
