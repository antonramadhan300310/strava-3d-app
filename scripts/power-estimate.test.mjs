#!/usr/bin/env node
/**
 * Regression test for the cycling power estimate in
 * `src/lib/activityAnalytics.ts`:
 *
 * - a normal ride produces a plausible human power,
 * - a teleporting fix (a GPS spike) is ignored instead of exploding the
 *   estimate, and
 * - every estimate stays inside the 0–1500 W clamp.
 *
 * Only the real source modules are exercised; nothing is mocked.
 *
 * Usage: node scripts/power-estimate.test.mjs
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
const T0 = Date.parse('2026-11-29T05:00:00Z');
const MAX_PLAUSIBLE_WATTS = 1500;

function coordinateAt(north, time, ele = 100) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, ele, time];
}

function cyclingActivity(coordinates) {
  return {
    id: 'power-test',
    title: 'Power test',
    activityType: 'cycling',
    isPlannedRoute: false,
    distanceMeters: 0,
    elevationGain: 0,
    durationSeconds: 0,
    coordinates,
    createdAt: '2026-11-29T05:00:00Z',
  };
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-power-test-'));
const turfUrl = import.meta.resolve('@turf/turf');
const transpile = async (name) => {
  const source = await readFile(path.join(root, 'src/lib', `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  await writeFile(
    path.join(tempDir, `${name}.mjs`),
    outputText
      .replace(/from '\.\/([a-zA-Z]+)'/g, "from './$1.mjs'")
      .replace(/from '@turf\/turf'/g, `from '${turfUrl}'`),
  );
};

await transpile('polyline');
await transpile('valhallaTurns');
await transpile('valhalla');
await transpile('routeAnalysis');
await transpile('activityAnalytics');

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
  const { computeGAP } = await import(
    pathToFileURL(path.join(tempDir, 'activityAnalytics.mjs')).href
  );

  await check('a normal ride estimates a plausible human power', () => {
    const coordinates = [];
    for (let i = 0; i <= 120; i += 1) {
      // 10 m/s = 36 km/h on the flat.
      coordinates.push(coordinateAt(i * 10, T0 + i * 1000));
    }

    const estimate = computeGAP(cyclingActivity(coordinates)).estimatedPowerWatts;
    assert.ok(estimate !== null, 'a timestamped cycling track must yield a power estimate');
    assert.ok(estimate >= 0 && estimate <= MAX_PLAUSIBLE_WATTS, `power ${estimate} W out of range`);
    assert.ok(estimate > 50 && estimate < 800, `flat ride power ${estimate} W is not plausible`);
  });

  await check('a teleporting fix cannot explode the power estimate', () => {
    const coordinates = [];
    for (let i = 0; i <= 20; i += 1) {
      coordinates.push(coordinateAt(i * 10, T0 + i * 1000));
    }
    // 500 m in one second with a 100 m climb: a 500 m/s GPS spike.
    coordinates.push(coordinateAt(700, T0 + 21000, 200));
    for (let i = 1; i <= 20; i += 1) {
      coordinates.push(coordinateAt(700 + i * 10, T0 + 21000 + i * 1000, 200));
    }

    const estimate = computeGAP(cyclingActivity(coordinates)).estimatedPowerWatts;
    assert.ok(estimate !== null);
    assert.ok(
      estimate <= MAX_PLAUSIBLE_WATTS,
      `teleporting fix pushed power to ${estimate} W`,
    );
    assert.ok(
      estimate < 1000,
      `the implausible segment must be skipped, not clamped to ${estimate} W`,
    );
  });

  await check('a signal gap does not inflate the estimate', () => {
    const coordinates = [];
    for (let i = 0; i <= 20; i += 1) {
      coordinates.push(coordinateAt(i * 10, T0 + i * 1000));
    }
    // Two minutes without a fix, then the track resumes 1.2 km later.
    const resume = T0 + 20 * 1000 + 120 * 1000;
    for (let i = 0; i <= 20; i += 1) {
      coordinates.push(coordinateAt(1200 + i * 10, resume + i * 1000));
    }

    const estimate = computeGAP(cyclingActivity(coordinates)).estimatedPowerWatts;
    assert.ok(estimate !== null);
    assert.ok(
      estimate >= 0 && estimate <= MAX_PLAUSIBLE_WATTS,
      `gap estimate ${estimate} W out of range`,
    );
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Power estimate tests FAILED' : 'Power estimate tests passed');
