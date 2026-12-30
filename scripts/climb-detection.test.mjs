#!/usr/bin/env node
/**
 * Regression test for `src/lib/climbDetection.ts` (Tahap 2 ClimbPro):
 *
 * 1. Significant climbs are found on a synthetic profile while short
 *    undulations are ignored.
 * 2. A flat/descending dip shorter than 150 m is merged into one climb, a
 *    longer one splits it.
 * 3. The category table classifies Tanjakan → Cat 4 → Cat 3 → Cat 2 → Cat 1 →
 *    HC consistently.
 * 4. `getLiveClimbState` walks none → upcoming → active → none with exact
 *    remaining distance/elevation maths.
 *
 * The real `src/lib` modules run (`routeAnalysis` needs `@turf/turf` because it
 * imports `valhalla`), so the transpiled copy pins the dependency.
 *
 * Usage: node scripts/climb-detection.test.mjs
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

/** A `[lng, lat, ele]` coordinate `north` metres from the base point. */
function coordinate({ north = 0, ele = 500 } = {}) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, ele];
}

/**
 * Builds a route from `[lengthMeters, gradePercent]` steps sampled every
 * `step` metres, so the elevation profile is exactly the requested shape.
 */
function profileRoute(segments, step = 20) {
  const points = [coordinate({ north: 0, ele: 500 })];
  let north = 0;
  let ele = 500;

  for (const [lengthM, grade] of segments) {
    const steps = Math.max(1, Math.round(lengthM / step));
    const dNorth = lengthM / steps;
    const dEle = (dNorth * grade) / 100;
    for (let i = 0; i < steps; i += 1) {
      north += dNorth;
      ele += dEle;
      points.push(coordinate({ north, ele }));
    }
  }

  return points;
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-climb-detection-'));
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
await transpile('climbDetection');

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
  const {
    CLIMB_MAX_GAP_METERS,
    CLIMB_MIN_LENGTH_METERS,
    CLIMB_UPCOMING_METERS,
    CLIMB_CATEGORY_META,
    climbCategoryFor,
    detectClimbs,
    climbGradeColor,
    formatClimbAvgGrade,
    formatClimbGain,
    formatClimbGradient,
    formatClimbKmRange,
    formatClimbLength,
    formatClimbRemainingDistance,
    getLiveClimbState,
  } = await import(pathToFileURL(path.join(tempDir, 'climbDetection.mjs')).href);

  const near = (actual, expected, tolerance, label) =>
    assert.ok(
      Math.abs(actual - expected) <= tolerance,
      `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
    );

  await check('detects one sustained climb and ignores the flat approaches', () => {
    const climbs = detectClimbs(profileRoute([[600, 0], [1500, 6], [600, 0]]));
    assert.equal(climbs.length, 1);

    const [climb] = climbs;
    assert.equal(climb.id, 'climb-1');
    assert.equal(climb.index, 1);
    near(climb.lengthM, 1500, 90, 'lengthM');
    near(climb.startDistanceM, 600, 90, 'startDistanceM');
    near(climb.avgGradePercent, 6, 0.35, 'avgGradePercent');
    near(climb.elevationGainM, climb.lengthM * 0.06, 12, 'elevationGainM');
    near(climb.maxGradePercent, 6, 0.35, 'maxGradePercent');
    near(climb.endDistanceM - climb.startDistanceM, climb.lengthM, 0.001, 'end - start');
    // gain = avgGrade × length, so the pop-up numbers stay coherent.
    near(climb.elevationGainM, (climb.avgGradePercent / 100) * climb.lengthM, 0.5, 'gain vs grade');
  });

  await check('ignores undulations shorter than the minimum climb length', () => {
    const climbs = detectClimbs(
      profileRoute([[400, 0], [120, 5], [300, 0], [120, -5], [300, 0], [140, 6], [400, 0]]),
    );
    assert.equal(climbs.length, 0);
  });

  await check('ignores a long but too-gentle rise', () => {
    const climbs = detectClimbs(profileRoute([[400, 0], [4000, 2.5], [400, 0]]));
    assert.equal(climbs.length, 0);
  });

  await check('merges a short flat dip (< 150 m) into one climb', () => {
    const climbs = detectClimbs(profileRoute([[300, 0], [700, 7], [100, 0], [700, 7], [300, 0]]));
    assert.equal(climbs.length, 1);
    near(climbs[0].lengthM, 1500, 120, 'merged lengthM');
    near(climbs[0].elevationGainM, 98, 10, 'merged gain');
    assert.ok(CLIMB_MAX_GAP_METERS === 150);
  });

  await check('splits two climbs separated by a longer flat stretch', () => {
    const climbs = detectClimbs(profileRoute([[300, 0], [700, 7], [300, 0], [700, 7], [300, 0]]));
    assert.equal(climbs.length, 2);
    assert.deepEqual(
      climbs.map((climb) => climb.index),
      [1, 2],
    );
    assert.deepEqual(
      climbs.map((climb) => climb.id),
      ['climb-1', 'climb-2'],
    );
    assert.ok(climbs[1].startDistanceM > climbs[0].endDistanceM);
  });

  await check('classifies Tanjakan → Cat 4 → Cat 3 → Cat 2 → Cat 1 → HC', () => {
    const categoryOf = (segments) => {
      const climbs = detectClimbs(profileRoute(segments));
      assert.equal(climbs.length, 1, `expected exactly one climb for ${JSON.stringify(segments)}`);
      return climbs[0];
    };

    const minor = categoryOf([[300, 0], [700, 4], [300, 0]]);
    assert.equal(minor.category, 'Tanjakan');
    assert.equal(minor.tier, CLIMB_CATEGORY_META.Tanjakan.tier);
    assert.equal(minor.color, CLIMB_CATEGORY_META.Tanjakan.color);

    const cat4 = categoryOf([[400, 0], [1500, 7], [400, 0]]);
    assert.equal(cat4.category, 'Cat 4');

    const cat3 = categoryOf([[400, 0], [3000, 7], [400, 0]]);
    assert.equal(cat3.category, 'Cat 3');

    const cat2 = categoryOf([[400, 0], [7000, 7], [400, 0]]);
    assert.equal(cat2.category, 'Cat 2');

    const cat1 = categoryOf([[400, 0], [11000, 7], [400, 0]]);
    assert.equal(cat1.category, 'Cat 1');

    const hc = categoryOf([[400, 0], [15000, 7.5], [400, 0]]);
    assert.equal(hc.category, 'HC');
    assert.equal(hc.tier, CLIMB_CATEGORY_META.HC.tier);

    // Tiers decrease monotonically along the difficulty ramp.
    const tiers = [minor, cat4, cat3, cat2, cat1, hc].map((climb) => climb.tier);
    assert.deepEqual(tiers, [0, 1, 2, 3, 4, 5]);
    assert.equal(climbCategoryFor(0), 'Tanjakan');
    assert.equal(climbCategoryFor(999), 'HC');
  });

  await check('getLiveClimbState walks none → upcoming → active → none', () => {
    const [climb] = detectClimbs(profileRoute([[600, 0], [1200, 8], [600, 0]]));
    const climbs = [climb];
    const start = climb.startDistanceM;
    const end = climb.endDistanceM;

    assert.equal(getLiveClimbState(climbs, 0).status, 'none');
    assert.equal(getLiveClimbState(climbs, start - CLIMB_UPCOMING_METERS - 1).status, 'none');
    assert.equal(getLiveClimbState([], start).status, 'none');
    assert.equal(getLiveClimbState(climbs, Number.NaN).status, 'none');

    const boundary = getLiveClimbState(climbs, start - CLIMB_UPCOMING_METERS);
    assert.equal(boundary.status, 'upcoming');
    assert.equal(boundary.climb.id, climb.id);
    near(boundary.distanceToStartM, CLIMB_UPCOMING_METERS, 0.001, 'boundary distanceToStartM');

    const upcoming = getLiveClimbState(climbs, start - 320);
    assert.equal(upcoming.status, 'upcoming');
    near(upcoming.distanceToStartM, 320, 0.001, 'distanceToStartM');

    const atFoot = getLiveClimbState(climbs, start);
    assert.equal(atFoot.status, 'active');
    near(atFoot.progressRatio, 0, 0.0001, 'progressRatio at foot');
    near(atFoot.remainingDistanceM, climb.lengthM, 0.001, 'remainingDistanceM at foot');
    near(atFoot.remainingElevationM, climb.elevationGainM, 0.001, 'remainingElevationM at foot');

    const halfway = getLiveClimbState(climbs, start + climb.lengthM / 2);
    assert.equal(halfway.status, 'active');
    near(halfway.progressRatio, 0.5, 0.0001, 'progressRatio halfway');
    near(halfway.remainingDistanceM, climb.lengthM / 2, 0.001, 'remainingDistanceM halfway');
    near(halfway.remainingElevationM, climb.elevationGainM / 2, 0.001, 'remainingElevationM halfway');

    const nearTop = getLiveClimbState(climbs, end - 50);
    assert.equal(nearTop.status, 'active');
    near(nearTop.progressRatio, 1 - 50 / climb.lengthM, 0.001, 'progressRatio near top');

    // The banner hides as soon as the summit is reached.
    assert.equal(getLiveClimbState(climbs, end).status, 'none');
    assert.equal(getLiveClimbState(climbs, end + 400).status, 'none');
  });

  await check('active climb wins over an upcoming second climb', () => {
    const climbs = detectClimbs(
      profileRoute([[300, 0], [800, 8], [300, 0], [800, 8], [300, 0]]),
    );
    assert.equal(climbs.length, 2);

    const inside = getLiveClimbState(climbs, climbs[0].endDistanceM - 20);
    assert.equal(inside.status, 'active');
    assert.equal(inside.climb.index, 1);

    const beforeSecond = getLiveClimbState(climbs, climbs[1].startDistanceM - 200);
    assert.equal(beforeSecond.status, 'upcoming');
    assert.equal(beforeSecond.climb.index, 2);
  });

  await check('formats the list and banner labels with Indonesian decimals', () => {
    assert.equal(
      formatClimbKmRange({ startDistanceM: 4200, endDistanceM: 6100 }),
      'KM 4,2 – 6,1',
    );
    assert.equal(formatClimbLength({ lengthM: 1900 }), '1,9 km');
    assert.equal(formatClimbLength({ lengthM: CLIMB_MIN_LENGTH_METERS }), '350 m');
    assert.equal(formatClimbGain({ elevationGainM: 135.4 }), '+135 m');
    assert.equal(
      formatClimbGradient({ avgGradePercent: 7.14, maxGradePercent: 12.4 }),
      '7,1% • Maks 12%',
    );
    assert.equal(formatClimbAvgGrade({ avgGradePercent: 7.14 }), '7,1%');
    assert.equal(formatClimbRemainingDistance(320), '320 m');
    assert.equal(formatClimbRemainingDistance(1900), '1,9 km');
    assert.equal(climbGradeColor(12), '#FB7185');
    assert.equal(climbGradeColor(7), '#FBBF24');
    assert.equal(climbGradeColor(4), '#A3E635');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Climb detection tests FAILED' : 'Climb detection tests passed');
