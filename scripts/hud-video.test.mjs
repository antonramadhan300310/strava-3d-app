#!/usr/bin/env node
/**
 * Regression test for `src/lib/hudTimeline.ts`, the time mapping and trim
 * window shared by the HUD sticker preview and `hudVideoExporter.ts`.
 *
 * Usage: node scripts/hud-video.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const BASE_LAT = -6.9175;
const BASE_LNG = 107.6191;
const EARTH_RADIUS_METERS = 6_371_008.8;
const METERS_PER_DEG_LAT = (EARTH_RADIUS_METERS * Math.PI) / 180;
const METERS_PER_DEG_LNG = METERS_PER_DEG_LAT * Math.cos((BASE_LAT * Math.PI) / 180);

/** `[lng, lat, ele, timeMs]` coordinate `north` metres from the base. */
function timedCoordinate(north, timeMs) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, 100, timeMs];
}

/** Untimed `[lng, lat, ele]` coordinate. */
function coordinate(north) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, 100];
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-hud-video-test-'));
const transpile = async (name) => {
  const source = await readFile(path.join(root, 'src/lib', `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  await writeFile(
    path.join(tempDir, `${name}.mjs`),
    outputText.replace(/from '\.\/([a-zA-Z]+)'/g, "from './$1.mjs'"),
  );
};

await transpile('recordingDuration');
await transpile('flyoverStats');
await transpile('hudTimeline');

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

try {
  const { buildFlyoverTrackStats } = await import(
    pathToFileURL(path.join(tempDir, 'flyoverStats.mjs')).href
  );
  const {
    HUD_MAX_TRIM_SECONDS,
    HUD_MIN_TRIM_SECONDS,
    clampHudTrimWindow,
    elapsedToProgress,
    formatHudClock,
    formatHudTrimRange,
    hudProgressAtTrimOffset,
  } = await import(pathToFileURL(path.join(tempDir, 'hudTimeline.mjs')).href);

  // 11 points, 100 m apart, one every 10 s → a 100 s activity.
  const timedTrack = Array.from({ length: 11 }, (_, index) =>
    timedCoordinate(index * 100, 1_700_000_000_000 + index * 10_000),
  );
  const timedStats = buildFlyoverTrackStats(timedTrack);

  // Same shape without timestamps, so the fallback duration drives the mapping.
  const untimedTrack = Array.from({ length: 11 }, (_, index) => coordinate(index * 100));
  const untimedStats = buildFlyoverTrackStats(untimedTrack, { fallbackDurationSeconds: 100 });

  await check('constants: 30 s cap, 3 s floor', () => {
    assert.equal(HUD_MAX_TRIM_SECONDS, 30);
    assert.equal(HUD_MIN_TRIM_SECONDS, 3);
  });

  await check('timed track: elapsed → progress is linear', () => {
    assert.equal(timedStats.hasTimestamps, true);
    assert.equal(elapsedToProgress(timedStats, 0), 0);
    assert.ok(Math.abs(elapsedToProgress(timedStats, 25) - 0.25) < 1e-9);
    assert.ok(Math.abs(elapsedToProgress(timedStats, 50) - 0.5) < 1e-9);
    assert.ok(Math.abs(elapsedToProgress(timedStats, 75) - 0.75) < 1e-9);
    assert.equal(elapsedToProgress(timedStats, 100), 1);
  });

  await check('timed track: clamps outside the activity', () => {
    assert.equal(elapsedToProgress(timedStats, -12), 0);
    assert.equal(elapsedToProgress(timedStats, 10_000), 1);
    assert.equal(elapsedToProgress(timedStats, Number.NaN), 0);
  });

  await check('timed track: interpolates between vertices', () => {
    const progress = elapsedToProgress(timedStats, 35);
    assert.ok(progress > 0.34 && progress < 0.36, `unexpected progress ${progress}`);
  });

  await check('untimed track: falls back to fallbackDurationSeconds', () => {
    assert.equal(untimedStats.hasTimestamps, false);
    assert.equal(elapsedToProgress(untimedStats, 0, 100), 0);
    assert.ok(Math.abs(elapsedToProgress(untimedStats, 30, 100) - 0.3) < 1e-9);
    assert.ok(Math.abs(elapsedToProgress(untimedStats, 60, 100) - 0.6) < 1e-9);
    assert.equal(elapsedToProgress(untimedStats, 500, 100), 1);
  });

  await check('untimed track: uses the stats total when no fallback is passed', () => {
    assert.ok(Math.abs(elapsedToProgress(untimedStats, 50) - 0.5) < 1e-9);
  });

  await check('empty stats never produce NaN', () => {
    const empty = buildFlyoverTrackStats([]);
    assert.equal(elapsedToProgress(empty, 30, 100), 0);
  });

  await check('clampHudTrimWindow: keeps a valid window untouched', () => {
    const window = clampHudTrimWindow(0, 10, 100);
    assert.deepEqual(window, { startSec: 0, endSec: 10, durationSeconds: 10 });
  });

  await check('clampHudTrimWindow: hard 30 s maximum', () => {
    const window = clampHudTrimWindow(0, 90, 300);
    assert.equal(window.durationSeconds, HUD_MAX_TRIM_SECONDS);
    assert.equal(window.startSec, 0);
    assert.equal(window.endSec, 30);
  });

  await check('clampHudTrimWindow: 30 s cap keeps the requested start', () => {
    const window = clampHudTrimWindow(120, 240, 300);
    assert.equal(window.startSec, 120);
    assert.equal(window.endSec, 150);
    assert.equal(window.durationSeconds, 30);
  });

  await check('clampHudTrimWindow: minimum 3 s', () => {
    const window = clampHudTrimWindow(10, 11, 100);
    assert.equal(window.startSec, 10);
    assert.equal(window.endSec, 13);
    assert.equal(window.durationSeconds, HUD_MIN_TRIM_SECONDS);
  });

  await check('clampHudTrimWindow: short activity keeps its full length', () => {
    const window = clampHudTrimWindow(0, 999, 20);
    assert.equal(window.startSec, 0);
    assert.equal(window.endSec, 20);
    assert.equal(window.durationSeconds, 20);
  });

  await check('clampHudTrimWindow: activity shorter than the 3 s floor', () => {
    const window = clampHudTrimWindow(0, 10, 2);
    assert.equal(window.startSec, 0);
    assert.equal(window.endSec, 2);
    assert.equal(window.durationSeconds, 2);
  });

  await check('clampHudTrimWindow: start beyond the activity is pulled back', () => {
    const window = clampHudTrimWindow(500, 600, 100);
    assert.equal(window.endSec, 100);
    assert.equal(window.startSec, 97);
    assert.equal(window.durationSeconds, 3);
  });

  await check('clampHudTrimWindow: negative and inverted input', () => {
    const negative = clampHudTrimWindow(-20, 10, 100);
    assert.equal(negative.startSec, 0);
    assert.equal(negative.endSec, 10);

    const inverted = clampHudTrimWindow(40, 10, 100);
    assert.equal(inverted.startSec, 10);
    assert.equal(inverted.endSec, 40);
  });

  await check('clampHudTrimWindow: custom max duration', () => {
    const window = clampHudTrimWindow(0, 20, 100, 10);
    assert.equal(window.endSec, 10);
    assert.equal(window.durationSeconds, 10);
  });

  await check('clampHudTrimWindow: zero-length activity', () => {
    assert.deepEqual(clampHudTrimWindow(0, 10, 0), {
      startSec: 0,
      endSec: 0,
      durationSeconds: 0,
    });
  });

  await check('hudProgressAtTrimOffset: offset inside the trim window', () => {
    const window = clampHudTrimWindow(20, 40, 100);
    assert.equal(hudProgressAtTrimOffset(timedStats, window, 0), elapsedToProgress(timedStats, 20));
    const middle = hudProgressAtTrimOffset(timedStats, window, 10);
    assert.ok(Math.abs(middle - 0.3) < 1e-9, `unexpected progress ${middle}`);
    const end = hudProgressAtTrimOffset(timedStats, window, 20);
    assert.ok(Math.abs(end - 0.4) < 1e-9);
  });

  await check('hudProgressAtTrimOffset: clamps an offset past the window', () => {
    const window = clampHudTrimWindow(20, 40, 100);
    assert.ok(Math.abs(hudProgressAtTrimOffset(timedStats, window, 500) - 0.4) < 1e-9);
    assert.ok(Math.abs(hudProgressAtTrimOffset(timedStats, window, -50) - 0.2) < 1e-9);
  });

  await check('formatHudClock: MM:SS and H:MM:SS', () => {
    assert.equal(formatHudClock(0), '00:00');
    assert.equal(formatHudClock(70), '01:10');
    assert.equal(formatHudClock(3700), '1:01:40');
    assert.equal(formatHudClock(-5), '00:00');
  });

  await check('formatHudTrimRange: 01:10 – 01:40 (30 dtk)', () => {
    const window = clampHudTrimWindow(70, 100, 600);
    assert.equal(formatHudTrimRange(window), '01:10 – 01:40 (30 dtk)');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
