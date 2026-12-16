#!/usr/bin/env node
/**
 * Rasterises the ALLMOVA mark into the Android launcher/splash PNGs and writes
 * the Android 13 monochrome (themed-icon) vector.
 *
 * The geometry below mirrors `ALLMOVA_MARK_*` in `src/lib/allmovaBrand.ts`;
 * keep the two in sync (`npm run test:icons` fails when they drift). The script
 * is dependency-free (zlib + a small scanline rasteriser) so it runs in CI
 * without adding a package.
 *
 * Launcher layers:
 *   mipmap-{mdpi..xxxhdpi}/ic_launcher.png          legacy tile, mark + charcoal
 *   mipmap-{mdpi..xxxhdpi}/ic_launcher_round.png    legacy round tile
 *   mipmap-{mdpi..xxxhdpi}/ic_launcher_foreground.png  108 dp adaptive layer
 *   drawable/ic_launcher_monochrome.xml             Android 13 themed layer
 *
 * The adaptive foreground lives only in the density buckets: a bitmap inside an
 * `anydpi` folder is stored with `DENSITY_ANY` and drawn at ~0.6 % scale, which
 * left the launcher showing the charcoal tile with no mark at all.
 *
 *   node scripts/generate-android-brand-assets.mjs
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RES = fileURLToPath(new URL('../android/app/src/main/res', import.meta.url));

const CHARCOAL = [0x0d, 0x11, 0x12];
const LIME_BRIGHT = [0xd5, 0xff, 0x24];
const LIME_DEEP = [0x69, 0xd9, 0x00];
const WHITE = [0xff, 0xff, 0xff];
const WHITE_SHADE = [0xd9, 0xe0, 0xe2];

const CONTENT = { x: 45, y: 80, width: 435, height: 285 };

const LIME_PATHS = [
  'M105 290 L230 95 Q240 80 256 80 L285 80 L345 174 L300 174 L258 119 L165 290 Z',
  'M45 365 C130 260 240 215 440 180 C465 176 480 185 452 198 C280 245 170 290 135 365 Z',
];
const WHITE_PATHS = [
  'M160 365 L248 270 L285 310 L245 365 Z',
  'M290 240 L390 365 L335 365 L270 280 Z',
];

// Per-path gradient boxes, matching the canvas renderer's objectBoundingBox ramp.
const LIME_BOXES = [
  { x: 105, y: 80, width: 240, height: 210 },
  { x: 45, y: 176, width: 435, height: 189 },
];
const WHITE_BOXES = [
  { x: 160, y: 270, width: 125, height: 95 },
  { x: 270, y: 240, width: 120, height: 125 },
];

/* ------------------------------------------------------------------ paths */

function parsePath(d) {
  const tokens = d.match(/[MLQCZ]|-?\d*\.?\d+/g) ?? [];
  const polygons = [];
  let polygon = null;
  let cursor = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  let i = 0;
  const num = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const cmd = tokens[i++];
    if (cmd === 'M') {
      cursor = { x: num(), y: num() };
      start = cursor;
      polygon = [cursor];
      polygons.push(polygon);
    } else if (cmd === 'L') {
      cursor = { x: num(), y: num() };
      polygon.push(cursor);
    } else if (cmd === 'Q') {
      const c = { x: num(), y: num() };
      const end = { x: num(), y: num() };
      for (let s = 1; s <= 24; s += 1) {
        const t = s / 24;
        const u = 1 - t;
        polygon.push({
          x: u * u * cursor.x + 2 * u * t * c.x + t * t * end.x,
          y: u * u * cursor.y + 2 * u * t * c.y + t * t * end.y,
        });
      }
      cursor = end;
    } else if (cmd === 'C') {
      const c1 = { x: num(), y: num() };
      const c2 = { x: num(), y: num() };
      const end = { x: num(), y: num() };
      for (let s = 1; s <= 32; s += 1) {
        const t = s / 32;
        const u = 1 - t;
        polygon.push({
          x: u * u * u * cursor.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * end.x,
          y: u * u * u * cursor.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * end.y,
        });
      }
      cursor = end;
    } else if (cmd === 'Z') {
      cursor = start;
      polygon = null;
    }
  }
  return polygons.filter((p) => p.length >= 3);
}

