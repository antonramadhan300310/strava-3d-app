#!/usr/bin/env node
/**
 * Regression test for the generated Android launcher assets
 * (`scripts/generate-android-brand-assets.mjs` → `android/app/src/main/res`).
 *
 * The adaptive icon used to ship a bitmap inside `mipmap-anydpi-v26`, which aapt
 * stores with `DENSITY_ANY` (0xFFFE): the loader hands that to
 * `BitmapFactory.inDensity`, so the foreground was drawn at ~0.6 % scale and the
 * launcher only showed the charcoal tile. These checks keep the "A" visible:
 *
 * - the adaptive-icon XMLs point at `@mipmap/ic_launcher_foreground` and the
 *   solid `@color/ic_launcher_background`,
 * - no bitmap ever lands in an `anydpi` folder and no stale
 *   a `drawable-…/ic_launcher_foreground.xml` vector shadows the PNGs,
 * - every density bucket carries a transparent 108 dp foreground whose mark is
 *   centred, painted (lime + white, not a glow) and fully inside the mask,
 * - the legacy `ic_launcher` / `ic_launcher_round` tiles keep a high-contrast
 *   mark on charcoal,
 * - the Android 13 monochrome vector matches the PNG scale,
 * - the generator's path data still mirrors `src/lib/allmovaBrand.ts`.
 *
 * PNGs are decoded here (zlib + unfilter) so the test stays dependency-free.
 *
 * Usage: node scripts/android-icons.test.mjs
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const RES = path.join(root, 'android/app/src/main/res');
const GENERATOR = path.join(here, 'generate-android-brand-assets.mjs');

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const ADAPTIVE_DP = 108;
/** Adaptive-icon masks never show more than 72 dp of the 108 dp layer. */
const MASK_RADIUS_DP = 36;

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

/* ------------------------------------------------------------------- png */

function decodePng(file) {
  const buffer = readFileSync(file);
  assert.deepEqual(
    [...buffer.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    `${file} is not a PNG`,
  );

  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  let interlace = 0;
  const idat = [];
  for (let pos = 8; pos < buffer.length; ) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + length;
  }

  assert.equal(bitDepth, 8, `${file}: expected 8-bit channels`);
  assert.equal(colorType, 6, `${file}: expected RGBA (colour type 6)`);
  assert.equal(interlace, 0, `${file}: interlaced PNGs are not supported`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  const channels = 4;

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;

    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? out[i - channels] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= channels ? prev[i - channels] : 0;
      let value = line[i];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[i] = value & 0xff;
    }
  }

  const at = (x, y) => {
    const index = (y * width + x) * 4;
    return {
      r: pixels[index],
      g: pixels[index + 1],
      b: pixels[index + 2],
      a: pixels[index + 3],
    };
  };
  return { file, width, height, at };
}

/** Every pixel with alpha > 8 counts as painted; returns bbox + radius stats. */
function paintStats(png, { skipCharcoal = false } = {}) {
  const { width, height, at } = png;
  const centreX = width / 2;
  const centreY = height / 2;
  let painted = 0;
  let lime = 0;
  let white = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let radius = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const { r, g, b, a } = at(x, y);
      if (a <= 8) continue;
      if (skipCharcoal && r < 0x20 && g < 0x20 && b < 0x20) continue;
      painted += 1;
      if (g > 140 && r > 60 && b < 120) lime += 1;
      if (r > 200 && g > 200 && b > 200) white += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      radius = Math.max(radius, Math.hypot(x + 0.5 - centreX, y + 0.5 - centreY));
    }
  }

  return {
    painted,
    lime,
    white,
    radius,
    box: { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    centreX: maxX < 0 ? NaN : (minX + maxX + 1) / 2,
    centreY: maxY < 0 ? NaN : (minY + maxY + 1) / 2,
  };
}

