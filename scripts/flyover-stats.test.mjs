#!/usr/bin/env node
/**
 * Regression test for `src/lib/flyoverStats.ts`, the progressive statistics
 * behind the video export HUD.
 *
 * The HUD must follow the route reveal: distance 0 → total, elevation 0 →
 * total gain, duration 00:00:00 → total, plus a smoothed instantaneous speed
 * that rises and falls instead of a static average.
 *
 * Usage: node scripts/flyover-stats.test.mjs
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
const METERS_PER_DEG_LAT = (6_371_008.8 * Math.PI) / 180;
const T0 = Date.parse('2026-12-11T05:00:00Z');

/** A `[lng, lat, ele, time]` coordinate `north` metres from the base. */
function coordinate({ north = 0, ele = 0, time }) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, ele, time];
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-flyover-stats-test-'));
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
  const { buildFlyoverTrackStats, flyoverStatsAtProgress } = await import(
    pathToFileURL(path.join(tempDir, 'flyoverStats.mjs')).href
  );

  // 11 points, 100 m apart, 60 s apart, climbing 10 m each → 1 km / 100 m / 600 s.
  const steady = Array.from({ length: 11 }, (_, index) =>
    coordinate({ north: index * 100, ele: index * 10, time: T0 + index * 60_000 }),
  );

  await check('progress 0 / 0.5 / 1.0 follow the route reveal', () => {
    const stats = buildFlyoverTrackStats(steady);
    assert.equal(stats.hasTimestamps, true);
    assert.ok(Math.abs(stats.totalDistanceMeters - 1000) < 1, 'total distance');
    assert.ok(Math.abs(stats.totalElevationGainMeters - 100) < 0.01, 'total gain');
    assert.ok(Math.abs(stats.totalDurationSeconds - 600) < 0.01, 'total duration');

    const start = flyoverStatsAtProgress(stats, 0);
    assert.equal(start.distanceMeters, 0);
    assert.equal(start.elevationGainMeters, 0);
    assert.equal(start.elapsedSeconds, 0);

    const half = flyoverStatsAtProgress(stats, 0.5);
    assert.ok(Math.abs(half.distanceMeters - 500) < 1, `half distance ${half.distanceMeters}`);
    assert.ok(Math.abs(half.elevationGainMeters - 50) < 0.01, 'half gain');
    assert.ok(Math.abs(half.elapsedSeconds - 300) < 0.01, 'half duration');

    const end = flyoverStatsAtProgress(stats, 1);
    assert.ok(Math.abs(end.distanceMeters - 1000) < 1, 'end distance');
    assert.ok(Math.abs(end.elevationGainMeters - 100) < 0.01, 'end gain');
    assert.ok(Math.abs(end.elapsedSeconds - 600) < 0.01, 'end duration');
  });

  await check('instantaneous speed is smoothed and follows the pace', () => {
    // First half 6 m/s (21.6 km/h), second half 2 m/s (7.2 km/h).
    const varying = Array.from({ length: 11 }, (_, index) => {
      const seconds = index <= 5 ? index * 10 : 50 + (index - 5) * 30;
      const north = index <= 5 ? index * 60 : 300 + (index - 5) * 60;
      return coordinate({ north, ele: 0, time: T0 + seconds * 1000 });
    });
    const stats = buildFlyoverTrackStats(varying);

    const early = flyoverStatsAtProgress(stats, 0.15);
    const late = flyoverStatsAtProgress(stats, 0.85);
    assert.ok(early.speedKmh > late.speedKmh, 'fast start must be faster than the slow finish');
    assert.ok(early.speedKmh < 30 && late.speedKmh < 30, 'speed must stay plausible');

    // A single wild segment is averaged with its neighbours instead of flashing.
    const spiky = [
      coordinate({ north: 0, ele: 0, time: T0 }),
      coordinate({ north: 10, ele: 0, time: T0 + 10_000 }),
      coordinate({ north: 20, ele: 0, time: T0 + 20_000 }),
      coordinate({ north: 300, ele: 0, time: T0 + 30_000 }),
      coordinate({ north: 310, ele: 0, time: T0 + 40_000 }),
      coordinate({ north: 320, ele: 0, time: T0 + 50_000 }),
    ];
    const spikyStats = buildFlyoverTrackStats(spiky);
    const atSpike = flyoverStatsAtProgress(spikyStats, 3 / 5);
    // The raw jump is 100.8 km/h; the five-segment window keeps it far lower.
    assert.ok(atSpike.speedKmh < 70, `smoothed speed ${atSpike.speedKmh}`);
    assert.ok(atSpike.speedKmh > 5, 'the spike still raises the local speed');
  });

  await check('tracks without timestamps fall back to a proportional duration', () => {
    const noTimes = Array.from({ length: 5 }, (_, index) =>
      coordinate({ north: index * 100, ele: index * 5 }),
    );
    const stats = buildFlyoverTrackStats(noTimes, { fallbackDurationSeconds: 400 });
    assert.equal(stats.hasTimestamps, false);
    assert.equal(stats.totalDurationSeconds, 400);

    const half = flyoverStatsAtProgress(stats, 0.5);
    assert.ok(Math.abs(half.elapsedSeconds - 200) < 0.01, 'half duration');
    assert.ok(Math.abs(half.distanceMeters - 200) < 1, 'half distance');

    // No timestamps and no duration: the provided average speed is used.
    const averaged = buildFlyoverTrackStats(noTimes, {
      fallbackAverageSpeedKmh: 20,
    });
    const atHalf = flyoverStatsAtProgress(averaged, 0.5);
    assert.ok(Math.abs(atHalf.speedKmh - 20) < 0.01, `average speed ${atHalf.speedKmh}`);
  });

  await check('elevation gain ignores DEM noise below the deadband', () => {
    const noisy = Array.from({ length: 10 }, (_, index) =>
      coordinate({
        north: index * 20,
        ele: 100 + (index % 2 === 0 ? 0 : 1.5),
        time: T0 + index * 5000,
      }),
    );
    const stats = buildFlyoverTrackStats(noisy);
    assert.equal(stats.totalElevationGainMeters, 0);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Flyover stats tests FAILED' : 'Flyover stats tests passed');
