#!/usr/bin/env node
// Draws the Vibe64 browser extension's icons (this package's extension/icons/icon<size>.png): a
// rounded square in the Vibe64 tab group's purple with a white "64", each pixel 4x4-supersampled. Run it again only
// to change the icons, and commit the PNGs it writes. Node built-ins only.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

export const ICON_SIZES = Object.freeze([16, 32, 48, 128]);
const PURPLE = [0x67, 0x50, 0xa4];
const CORNER = 0.22;
const STROKE = 0.09;
// The "64", in a unit square: the 6's bowl and its stem, and the 4's three strokes.
const BOWL = { x: 0.335, y: 0.615, r: 0.125 };
const SEGMENTS = Object.freeze([
  [0.215, 0.6, 0.38, 0.27],
  [0.7, 0.27, 0.7, 0.76],
  [0.7, 0.27, 0.53, 0.61],
  [0.53, 0.61, 0.8, 0.61]
]);

function insideSquare(x, y) {
  const dx = Math.max(CORNER - x, 0, x - (1 - CORNER));
  const dy = Math.max(CORNER - y, 0, y - (1 - CORNER));
  return dx * dx + dy * dy <= CORNER * CORNER;
}

function segmentDistance(x, y, [ax, ay, bx, by]) {
  const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(x - (ax + t * (bx - ax)), y - (ay + t * (by - ay)));
}

function onGlyph(x, y) {
  if (Math.abs(Math.hypot(x - BOWL.x, y - BOWL.y) - BOWL.r) <= STROKE / 2) return true;
  return SEGMENTS.some((segment) => segmentDistance(x, y, segment) <= STROKE / 2);
}

function pixels(size) {
  const samples = 4;
  const rgba = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let square = 0;
      let glyph = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (px + (sx + 0.5) / samples) / size;
          const y = (py + (sy + 0.5) / samples) / size;
          if (!insideSquare(x, y)) continue;
          square += 1;
          if (onGlyph(x, y)) glyph += 1;
        }
      }
      const at = (py * size + px) * 4;
      const white = square ? glyph / square : 0;
      for (let channel = 0; channel < 3; channel += 1) {
        rgba[at + channel] = Math.round(PURPLE[channel] + (255 - PURPLE[channel]) * white);
      }
      rgba[at + 3] = Math.round((255 * square) / samples ** 2);
    }
  }
  return rgba;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function iconPng(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rgba = pixels(size);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row += 1) rgba.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const folder = fileURLToPath(new URL("../extension/icons/", import.meta.url));
await mkdir(folder, { recursive: true });
for (const size of ICON_SIZES) await writeFile(path.join(folder, `icon${size}.png`), iconPng(size));
process.stdout.write(`${ICON_SIZES.map((size) => `icon${size}.png`).join(", ")} in ${path.relative(process.cwd(), folder)}\n`);