/**
 * Largest distance from the content-box centre to a painted vertex, in 512-unit
 * brand space. Adaptive-icon layers are cropped by a mask, so this *radius*
 * (not the box) decides how large the mark may be.
 */
const MARK_RADIUS = (() => {
  const centre = { x: CONTENT.x + CONTENT.width / 2, y: CONTENT.y + CONTENT.height / 2 };
  let radius = 0;
  for (const path of [...LIME_PATHS, ...WHITE_PATHS]) {
    for (const polygon of parsePath(path)) {
      for (const point of polygon) {
        radius = Math.max(radius, Math.hypot(point.x - centre.x, point.y - centre.y));
      }
    }
  }
  return radius;
})();

/**
 * Adaptive-icon foreground box: the mark centred in a `ratio` fraction of the
 * 108 dp canvas (0.64 ≈ the 66–72 dp safe zone), never clipped by a round mask.
 */
function adaptiveForegroundBox(size, ratio = 0.64) {
  const scale = (size * ratio) / 2 / MARK_RADIUS;
  const width = CONTENT.width * scale;
  const height = CONTENT.height * scale;
  return { x: (size - width) / 2, y: (size - height) / 2, width, height, scale };
}

/* ------------------------------------------------------------- rasteriser */

/** Antialiased even-odd scanline fill of a polygon list (1 sample per row). */
function rasterize(polygons, width, height, samples = 8) {
  const coverage = new Float32Array(width * height);
  const row = new Float32Array(width + 2);

  for (let sy = 0; sy < height * samples; sy += 1) {
    const y = (sy + 0.5) / samples;
    let count = 0;

    for (const polygon of polygons) {
      for (let i = 0; i < polygon.length; i += 1) {
        const a = polygon[i];
        const b = polygon[(i + 1) % polygon.length];
        if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
          row[count++] = a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y);
        }
      }
    }

    if (count < 2) continue;
    const xs = Array.from(row.subarray(0, count)).sort((p, q) => p - q);
    const weight = 1 / samples;

    for (let i = 0; i + 1 < xs.length; i += 2) {
      const x0 = Math.max(0, xs[i]);
      const x1 = Math.min(width, xs[i + 1]);
      if (x1 <= x0) continue;
      const first = Math.floor(x0);
      const last = Math.min(width - 1, Math.ceil(x1) - 1);
      const base = Math.floor(y) * width;

      if (first === last) {
        coverage[base + first] += (x1 - x0) * weight;
        continue;
      }
      coverage[base + first] += (first + 1 - x0) * weight;
      for (let px = first + 1; px < last; px += 1) coverage[base + px] += weight;
      coverage[base + last] += (x1 - last) * weight;
    }
  }
  return coverage;
}

