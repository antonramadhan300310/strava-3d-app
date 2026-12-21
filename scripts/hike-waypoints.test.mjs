#!/usr/bin/env node
/**
 * Regression test for `src/lib/hikeWaypoints.ts`, the "Tandai Pos" model
 * shared by Live Record, the Save screen, the activity detail and the 3D
 * flyover.
 *
 * Usage: node scripts/hike-waypoints.test.mjs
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

/** A `[lng, lat, ele]` coordinate `north` metres from the base. */
function coordinate(north) {
  return [BASE_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, 0];
}

/** Straight meridian track of `meters`, sampled every `step` metres. */
function straightRoute(meters, step = 100) {
  const points = [];
  for (let north = 0; north <= meters; north += step) points.push(coordinate(north));
  return points;
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-hike-waypoints-test-'));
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
await transpile('hikeWaypoints');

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
    MAX_WAYPOINT_LABELS,
    WAYPOINT_OVERLAY_MS,
    addHikeWaypoint,
    buildWaypointPins,
    createHikeWaypoint,
    formatWaypointDistance,
    formatWaypointElapsed,
    formatWaypointElevation,
    nextWaypointName,
    parseHikeWaypoints,
    removeHikeWaypoint,
    renameHikeWaypoint,
    serializeHikeWaypoints,
    shouldShowWaypointLabels,
    waypointOverlayAtProgress,
    waypointOverlayFrame,
    waypointProgressOnRoute,
  } = await import(pathToFileURL(path.join(tempDir, 'hikeWaypoints.mjs')).href);

  const draft = (north, extra = {}) => ({
    lat: BASE_LAT + north / METERS_PER_DEG_LAT,
    lng: BASE_LNG,
    elevation: 1200 + north,
    distanceFromStart: north,
    elapsedSeconds: Math.round(north / 1.2),
    ...extra,
  });

  const waypointAt = (north, extra = {}) =>
    createHikeWaypoint({ ...draft(north), name: `Pos ${north}`, category: 'pos', ...extra });

  const routeOf = (coordinates) => {
    const cumulative = [0];
    for (let index = 1; index < coordinates.length; index += 1) {
      const previous = coordinates[index - 1];
      const current = coordinates[index];
      const metres = Math.hypot(
        (current[0] - previous[0]) * METERS_PER_DEG_LNG,
        (current[1] - previous[1]) * METERS_PER_DEG_LAT,
      );
      cumulative.push(cumulative[index - 1] + metres);
    }
    return { coordinates, cumulative, totalMeters: cumulative[cumulative.length - 1] };
  };

  await check('pos numbering follows the previous pos count only', () => {
    assert.equal(nextWaypointName('pos', []), 'Pos 1');

    const first = waypointAt(100, { name: nextWaypointName('pos', []) });
    assert.equal(first.name, 'Pos 1');
    assert.equal(nextWaypointName('pos', [first]), 'Pos 2');

    const water = createHikeWaypoint({
      ...draft(200),
      name: nextWaypointName('water', [first]),
      category: 'water',
    });
    assert.equal(water.name, 'Sumber Air 1');
    // A water pin must not consume a "Pos" number.
    assert.equal(nextWaypointName('pos', [first, water]), 'Pos 2');
    assert.equal(nextWaypointName('water', [first, water]), 'Sumber Air 2');
    assert.equal(nextWaypointName('summit', []), 'Puncak 1');
    assert.equal(nextWaypointName('basecamp', []), 'Basecamp 1');
    assert.equal(nextWaypointName('camp', []), 'Camp 1');
  });

  await check('createHikeWaypoint normalises the stored values', () => {
    const waypoint = createHikeWaypoint({
      ...draft(-5),
      name: '   ',
      category: 'nonsense',
      elevation: Number.NaN,
      distanceFromStart: -12,
      elapsedSeconds: -3,
    });
    assert.equal(waypoint.name, 'Pos', 'empty name falls back to the category prefix');
    assert.equal(waypoint.category, 'pos', 'unknown category falls back to pos');
    assert.equal(waypoint.elevation, null);
    assert.equal(waypoint.distanceFromStart, 0);
    assert.equal(waypoint.elapsedSeconds, 0);
    assert.ok(waypoint.id.length > 0);
    assert.ok(!Number.isNaN(Date.parse(waypoint.createdAt)));
  });

  await check('legacy rows without waypoints read as an empty list', () => {
    assert.deepEqual(parseHikeWaypoints(undefined), []);
    assert.deepEqual(parseHikeWaypoints(null), []);
    assert.deepEqual(parseHikeWaypoints(''), []);
    assert.deepEqual(parseHikeWaypoints('not json'), []);
    assert.deepEqual(parseHikeWaypoints({}), []);
    assert.deepEqual(parseHikeWaypoints([]), []);
  });

  await check('parse accepts a JSON string and drops invalid or duplicate rows', () => {
    const good = waypointAt(100);
    const payload = JSON.stringify([
      good,
      { ...good, id: 'dup', lat: 200, lng: 300 }, // out of range latitude
      { ...good, id: 'dup', lat: -7, lng: 108 },
      { ...good, id: 'dup', lat: -7.1, lng: 108.1 }, // duplicate id
      { id: 'broken' },
      'nope',
    ]);
    const parsed = parseHikeWaypoints(payload);
    assert.deepEqual(
      parsed.map((waypoint) => waypoint.id),
      [good.id, 'dup'],
      'only the first valid row keeps a duplicated id',
    );
    assert.equal(parsed[1].lat, -7);
  });

  await check('stored values survive a serialise → parse round-trip', () => {
    const waypoints = [waypointAt(500, { category: 'camp', name: 'Camp 1' }), waypointAt(100)];
    const stored = serializeHikeWaypoints(waypoints);
    const parsed = parseHikeWaypoints(JSON.stringify(stored));
    assert.deepEqual(
      parsed.map((waypoint) => waypoint.name),
      ['Pos 100', 'Camp 1'],
      'pins are ordered by distance from the start',
    );
    assert.deepEqual(parsed[1], stored[1]);
  });

  await check('rename ignores an empty name, delete removes one pin', () => {
    const waypoints = [waypointAt(100), waypointAt(200)];
    const renamed = renameHikeWaypoint(waypoints, waypoints[0].id, '  Pos 1 Salikur ');
    assert.equal(renamed[0].name, 'Pos 1 Salikur');
    assert.equal(renameHikeWaypoint(waypoints, waypoints[0].id, '   ')[0].name, 'Pos 100');

    const removed = removeHikeWaypoint(waypoints, waypoints[1].id);
    assert.deepEqual(
      removed.map((waypoint) => waypoint.name),
      ['Pos 100'],
    );
    assert.equal(removeHikeWaypoint(waypoints, 'missing').length, 2);

    const added = addHikeWaypoint([], waypoints[1]);
    assert.equal(addHikeWaypoint(added, waypoints[0])[0].name, 'Pos 100');
  });

  await check('progress uses distanceFromStart, then the nearest vertex', () => {
    const route = routeOf(straightRoute(2000, 100));
    assert.ok(Math.abs(route.totalMeters - 2000) < 1);

    const stored = waypointAt(1000);
    assert.ok(Math.abs(waypointProgressOnRoute(stored, route) - 0.5) < 0.01);

    const withoutDistance = { ...stored, distanceFromStart: 0 };
    assert.ok(
      Math.abs(waypointProgressOnRoute(withoutDistance, route) - 0.5) < 0.02,
      'a pin without a stored distance is projected onto the nearest vertex',
    );

    assert.equal(waypointProgressOnRoute(stored, null), 0);
    assert.equal(
      waypointProgressOnRoute({ ...stored, distanceFromStart: 99_999 }, route),
      1,
      'a distance past the finish is clamped',
    );
  });

  await check('pins are ordered by progress', () => {
    const route = routeOf(straightRoute(3000, 100));
    const pins = buildWaypointPins([waypointAt(2000), waypointAt(500)], route);
    assert.deepEqual(
      pins.map((pin) => pin.waypoint.distanceFromStart),
      [500, 2000],
    );
    assert.deepEqual(buildWaypointPins([], route), []);
    assert.deepEqual(buildWaypointPins([waypointAt(500)], null), []);
  });

  await check('overlay fires once per pass and fades out on its own', () => {
    const route = routeOf(straightRoute(4000, 100));
    const pins = buildWaypointPins([waypointAt(1000), waypointAt(3000)], route);
    const sweepMs = 10_000; // 1 km of progress = 2.5 s

    assert.equal(waypointOverlayAtProgress(pins, 0.1, sweepMs), null, 'before the first pin');

    const first = waypointOverlayAtProgress(pins, 0.26, sweepMs);
    assert.ok(first);
    assert.equal(first.waypoint.distanceFromStart, 1000);
    assert.ok(first.frame.opacity > 0);

    // 400 m past the pin = 1 s → still inside the 2.8 s window.
    assert.ok(waypointOverlayAtProgress(pins, 0.35, sweepMs));

    // 1.2 km past the pin = 3 s → gone.
    assert.equal(waypointOverlayAtProgress(pins, 0.55, sweepMs), null);

    // Crossing the second pin replaces the card instead of stacking.
    const second = waypointOverlayAtProgress(pins, 0.8, sweepMs);
    assert.ok(second);
    assert.equal(second.waypoint.distanceFromStart, 3000);

    // Replaying from 0 shows nothing until a pin is crossed again.
    assert.equal(waypointOverlayAtProgress(pins, 0, sweepMs), null);

    // Scrubbing backwards inside the window re-shows the same pin (a scrub is
    // not a playback pass) but never two at once.
    const rewound = waypointOverlayAtProgress(pins, 0.27, sweepMs);
    assert.ok(rewound);
    assert.equal(rewound.index, 0);

    // The window is wall-clock: a slower sweep keeps the card up for the same
    // 2.8 s, which is less progress than the 10 s sweep covers.
    assert.ok(waypointOverlayAtProgress(pins, 0.5, 20_000) === null);
    assert.ok(waypointOverlayAtProgress(pins, 0.5, 5_000));
  });

  await check('overlay frame fades in, holds, then drifts away', () => {
    assert.equal(waypointOverlayFrame(-1).visible, false);
    assert.equal(waypointOverlayFrame(0).visible, true);
    assert.equal(waypointOverlayFrame(0).opacity, 0);

    const fadingIn = waypointOverlayFrame(110);
    assert.ok(fadingIn.opacity > 0.4 && fadingIn.opacity < 1);

    const holding = waypointOverlayFrame(1000);
    assert.equal(holding.opacity, 1);
    assert.equal(holding.offsetY, 0);

    const fadingOut = waypointOverlayFrame(WAYPOINT_OVERLAY_MS - 120);
    assert.ok(fadingOut.opacity < 0.8 && fadingOut.opacity > 0);
    assert.ok(fadingOut.offsetY > 0);

    assert.equal(waypointOverlayFrame(WAYPOINT_OVERLAY_MS).visible, false);
    assert.equal(waypointOverlayFrame(WAYPOINT_OVERLAY_MS + 500).visible, false);
  });

  await check('dense routes drop the pin labels', () => {
    assert.equal(shouldShowWaypointLabels(0), false);
    assert.equal(shouldShowWaypointLabels(1), true);
    assert.equal(shouldShowWaypointLabels(MAX_WAYPOINT_LABELS), true);
    assert.equal(shouldShowWaypointLabels(MAX_WAYPOINT_LABELS + 1), false);
  });

  await check('elevation, elapsed and distance labels use Indonesian formatting', () => {
    assert.equal(formatWaypointElevation(1850), '1.850 mdpl');
    assert.equal(formatWaypointElevation(0), '0 mdpl');
    assert.equal(formatWaypointElevation(null), null);
    assert.equal(formatWaypointElevation(Number.NaN), null);

    assert.equal(formatWaypointElapsed(0), '00:00:00');
    assert.equal(formatWaypointElapsed(3725), '01:02:05');
    assert.equal(formatWaypointElapsed(-10), '00:00:00');

    assert.equal(formatWaypointDistance(640), '640 m');
    assert.equal(formatWaypointDistance(1240), '1,2 km');
    assert.equal(formatWaypointDistance(12_400), '12 km');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Hike waypoint tests FAILED' : 'Hike waypoint tests passed');
