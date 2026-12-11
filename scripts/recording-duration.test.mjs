#!/usr/bin/env node
/**
 * Regression test for `src/lib/recordingDuration.ts`.
 *
 * The bug this guards against: a ride recorded with the screen locked in a
 * pocket reported only the seconds the screen was awake (e.g. 34 s for 4.91 km,
 * i.e. 519.8 km/h) because the JS timer was frozen. The saved duration is now
 * derived from the Start/Finish timestamps minus manual pauses, and the moving
 * time is summed from the GPS point timestamps.
 *
 * Usage: node scripts/recording-duration.test.mjs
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
const METERS_PER_DEG_LAT = 111320;
const T0 = Date.parse('2026-12-11T05:00:00Z');

/** A track point `north` metres from the base, at `time` ms. */
function pointAt({ north = 0, time }) {
  return {
    lat: BASE_LAT + north / METERS_PER_DEG_LAT,
    lng: BASE_LNG,
    time,
  };
}

/** One fix every `stepSeconds`, each `stepMeters` further north. */
function track({ points, stepSeconds, stepMeters = 100, start = T0 }) {
  return Array.from({ length: points }, (_, index) =>
    pointAt({ north: index * stepMeters, time: start + index * stepSeconds * 1000 }),
  );
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-duration-test-'));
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
  const { computeElapsedSeconds, movingSecondsFromTrack, resolveRecordingDurations } =
    await import(pathToFileURL(path.join(tempDir, 'recordingDuration.mjs')).href);

  await check('elapsed duration uses the Start/Finish timestamps', () => {
    // Ten minutes in a pocket, no manual pause.
    assert.equal(
      computeElapsedSeconds({ startedAt: T0, stoppedAt: T0 + 10 * 60 * 1000, manualPausedMs: 0 }),
      600,
    );
    // A two-minute manual pause is the only thing that shortens it.
    assert.equal(
      computeElapsedSeconds({
        startedAt: T0,
        stoppedAt: T0 + 10 * 60 * 1000,
        manualPausedMs: 2 * 60 * 1000,
      }),
      480,
    );
    // Clock skew cannot produce a negative duration.
    assert.equal(
      computeElapsedSeconds({ startedAt: T0 + 5000, stoppedAt: T0, manualPausedMs: 0 }),
      0,
    );
  });

  await check('pocket recording yields ~10 minutes, not the awake-screen seconds', () => {
    const points = track({ points: 11, stepSeconds: 60, stepMeters: 490 });
    const durations = resolveRecordingDurations({
      startedAt: T0,
      stoppedAt: T0 + 10 * 60 * 1000,
      manualPausedMs: 0,
      points,
    });
    assert.equal(durations.elapsedSeconds, 600);
    assert.equal(durations.movingSeconds, 600);

    // 4.91 km in 10 min ≈ 29.5 km/h, never the 519.8 km/h from the bug.
    const average = 4910 / 1000 / (durations.elapsedSeconds / 3600);
    assert.ok(average > 25 && average < 35, `average speed was ${average}`);
  });

  await check('a stationary tail adds no moving time', () => {
    const moving = track({ points: 6, stepSeconds: 10, stepMeters: 50 });
    const last = moving[moving.length - 1];
    const parked = Array.from({ length: 30 }, (_, index) =>
      pointAt({ north: 250 + (index % 2) * 0.5, time: last.time + (index + 1) * 1000 }),
    );
    const points = [...moving, ...parked];
    const durations = resolveRecordingDurations({
      startedAt: T0,
      stoppedAt: last.time + 30 * 1000,
      manualPausedMs: 0,
      points,
    });
    assert.equal(durations.elapsedSeconds, 80);
    // Only the 5 moving segments (50 s) count; the 30 s parked tail does not.
    assert.equal(durations.movingSeconds, 50);
  });

  await check('missing timestamps fall back to the elapsed duration', () => {
    const points = [
      pointAt({ north: 0, time: Number.NaN }),
      pointAt({ north: 100, time: T0 + 10_000 }),
    ];
    assert.equal(movingSecondsFromTrack(points, 123), 123);
    assert.equal(movingSecondsFromTrack([], 45), 45);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Recording duration tests FAILED' : 'Recording duration tests passed');