function blendPixel(buffer, index, color, alpha) {
  if (alpha <= 0) return;
  const dst = index * 4;
  const srcA = Math.min(1, alpha);
  const dstA = buffer[dst + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  for (let c = 0; c < 3; c += 1) {
    buffer[dst + c] = Math.round((color[c] * srcA + buffer[dst + c] * dstA * (1 - srcA)) / outA);
  }
  buffer[dst + 3] = Math.round(outA * 255);
}

function lerp(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/**
 * Paints the mark into an RGBA buffer. `box` is the tight content box the
 * artwork is aspect-fitted into; gradients stay inside each path's own box.
 */
function drawMark(buffer, width, height, box) {
  const scale = Math.min(box.width / CONTENT.width, box.height / CONTENT.height);
  const drawnWidth = CONTENT.width * scale;
  const drawnHeight = CONTENT.height * scale;
  const offsetX = box.x + (box.width - drawnWidth) / 2 - CONTENT.x * scale;
  const offsetY = box.y + (box.height - drawnHeight) / 2 - CONTENT.y * scale;

  const transform = (point) => ({
    x: point.x * scale + offsetX,
    y: point.y * scale + offsetY,
  });

  const paint = (pathData, gradientBox, from, to, diagonal) => {
    const coverage = rasterize(parsePath(pathData).map((p) => p.map(transform)), width, height);
    const start = transform({ x: gradientBox.x, y: gradientBox.y });
    const end = transform({
      x: gradientBox.x + (diagonal ? gradientBox.width : 0),
      y: gradientBox.y + gradientBox.height,
    });
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lenSq = dx * dx + dy * dy || 1;

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x;
        const alpha = coverage[index];
        if (alpha <= 0.0005) continue;
        const t = Math.max(0, Math.min(1, ((x + 0.5 - start.x) * dx + (y + 0.5 - start.y) * dy) / lenSq));
        blendPixel(buffer, index, lerp(from, to, t), alpha);
      }
    }
  };

  LIME_PATHS.forEach((d, index) => paint(d, LIME_BOXES[index], LIME_BRIGHT, LIME_DEEP, true));
  WHITE_PATHS.forEach((d, index) => paint(d, WHITE_BOXES[index], WHITE, WHITE_SHADE, false));
}

/* ------------------------------------------------------------ decorations */

function fillRoundedRect(buffer, width, height, inset, radius, color) {
  const samples = 4;
  const min = inset;
  const max = width - inset;
  const innerMax = max - radius;
  const innerMin = min + radius;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          if (px < min || px > max || py < min || py > max) continue;
          const cx = Math.min(Math.max(px, innerMin), innerMax);
          const cy = Math.min(Math.max(py, innerMin), innerMax);
          if ((px - cx) ** 2 + (py - cy) ** 2 <= radius * radius) hits += 1;
        }
      }
      if (hits) blendPixel(buffer, y * width + x, color, hits / (samples * samples));
    }
  }
}

function fillCircle(buffer, width, height, color) {
  const samples = 4;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) / 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let hits = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const dx = x + (sx + 0.5) / samples - cx;
          const dy = y + (sy + 0.5) / samples - cy;
          if (dx * dx + dy * dy <= radius * radius) hits += 1;
        }
      }
      if (hits) blendPixel(buffer, y * width + x, color, hits / (samples * samples));
    }
  }
}

/** Soft lime halo behind the splash mark, echoing the web loading screen. */
function glow(buffer, width, height, cx, cy, radius, color, strength) {
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const distance = Math.hypot(x - cx, y - cy) / radius;
      if (distance >= 1) continue;
      const falloff = (1 - distance) ** 2;
      blendPixel(buffer, y * width + x, color, falloff * strength);
    }
  }
}

function newCanvas(width, height, background) {
  const buffer = new Uint8Array(width * height * 4);
  if (background) {
    for (let i = 0; i < width * height; i += 1) {
      buffer[i * 4] = background[0];
      buffer[i * 4 + 1] = background[1];
      buffer[i * 4 + 2] = background[2];
      buffer[i * 4 + 3] = 255;
    }
  }
  return buffer;
}

/* ------------------------------------------------------------------- png */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(
      raw,
      y * (width * 4 + 1) + 1,
    );
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function write(path, width, height, buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodePng(width, height, buffer));
  console.log(`  ${path} (${width}×${height})`);
}

/* ------------------------------------------------------------------ assets */

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