/* ----------------------------------------------------------------- checks */

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-android-icons-'));
try {
  const source = await readFile(path.join(root, 'src/lib/allmovaBrand.ts'), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  await writeFile(path.join(tempDir, 'allmovaBrand.mjs'), outputText);
  const brand = await import(pathToFileURL(path.join(tempDir, 'allmovaBrand.mjs')).href);

  await check('adaptive icon layers resolve to the density foreground and a solid colour', () => {
    for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
      const xml = readFileSync(path.join(RES, 'mipmap-anydpi-v26', name), 'utf8');
      assert.match(xml, /<background android:drawable="@color\/ic_launcher_background"\s*\/>/);
      assert.match(xml, /<foreground android:drawable="@mipmap\/ic_launcher_foreground"\s*\/>/);
      assert.match(xml, /<monochrome android:drawable="@drawable\/ic_launcher_monochrome"\s*\/>/);
      assert.doesNotMatch(xml, /@drawable\/ic_launcher_background/);
    }
    const colors = readFileSync(path.join(RES, 'values/ic_launcher_background.xml'), 'utf8');
    assert.match(colors, /<color name="ic_launcher_background">#0D1112<\/color>/);
    assert.equal(
      existsSync(path.join(RES, 'drawable/ic_launcher_background.xml')),
      false,
      'the contour background drawable must not shadow the colour resource',
    );
  });

  await check('no bitmap sits in an anydpi folder', () => {
    for (const dir of readdirSync(RES).filter((name) => name.startsWith('mipmap-anydpi'))) {
      const bitmaps = readdirSync(path.join(RES, dir)).filter((name) => /\.(png|jpe?g|webp)$/i.test(name));
      assert.deepEqual(bitmaps, [], `${dir} must only hold XML (DENSITY_ANY makes bitmaps invisible)`);
    }
  });

  await check('no stale drawable foreground shadows the PNG layers', () => {
    for (const dir of readdirSync(RES).filter((name) => name.startsWith('drawable'))) {
      assert.equal(
        existsSync(path.join(RES, dir, 'ic_launcher_foreground.xml')),
        false,
        `${dir}/ic_launcher_foreground.xml is dead weight next to @mipmap/ic_launcher_foreground`,
      );
    }
  });

  await check('every density ships a centred, fully painted adaptive foreground', () => {
    for (const [density, factor] of Object.entries(DENSITIES)) {
      const file = path.join(RES, `mipmap-${density}/ic_launcher_foreground.png`);
      const png = decodePng(file);
      const size = Math.round(ADAPTIVE_DP * factor);
      assert.equal(png.width, size, `${density}: foreground must be ${size}px (108 dp)`);
      assert.equal(png.height, size);

      assert.equal(png.at(0, 0).a, 0, `${density}: the layer must stay transparent outside the mark`);

      const stats = paintStats(png);
      const paintedRatio = stats.painted / (size * size);
      assert.ok(paintedRatio > 0.03, `${density}: the mark is missing (only ${stats.painted} painted px)`);
      assert.ok(stats.lime > stats.painted * 0.3, `${density}: the lime half of the mark is missing`);
      assert.ok(stats.white > stats.painted * 0.05, `${density}: the white base of the mark is missing`);

      const centreTolerance = size * 0.02;
      assert.ok(
        Math.abs(stats.centreX - size / 2) <= centreTolerance,
        `${density}: mark is not horizontally centred (${stats.centreX.toFixed(1)} vs ${size / 2})`,
      );
      assert.ok(
        Math.abs(stats.centreY - size / 2) <= centreTolerance,
        `${density}: mark is not vertically centred (${stats.centreY.toFixed(1)} vs ${size / 2})`,
      );

      const radiusDp = (stats.radius / size) * ADAPTIVE_DP;
      assert.ok(radiusDp <= MASK_RADIUS_DP, `${density}: mark is clipped by the mask (${radiusDp.toFixed(1)} dp)`);
      assert.ok(radiusDp >= ADAPTIVE_DP * 0.3, `${density}: mark is too small (${radiusDp.toFixed(1)} dp)`);
    }
  });

  await check('legacy ic_launcher tiles show a high-contrast mark on charcoal', () => {
    for (const [density, factor] of Object.entries(DENSITIES)) {
      const size = Math.round(48 * factor);
      for (const name of ['ic_launcher.png', 'ic_launcher_round.png']) {
        const png = decodePng(path.join(RES, `mipmap-${density}/${name}`));
        assert.equal(png.width, size, `${density}/${name}: unexpected size`);

        const top = png.at(Math.floor(size / 2), Math.floor(size * 0.06));
        assert.deepEqual(
          [top.r, top.g, top.b, top.a],
          [0x0d, 0x11, 0x12, 255],
          `${density}/${name}: the tile must be solid #0D1112`,
        );

        const stats = paintStats(png, { skipCharcoal: true });
        assert.ok(stats.lime > stats.painted * 0.3, `${density}/${name}: lime mark missing`);
        assert.ok(stats.white > stats.painted * 0.05, `${density}/${name}: white base missing`);
        assert.ok(
          stats.box.width >= size * 0.5,
          `${density}/${name}: mark too small (${stats.box.width}px of ${size}px)`,
        );
        assert.ok(
          Math.abs(stats.centreX - size / 2) <= size * 0.04,
          `${density}/${name}: mark is not centred (${stats.centreX.toFixed(1)} vs ${size / 2})`,
        );
      }
    }
  });

  await check('the monochrome themed icon matches the PNG foreground scale', () => {
    const xml = readFileSync(path.join(RES, 'drawable/ic_launcher_monochrome.xml'), 'utf8');
    const scale = Number(/android:scaleX="([\d.]+)"/.exec(xml)?.[1]);
    assert.ok(Number.isFinite(scale) && scale > 0, 'monochrome vector has no group scale');

    const translateX = Number(/android:translateX="(-?[\d.]+)"/.exec(xml)?.[1]);
    const translateY = Number(/android:translateY="(-?[\d.]+)"/.exec(xml)?.[1]);
    const paths = [...xml.matchAll(/android:pathData="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(paths.length, 4, 'the monochrome layer must draw the four brand paths');
    for (const brandPath of [...brand.ALLMOVA_MARK_LIME_PATHS, ...brand.ALLMOVA_MARK_WHITE_PATHS]) {
      assert.ok(paths.includes(brandPath), `monochrome vector is missing path ${brandPath}`);
    }
    assert.doesNotMatch(xml, /<gradient|aapt:/, 'themed icons must stay flat');

    const content = brand.ALLMOVA_MARK_CONTENT;
    const drawn = {
      left: translateX + content.x * scale,
      top: translateY + content.y * scale,
      width: content.width * scale,
      height: content.height * scale,
    };
    const centre = ADAPTIVE_DP / 2;
    assert.ok(Math.abs(drawn.left + drawn.width / 2 - centre) < 0.1, 'monochrome mark is off-centre');
    assert.ok(Math.abs(drawn.top + drawn.height / 2 - centre) < 0.1, 'monochrome mark is off-centre');

    // The generator fits the mark's painted radius into `ratio` × 54 dp, so the
    // vector's box half-diagonal must match the PNG's painted radius.
    const boxRadius = Math.hypot(drawn.width, drawn.height) / 2;
    const png = decodePng(path.join(RES, 'mipmap-xxxhdpi/ic_launcher_foreground.png'));
    const pngRadiusDp = (paintStats(png).radius / png.width) * ADAPTIVE_DP;
    assert.ok(
      Math.abs(pngRadiusDp - boxRadius) < 1,
      `monochrome (${boxRadius.toFixed(2)} dp) and PNG (${pngRadiusDp.toFixed(2)} dp) disagree`,
    );
  });

  await check('the generator still mirrors the brand geometry', () => {
    const generator = readFileSync(GENERATOR, 'utf8');
    for (const brandPath of [...brand.ALLMOVA_MARK_LIME_PATHS, ...brand.ALLMOVA_MARK_WHITE_PATHS]) {
      assert.ok(generator.includes(brandPath), `generate-android-brand-assets.mjs is missing ${brandPath}`);
    }
    assert.ok(
      generator.includes(`width: ${brand.ALLMOVA_MARK_CONTENT.width}`) &&
        generator.includes(`height: ${brand.ALLMOVA_MARK_CONTENT.height}`),
      'the generator content box drifted from ALLMOVA_MARK_CONTENT',
    );
    assert.match(generator, /rmSync\(\s*join\(RES, 'mipmap-anydpi-v26\/ic_launcher_foreground\.png'\)/);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
if (process.exitCode) {
  console.error(`\n${results.filter((line) => line.startsWith('FAIL')).length} failing check(s).`);
}
