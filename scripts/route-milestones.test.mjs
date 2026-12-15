#!/usr/bin/env node
/**
 * Regression test for `src/lib/routeMilestones.ts`, the adaptive kilometre
 * pins shared by the live 3D flyover and the MP4 export.
 *
 * Usage: node scripts/route-milestones.test.mjs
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
const METERS_PER_DEG_LNG =
  METERS_PER_DEG_LAT * Math.cos((BASE_LAT * Math.PI) / 180);

/** A `[lng, lat, ele]` coordinate `east`/`north` metres from the base. */
function coordinate({ east = 0, north = 0 } = {}) {
  return [BASE_LNG + east / METERS_PER_DEG_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, 0];
}

/** Straight meridian track of `meters`, sampled every `step` metres. */
function straightRoute(meters, step) {
  const points = [];
  for (let north = 0; north <= meters; north += step) points.push(coordinate({ north }));
  const last = points[points.length - 1];
  const end = coordinate({ north: meters });
  if (last[1] < end[1] - 1e-12) points.push(end);
  return points;
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-route-milestones-test-'));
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
await transpile('routeMilestones');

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
    MILESTONE_POPUP_TOTAL_MS,
    buildMilestoneRoute,
    buildRouteMilestones,
    milestoneIntervalMeters,
    milestonePointAt,
    milestonePopupAtProgress,
    milestonePopupFrame,
    milestonePointInSafeArea,
  } = await import(pathToFileURL(path.join(tempDir, 'routeMilestones.mjs')).href);

  const milestonesFor = (coordinates) =>
    buildRouteMilestones(buildMilestoneRoute(coordinates));

  await check('adaptive interval follows the total distance', () => {
    assert.equal(milestoneIntervalMeters(800), 0);
    assert.equal(milestoneIntervalMeters(3200), 1000);
    assert.equal(milestoneIntervalMeters(12_000), 2000);
    assert.equal(milestoneIntervalMeters(35_000), 5000);
    assert.equal(milestoneIntervalMeters(65_000), 10_000);
  });

  await check('0.8 km route has no milestones', () => {
    assert.deepEqual(milestonesFor(straightRoute(800, 100)), []);
  });

  await check('3.2 km route shows 1, 2 and 3 KM', () => {
    const milestones = milestonesFor(straightRoute(3200, 100));
    assert.deepEqual(
      milestones.map((milestone) => milestone.label),
      ['1 KM', '2 KM', '3 KM'],
    );
    assert.deepEqual(
      milestones.map((milestone) => milestone.distanceMeters),
      [1000, 2000, 3000],
    );
  });

  await check('12 km route skips the pin that would sit on the finish', () => {
    const milestones = milestonesFor(straightRoute(12_000, 200));
    assert.deepEqual(
      milestones.map((milestone) => milestone.label),
      ['2 KM', '4 KM', '6 KM', '8 KM', '10 KM'],
    );
  });

  await check('35 km and 65 km routes use 5 km and 10 km spacing', () => {
    const mid = milestonesFor(straightRoute(35_000, 500));
    assert.deepEqual(
      mid.map((milestone) => milestone.label),
      ['5 KM', '10 KM', '15 KM', '20 KM', '25 KM', '30 KM'],
    );

    const long = milestonesFor(straightRoute(65_000, 1000));
    assert.deepEqual(
      long.map((milestone) => milestone.label),
      ['10 KM', '20 KM', '30 KM', '40 KM', '50 KM', '60 KM'],
    );
  });

  await check('a pin 50 m before the finish is dropped', () => {
    // 1.05 km: the 1 KM pin is only 50 m from the finish.
    assert.deepEqual(milestonesFor(straightRoute(1050, 50)), []);
  });

  await check('progress matches the distance along the route', () => {
    const milestones = milestonesFor(straightRoute(3200, 100));
    for (const milestone of milestones) {
      assert.ok(
        Math.abs(milestone.progress - milestone.distanceMeters / 3200) < 1e-9,
        `${milestone.label} progress ${milestone.progress}`,
      );
    }
  });

  await check('coordinates are interpolated inside a segment, not snapped to a vertex', () => {
    // 600 m east, then 800 m north: the 1 KM pin is 400 m into the second leg.
    const bend = [
      coordinate({ east: 0, north: 0 }),
      coordinate({ east: 600, north: 0 }),
      coordinate({ east: 600, north: 800 }),
    ];
    const route = buildMilestoneRoute(bend);
    assert.ok(route, 'route must build');
    assert.ok(Math.abs(route.totalMeters - 1400) < 0.5, `total ${route.totalMeters}`);

    const milestones = buildRouteMilestones(route);
    assert.equal(milestones.length, 1);
    const [pin] = milestones;
    assert.equal(pin.label, '1 KM');
    assert.ok(Math.abs(pin.distanceMeters - 1000) < 1e-9);
    assert.ok(Math.abs(pin.progress - 1000 / 1400) < 1e-6, `progress ${pin.progress}`);

    const expected = coordinate({ east: 600, north: 400 });
    const metresOff = Math.hypot(
      (pin.lng - expected[0]) * METERS_PER_DEG_LNG,
      (pin.lat - expected[1]) * METERS_PER_DEG_LAT,
    );
    assert.ok(metresOff < 0.5, `pin is ${metresOff} m from the interpolated point`);

    // A vertex-snapped pin would sit 200 m away at the corner (600, 0).
    const corner = coordinate({ east: 600, north: 0 });
    const cornerOff = Math.hypot(
      (pin.lng - corner[0]) * METERS_PER_DEG_LNG,
      (pin.lat - corner[1]) * METERS_PER_DEG_LAT,
    );
    assert.ok(cornerOff > 150, `pin must not snap to the corner (${cornerOff} m)`);
  });

  await check('milestonePointAt clamps to the route ends', () => {
    const route = buildMilestoneRoute(straightRoute(2000, 500));
    const start = milestonePointAt(route, -100);
    const end = milestonePointAt(route, 5000);
    assert.ok(Math.abs(start.lat - BASE_LAT) < 1e-9);
    assert.ok(Math.abs(end.lat - coordinate({ north: 2000 })[1]) < 1e-9);
  });

  await check('pop-up springs in, holds, then fades out', () => {
    const atStart = milestonePopupFrame(0);
    assert.equal(atStart.visible, true);
    assert.ok(Math.abs(atStart.scale - 0.5) < 1e-9, `scale ${atStart.scale}`);
    assert.equal(atStart.opacity, 0);

    const overshoot = milestonePopupFrame(120);
    assert.equal(overshoot.visible, true);
    assert.ok(overshoot.scale > 1.0, `overshoot ${overshoot.scale}`);
    assert.ok(overshoot.opacity > 0.4 && overshoot.opacity <= 1, `opacity ${overshoot.opacity}`);

    const settled = milestonePopupFrame(250);
    assert.ok(Math.abs(settled.scale - 1) < 1e-6, `settled ${settled.scale}`);
    assert.equal(settled.opacity, 1);

    const holding = milestonePopupFrame(1000);
    assert.equal(holding.scale, 1);
    assert.equal(holding.opacity, 1);
    assert.equal(holding.offsetY, 0);

    const fading = milestonePopupFrame(1650);
    assert.equal(fading.visible, true);
    assert.ok(fading.opacity < 0.5 && fading.opacity > 0, `fade ${fading.opacity}`);
    assert.ok(fading.offsetY > 0, 'the pill drifts upwards while fading');

    assert.equal(milestonePopupFrame(MILESTONE_POPUP_TOTAL_MS).visible, false);
    assert.equal(milestonePopupFrame(MILESTONE_POPUP_TOTAL_MS + 500).visible, false);
  });

  await check('pop-up is selected from the head progress', () => {
    const milestones = milestonesFor(straightRoute(3200, 100));
    // Full sweep takes 10 s: 100 m of progress = 312.5 ms.
    const justAfterTwo = milestonePopupAtProgress(milestones, 2100 / 3200, 10_000);
    assert.ok(justAfterTwo, 'pin 2 KM must be visible just after crossing');
    assert.equal(justAfterTwo.milestone.kilometers, 2);
    assert.ok(Math.abs(justAfterTwo.index - 1) < 1e-9);

    // 700 m past the 2 KM pin = 2.19 s > 1.75 s → already gone.
    assert.equal(milestonePopupAtProgress(milestones, 2700 / 3200, 10_000), null);

    // Before the first pin nothing is shown.
    assert.equal(milestonePopupAtProgress(milestones, 0.1, 10_000), null);

    // Crossing the 3 KM pin replaces the previous one.
    const atThree = milestonePopupAtProgress(milestones, 3050 / 3200, 10_000);
    assert.ok(atThree);
    assert.equal(atThree.milestone.kilometers, 3);
  });

  await check('safe area rejects the header, the stats card and off-screen points', () => {
    const viewport = { width: 390, height: 844 };
    const safeArea = { top: 190, bottom: 320 };
    assert.equal(milestonePointInSafeArea({ x: 195, y: 500 }, viewport, safeArea), true);
    assert.equal(milestonePointInSafeArea({ x: 195, y: 120 }, viewport, safeArea), false);
    assert.equal(milestonePointInSafeArea({ x: 195, y: 700 }, viewport, safeArea), false);
    assert.equal(milestonePointInSafeArea({ x: -5, y: 500 }, viewport, safeArea), false);
    assert.equal(milestonePointInSafeArea({ x: 500, y: 500 }, viewport, safeArea), false);
    assert.equal(
      milestonePointInSafeArea({ x: 195, y: 500 }, { width: 0, height: 0 }, safeArea),
      false,
    );
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Route milestone tests FAILED' : 'Route milestone tests passed');