/** Legacy launcher icons: charcoal tile + mark, no outer neon frame. */
for (const [density, factor] of Object.entries(DENSITIES)) {
  const size = Math.round(48 * factor);

  const square = newCanvas(size, size, null);
  fillRoundedRect(square, size, size, 0, size * 0.22, CHARCOAL);
  drawMark(square, size, size, {
    x: size * 0.13,
    y: size * 0.3,
    width: size * 0.74,
    height: size * 0.4,
  });
  write(join(RES, `mipmap-${density}/ic_launcher.png`), size, size, square);

  const round = newCanvas(size, size, null);
  fillCircle(round, size, size, CHARCOAL);
  drawMark(round, size, size, {
    x: size * 0.15,
    y: size * 0.32,
    width: size * 0.7,
    height: size * 0.36,
  });
  write(join(RES, `mipmap-${density}/ic_launcher_round.png`), size, size, round);

  // Adaptive foreground layer: 108 dp canvas, mark centred inside the safe zone.
  const foreground = Math.round(108 * factor);
  const layer = newCanvas(foreground, foreground, null);
  drawMark(layer, foreground, foreground, adaptiveForegroundBox(foreground));
  write(join(RES, `mipmap-${density}/ic_launcher_foreground.png`), foreground, foreground, layer);
}

/**
 * Bitmaps must never live in an `anydpi` folder: aapt stores them with
 * `DENSITY_ANY` (0xFFFE), the loader feeds that to `BitmapFactory.inDensity`
 * and the mark is drawn at ~0.6% scale — a blank tile with a lime smudge.
 * The density buckets above are the only foreground sources.
 */
rmSync(join(RES, 'mipmap-anydpi-v26/ic_launcher_foreground.png'), { force: true });

/** Android 13+ themed icon: the same four paths, flat white, same scale as the PNG. */
{
  const box = adaptiveForegroundBox(108);
  const translateX = box.x - CONTENT.x * box.scale;
  const translateY = box.y - CONTENT.y * box.scale;
  const paths = [...LIME_PATHS, ...WHITE_PATHS]
    .map((d) => `        <path\n            android:fillColor="#FFFFFF"\n            android:pathData="${d}" />`)
    .join('\n');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by scripts/generate-android-brand-assets.mjs — do not edit by hand.
     Android 13+ themed-icon layer: flat white mark, tinted by the system. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group
        android:scaleX="${box.scale.toFixed(8)}"
        android:scaleY="${box.scale.toFixed(8)}"
        android:translateX="${translateX.toFixed(6)}"
        android:translateY="${translateY.toFixed(6)}">
${paths}
    </group>
</vector>
`;
  writeFileSync(join(RES, 'drawable/ic_launcher_monochrome.xml'), xml);
  console.log(`  drawable/ic_launcher_monochrome.xml (mark ${box.width.toFixed(1)}×${box.height.toFixed(1)} dp)`);
}

/** Native splash: charcoal canvas + centred mark, cropped safely by CENTER_CROP. */
const SPLASHES = [
  ['drawable/splash.png', 1080, 1920],
  ['drawable-port-mdpi/splash.png', 320, 480],
  ['drawable-port-hdpi/splash.png', 480, 800],
  ['drawable-port-xhdpi/splash.png', 720, 1280],
  ['drawable-port-xxhdpi/splash.png', 960, 1600],
  ['drawable-port-xxxhdpi/splash.png', 1280, 1920],
  ['drawable-land-mdpi/splash.png', 480, 320],
  ['drawable-land-hdpi/splash.png', 800, 480],
  ['drawable-land-xhdpi/splash.png', 1280, 720],
  ['drawable-land-xxhdpi/splash.png', 1600, 960],
  ['drawable-land-xxxhdpi/splash.png', 1920, 1280],
];

for (const [file, width, height] of SPLASHES) {
  const buffer = newCanvas(width, height, CHARCOAL);
  const markWidth = Math.min(width, height) * 0.36;
  const markHeight = (markWidth * CONTENT.height) / CONTENT.width;
  glow(
    buffer,
    width,
    height,
    width / 2,
    height / 2,
    markWidth * 0.95,
    LIME_BRIGHT,
    0.09,
  );
  drawMark(buffer, width, height, {
    x: (width - markWidth) / 2,
    y: (height - markHeight) / 2,
    width: markWidth,
    height: markHeight,
  });
  write(join(RES, file), width, height, buffer);
}

console.log('Android brand assets generated.');
