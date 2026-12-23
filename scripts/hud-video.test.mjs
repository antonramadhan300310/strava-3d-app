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

/** `[lng, lat, ele]` coordinate `north` metres from the base at `elevation`. */
function elevationCoordinate(north, elevation) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, elevation];
}

/** Minimal `MilestoneRoute` shape (coordinates + cumulative + total). */
function routeOf(coordinates) {
  const cumulative = [0];
  for (let index = 1; index < coordinates.length; index += 1) {
    const previous = coordinates[index - 1];
    const current = coordinates[index];
    const dx = (current[0] - previous[0]) * METERS_PER_DEG_LNG;
    const dy = (current[1] - previous[1]) * METERS_PER_DEG_LAT;
    cumulative.push(cumulative[index - 1] + Math.hypot(dx, dy));
  }
  return { coordinates, cumulative, totalMeters: cumulative[cumulative.length - 1] };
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
await transpile('hudMetrics');
await transpile('hudVideoSource');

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
    clampVideoTrimWindow,
    computeAutoSyncOffsetSeconds,
    elapsedToProgress,
    formatHudClock,
    formatHudTrimRange,
    hudProgressAtTrimOffset,
    resolveHudElapsedSeconds,
  } = await import(pathToFileURL(path.join(tempDir, 'hudTimeline.mjs')).href);
  const {
    buildAacAudioSpecificConfig,
    selectAudioSamplesForWindow,
    selectVideoSamplesForWindow,
  } = await import(pathToFileURL(path.join(tempDir, 'hudVideoSource.mjs')).href);
  const {
    buildElevationProfile,
    elevationAtDistance,
    elevationRatio,
    formatSlopePercent,
    slopePercentAt,
  } = await import(pathToFileURL(path.join(tempDir, 'hudMetrics.mjs')).href);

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

  // ---- Fase 2: Tempel ke Video -------------------------------------------

  const activityStart = 1_700_000_000_000;

  await check('computeAutoSyncOffsetSeconds: camera time inside the activity', () => {
    // Camera started 90 s after the activity → footage covers activity 01:30.
    assert.equal(computeAutoSyncOffsetSeconds(activityStart + 90_000, activityStart, 600), 90);
    // Sub-second camera clocks keep their decimals.
    const offset = computeAutoSyncOffsetSeconds(activityStart + 12_500, activityStart, 600);
    assert.ok(Math.abs(offset - 12.5) < 1e-9);
  });

  await check('computeAutoSyncOffsetSeconds: outside the activity → 0', () => {
    // Filmed before the activity started.
    assert.equal(computeAutoSyncOffsetSeconds(activityStart - 5_000, activityStart, 600), 0);
    // Filmed after the activity ended.
    assert.equal(computeAutoSyncOffsetSeconds(activityStart + 900_000, activityStart, 600), 0);
    // Exactly at the end is outside too.
    assert.equal(computeAutoSyncOffsetSeconds(activityStart + 600_000, activityStart, 600), 0);
    // Exactly at the start is a valid 0.
    assert.equal(computeAutoSyncOffsetSeconds(activityStart, activityStart, 600), 0);
  });

  await check('computeAutoSyncOffsetSeconds: invalid metadata → 0', () => {
    assert.equal(computeAutoSyncOffsetSeconds(Number.NaN, activityStart, 600), 0);
    assert.equal(computeAutoSyncOffsetSeconds(activityStart + 90_000, Number.NaN, 600), 0);
    assert.equal(computeAutoSyncOffsetSeconds(activityStart + 90_000, activityStart, 0), 0);
    assert.equal(computeAutoSyncOffsetSeconds(0, 0, 600), 0);
    assert.equal(
      computeAutoSyncOffsetSeconds(Infinity, activityStart, 600),
      0,
    );
  });

  await check('resolveHudElapsedSeconds: trim shifts the telemetry', () => {
    // Footage trimmed to start at 00:15, GPS aligned to activity 01:30:
    // the first kept frame shows activity 01:30, ten seconds later 01:40.
    assert.equal(resolveHudElapsedSeconds(15, 15, 90, 600), 90);
    assert.equal(resolveHudElapsedSeconds(25, 15, 90, 600), 100);
    // Panning the GPS slider shifts every frame by the same amount.
    assert.equal(resolveHudElapsedSeconds(15, 15, 120, 600), 120);
  });

  await check('resolveHudElapsedSeconds: clamps to the activity', () => {
    assert.equal(resolveHudElapsedSeconds(5, 15, 90, 600), 80);
    assert.equal(resolveHudElapsedSeconds(10_000, 15, 90, 600), 600);
    assert.equal(resolveHudElapsedSeconds(0, 0, 0, 600), 0);
    // Without a duration the result never goes negative and never NaNs.
    assert.equal(resolveHudElapsedSeconds(5, 15, 0, 0), 0);
    assert.equal(resolveHudElapsedSeconds(Number.NaN, 15, 90, 600), 75);
  });

  await check('resolveHudElapsedSeconds: feeds the route progress', () => {
    const elapsed = resolveHudElapsedSeconds(20, 10, 40, 100);
    assert.equal(elapsed, 50);
    assert.ok(Math.abs(elapsedToProgress(timedStats, elapsed) - 0.5) < 1e-9);
  });

  await check('clampVideoTrimWindow: keeps a valid window untouched', () => {
    assert.deepEqual(clampVideoTrimWindow(2, 20, 60), {
      startSec: 2,
      endSec: 20,
      durationSeconds: 18,
    });
  });

  await check('clampVideoTrimWindow: hard 30 s maximum', () => {
    const window = clampVideoTrimWindow(0, 90, 300);
    assert.equal(window.durationSeconds, HUD_MAX_TRIM_SECONDS);
    assert.equal(window.endSec, 30);
  });

  await check('clampVideoTrimWindow: minimum 3 s floor', () => {
    const window = clampVideoTrimWindow(10, 11, 60);
    assert.equal(window.startSec, 10);
    assert.equal(window.endSec, 13);
    assert.equal(window.durationSeconds, HUD_MIN_TRIM_SECONDS);
  });

  await check('clampVideoTrimWindow: short footage keeps its full length', () => {
    const window = clampVideoTrimWindow(0, 999, 2);
    assert.deepEqual(window, { startSec: 0, endSec: 2, durationSeconds: 2 });
  });

  await check('clampVideoTrimWindow: end past the footage is pulled back', () => {
    const window = clampVideoTrimWindow(58, 90, 60);
    assert.equal(window.endSec, 60);
    assert.equal(window.startSec, 57);
    assert.equal(window.durationSeconds, HUD_MIN_TRIM_SECONDS);
  });

  await check('clampVideoTrimWindow: inverted and invalid input', () => {
    assert.deepEqual(clampVideoTrimWindow(20, 10, 60), {
      startSec: 10,
      endSec: 20,
      durationSeconds: 10,
    });
    assert.deepEqual(clampVideoTrimWindow(0, 10, 0), {
      startSec: 0,
      endSec: 0,
      durationSeconds: 0,
    });
    assert.deepEqual(clampVideoTrimWindow(Number.NaN, Number.NaN, 60), {
      startSec: 0,
      endSec: HUD_MAX_TRIM_SECONDS,
      durationSeconds: HUD_MAX_TRIM_SECONDS,
    });
  });

  await check('selectVideoSamplesForWindow: starts at a keyframe and covers the range', () => {
    // 1 s keyframes, 30 fps, matching the smallest generated MP4.
    const samples = Array.from({ length: 90 }, (_, index) => ({
      number: index,
      offset: index * 100,
      size: 100,
      cts: index,
      dts: index,
      duration: 1,
      isSync: index % 30 === 0,
      timescale: 30,
    }));
    const selected = selectVideoSamplesForWindow(samples, 1.2, 2.2);
    assert.equal(selected[0].number, 30);
    assert.equal(selected[0].isSync, true);
    assert.ok(selected.at(-1).number >= 66);
    // Every sample kept is decodable in order.
    for (let index = 1; index < selected.length; index += 1) {
      assert.ok(selected[index].number === selected[index - 1].number + 1);
    }
    assert.deepEqual(selectVideoSamplesForWindow(samples, 5, 6), []);
  });

  await check('selectAudioSamplesForWindow: rebases timestamps to zero', () => {
    const samples = Array.from({ length: 200 }, (_, index) => ({
      number: index,
      offset: index * 100,
      size: 100,
      cts: index * 1024,
      dts: index * 1024,
      duration: 1024,
      isSync: true,
      timescale: 44100,
    }));
    const selected = selectAudioSamplesForWindow(samples, 1.2, 2.2);
    assert.ok(selected.length > 0);
    // The first kept frame starts at or after the trim, rebased to 0 µs.
    const expectedFirst = Math.round((selected[0].info.cts / 44100) * 1e6 - 1.2e6);
    assert.equal(selected[0].timestampUs, expectedFirst);
    assert.ok(selected[0].timestampUs >= 0 && selected[0].timestampUs < 50_000);
    for (let index = 1; index < selected.length; index += 1) {
      assert.ok(selected[index].timestampUs > selected[index - 1].timestampUs);
    }
    assert.equal(selected.at(-1).durationUs, Math.round((1024 / 44100) * 1e6));
  });

  await check('buildAacAudioSpecificConfig: LC audio config for common rates', () => {
    assert.deepEqual(Array.from(buildAacAudioSpecificConfig(44100, 2)), [0x12, 0x10]);
    assert.deepEqual(Array.from(buildAacAudioSpecificConfig(48000, 1)), [0x11, 0x88]);
    assert.equal(buildAacAudioSpecificConfig(12345, 2), undefined);
    assert.equal(buildAacAudioSpecificConfig(44100, 0), undefined);
  });

  // 21 points, 100 m apart, +5 m per point → a steady +5% climb.
  const climbRoute = routeOf(
    Array.from({ length: 21 }, (_, index) => elevationCoordinate(index * 100, 100 + index * 5)),
  );
  const climbProfile = buildElevationProfile(climbRoute);

  await check('elevation profile: min, max and total distance', () => {
    assert.ok(climbProfile);
    assert.equal(climbProfile.min, 100);
    assert.equal(climbProfile.max, 200);
    assert.ok(Math.abs(climbProfile.totalMeters - 2000) < 0.5);
  });

  await check('elevation profile: null without two altitudes', () => {
    assert.equal(buildElevationProfile(null), null);
    assert.equal(
      buildElevationProfile(
        routeOf([
          [BASE_LNG, BASE_LAT],
          elevationCoordinate(100, 100),
        ]),
      ),
      null,
    );
  });

  await check('elevationAtDistance: interpolates between vertices', () => {
    const middle = elevationAtDistance(climbProfile, 250);
    assert.ok(middle !== null && Math.abs(middle - 112.5) < 1e-6, `unexpected ${middle}`);
    assert.equal(elevationAtDistance(climbProfile, -50), 100);
    assert.equal(elevationAtDistance(climbProfile, 99_999), 200);
    assert.equal(elevationAtDistance(null, 10), null);
  });

  await check('elevationRatio: min → 0, max → 1, middle → 0.5', () => {
    assert.equal(elevationRatio(climbProfile, 0), 0);
    assert.ok(elevationRatio(climbProfile, 2000) > 0.999);
    assert.ok(Math.abs(elevationRatio(climbProfile, 1000) - 0.5) < 1e-6);
    assert.equal(elevationRatio(null, 500), 0);
  });

  await check('slopePercentAt: +5% climb, -4% descent, flat 0%', () => {
    assert.ok(Math.abs(slopePercentAt(climbProfile, 1000) - 5) < 0.2);
    assert.ok(Math.abs(slopePercentAt(climbProfile, 0) - 5) < 0.2);

    const descent = buildElevationProfile(
      routeOf(
        Array.from({ length: 21 }, (_, index) =>
          elevationCoordinate(index * 100, 200 - index * 4),
        ),
      ),
    );
    assert.ok(Math.abs(slopePercentAt(descent, 1000) + 4) < 0.2);

    const flat = buildElevationProfile(
      routeOf(Array.from({ length: 21 }, (_, index) => elevationCoordinate(index * 100, 100))),
    );
    assert.equal(slopePercentAt(flat, 1000), 0);
    assert.equal(slopePercentAt(null, 500), 0);
  });

  await check('slopePercentAt: short and end-of-route input never NaN', () => {
    const shortRoute = buildElevationProfile(
      routeOf([elevationCoordinate(0, 100), elevationCoordinate(100, 104)]),
    );
    const grade = slopePercentAt(shortRoute, 0);
    assert.ok(Number.isFinite(grade) && Math.abs(grade - 4) < 0.2);
    assert.ok(Number.isFinite(slopePercentAt(climbProfile, 2000)));
    assert.ok(Number.isFinite(slopePercentAt(climbProfile, Number.NaN)));
  });

  await check('formatSlopePercent: signed, rounded, no NaN', () => {
    assert.equal(formatSlopePercent(4.4), '+4%');
    assert.equal(formatSlopePercent(-3.6), '-4%');
    assert.equal(formatSlopePercent(0.4), '0%');
    assert.equal(formatSlopePercent(-0.4), '0%');
    assert.equal(formatSlopePercent(Number.NaN), '0%');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
