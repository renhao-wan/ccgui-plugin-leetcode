#!/usr/bin/env node
/**
 * 生成 docs/icon.png：256×256、超采样抗锯齿、零依赖。
 * 力扣橙底板 + 白色代码括号 </>
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "..", "docs", "icon.png");
const OUT_SVG = path.join(HERE, "..", "docs", "icon.svg");

const W = 256;
const H = 256;
const S = 4;
const CW = W * S;
const CH = H * S;

const PLATE = [255, 161, 22, 255];
const INK = [255, 255, 255, 255];

const canvas = new Float32Array(CW * CH * 4);

function blend(x, y, color) {
  const px = Math.round(x);
  const py = Math.round(y);
  if (px < 0 || py < 0 || px >= CW || py >= CH) return;
  const i = (py * CW + px) * 4;
  const a = color[3] / 255;
  canvas[i] = canvas[i] * (1 - a) + color[0] * a;
  canvas[i + 1] = canvas[i + 1] * (1 - a) + color[1] * a;
  canvas[i + 2] = canvas[i + 2] * (1 - a) + color[2] * a;
  canvas[i + 3] = Math.max(canvas[i + 3], color[3]);
}

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function fillRoundRect(x0, y0, x1, y1, r, color) {
  for (let y = Math.floor(y0); y <= Math.ceil(y1); y++) {
    for (let x = Math.floor(x0); x <= Math.ceil(x1); x++) {
      if (insideRoundRect(x, y, x0, y0, x1, y1, r)) blend(x, y, color);
    }
  }
}

function fillCapsule(x0, y0, x1, y1, r, color) {
  const minX = Math.floor(Math.min(x0, x1) - r);
  const maxX = Math.ceil(Math.max(x0, x1) + r);
  const minY = Math.floor(Math.min(y0, y1) - r);
  const maxY = Math.ceil(Math.max(y0, y1) + r);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy || 1;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2));
      const px = x0 + dx * t;
      const py = y0 + dy * t;
      const ddx = x - px;
      const ddy = y - py;
      if (ddx * ddx + ddy * ddy <= r * r) blend(x, y, color);
    }
  }
}

// 底板
fillRoundRect(24 * S, 24 * S, 232 * S, 232 * S, 52 * S, PLATE);

// 左括号 <
fillCapsule(108 * S, 78 * S, 72 * S, 128 * S, 14 * S, INK);
fillCapsule(72 * S, 128 * S, 108 * S, 178 * S, 14 * S, INK);
// 右括号 >
fillCapsule(148 * S, 78 * S, 184 * S, 128 * S, 14 * S, INK);
fillCapsule(184 * S, 128 * S, 148 * S, 178 * S, 14 * S, INK);
// 斜杠 /
fillCapsule(148 * S, 72 * S, 108 * S, 184 * S, 12 * S, INK);

const rgba = Buffer.alloc(W * H * 4);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < S; sy++) {
      for (let sx = 0; sx < S; sx++) {
        const i = ((y * S + sy) * CW + (x * S + sx)) * 4;
        r += canvas[i];
        g += canvas[i + 1];
        b += canvas[i + 2];
        a += canvas[i + 3];
      }
    }
    const n = S * S;
    const o = (y * W + x) * 4;
    rgba[o] = Math.round(r / n);
    rgba[o + 1] = Math.round(g / n);
    rgba[o + 2] = Math.round(b / n);
    rgba[o + 3] = Math.round(a / n);
  }
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typ = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typ, data])), 0);
  return Buffer.concat([len, typ, data, crc]);
}

const raw = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y++) {
  raw[y * (W * 4 + 1)] = 0;
  rgba.copy(raw, y * (W * 4 + 1) + 1, y * W * 4, (y + 1) * W * 4);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8;
ihdr[9] = 6;
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, png);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <rect x="24" y="24" width="208" height="208" rx="52" fill="#ffa116"/>
  <path d="M108 78 L72 128 L108 178" fill="none" stroke="#fff" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M148 78 L184 128 L148 178" fill="none" stroke="#fff" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M148 72 L108 184" fill="none" stroke="#fff" stroke-width="24" stroke-linecap="round"/>
</svg>
`;
fs.writeFileSync(OUT_SVG, svg, "utf8");
process.stdout.write("wrote " + OUT + " and icon.svg\n");
