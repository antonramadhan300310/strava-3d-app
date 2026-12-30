#!/usr/bin/env node
/**
 * Route Builder regression tests.
 *
 * Covers the three behaviours added to the planner:
 * 1. Hybrid per-segment routing: snap → straight → snap keeps every earlier
 *    leg untouched and Undo removes exactly one waypoint + one leg.
 * 2. Switchback-safe smart fallback: a 2.8x zig-zag stays snapped, while an
 *    extreme >4x detour that is >1.5 km longer becomes a straight leg.
 * 3. 3D distance and Naismith's Rule for Hike (4.5 km/h + 10 min / 100 m).
 *
 * The real `src/lib` modules run; only `fetch` is faked.
 *
 * Usage: node scripts/route-builder.test.mjs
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
const METERS_PER_DEG_LNG = METERS_PER_DEG_LAT * Math.cos((BASE_LAT * Math.PI) / 180);

/** A `[lng, lat]` point `north`/`east` metres from the base point. */
function point({ north = 0, east = 0 } = {}) {
  return [BASE_LNG + east / METERS_PER_DEG_LNG, BASE_LAT + north / METERS_PER_DEG_LAT];
}

const jsonResponse = (data) => ({ ok: true, status: 200, json: async () => data });

/** Encodes a precision-6 polyline, the format Valhalla returns. */
function encodePolyline(points, precision = 6) {
  const factor = 10 ** precision;
  const encodeSigned = (value) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    let out = '';
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    return out + String.fromCharCode(v + 63);
  };

  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  for (const [lng, lat] of points) {
    const latE = Math.round(lat * factor);
    const lngE = Math.round(lng * factor);
    out += encodeSigned(latE - lastLat) + encodeSigned(lngE - lastLng);
    lastLat = latE;
    lastLng = lngE;
  }
  return out;
}

/** Runs `fn` with `fetch` faked; restores the real one afterwards. */
async function withFetch(handler, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

/** Fakes Valhalla shapes (one per request) plus Open-Meteo elevations. */
function routedFetch(shapes) {
  const queue = [...shapes];
  const calls = { valhalla: 0, elevation: 0 };
  const fetch = async (url) => {
    const text = String(url);
    if (text.includes('api.open-meteo.com')) {
      calls.elevation += 1;
      return jsonResponse({ elevation: Array.from({ length: 120 }, (_, index) => 700 + index) });
    }
    if (text.includes('/route')) {
      calls.valhalla += 1;
      const shape = queue.shift();
      if (!shape) throw new Error('unexpected Valhalla request');
      return jsonResponse({ trip: { legs: [{ shape: encodePolyline(shape) }] } });
    }
    throw new Error(`unexpected request ${text}`);
  };
  return { fetch, calls };
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-route-builder-'));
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

await transpile('polyline');
await transpile('valhallaTurns');
await transpile('routeSegments');
await transpile('routePlannerEngine');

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
    planRouteSegment,
    route3dDistanceMeters,
    elevationLossOf,
    estimateSportMetrics,
    formatDuration,
    haversineMeters,
  } = await import(pathToFileURL(path.join(tempDir, 'routePlannerEngine.mjs')).href);
  const {
    appendWaypoint,
    appendPlannedSegments,
    emptySegmentPlan,
    undoLastWaypoint,
    mergeSegmentCoordinates,
    summarizeRoutingMode,
    shouldFallbackToStraight,
    defaultRoutingModeForSport,
  } = await import(pathToFileURL(path.join(tempDir, 'routeSegments.mjs')).href);

  await check('hike defaults to off-trail, other sports snap', () => {
    assert.equal(defaultRoutingModeForSport('hike'), 'straight');
    assert.equal(defaultRoutingModeForSport('cycling'), 'snap');
    assert.equal(defaultRoutingModeForSport('run'), 'snap');
    assert.equal(defaultRoutingModeForSport('walking'), 'snap');
  });

  await check('hybrid snap → straight → snap keeps earlier legs and undoes cleanly', async () => {
    const A = point({ east: 0, north: 0 });
    const B = point({ east: 1000, north: 0 });
    const C = point({ east: 1000, north: 1000 });
    const D = point({ east: 2000, north: 1000 });

    // A slight bend keeps the shape realistic while staying ~1.0x the direct
    // distance, so the smart fallback does not fire.
    const shapeAB = [A, point({ east: 500, north: 25 }), B];
    const shapeCD = [C, point({ east: 1500, north: 1025 }), D];

    let state = emptySegmentPlan();
    state = appendWaypoint(state, A, 'snap');
    state = appendWaypoint(state, B, 'snap');
    state = appendWaypoint(state, C, 'straight');
    state = appendWaypoint(state, D, 'snap');
    assert.deepEqual(state.segmentModes, ['snap', 'straight', 'snap']);

    const { fetch, calls } = routedFetch([shapeAB, shapeCD]);
    await withFetch(fetch, async () => {
      const first = await planRouteSegment(A, B, 'hike', 'snap');
      const firstSnapshot = JSON.stringify(first.coordinates);
      const second = await planRouteSegment(B, C, 'hike', 'straight');
      const third = await planRouteSegment(C, D, 'hike', 'snap');

      assert.equal(first.routingMode, 'snap');
      assert.equal(second.routingMode, 'straight');
      assert.equal(third.routingMode, 'snap');
      assert.equal(calls.valhalla, 2, 'straight leg must not call Valhalla');
      assert.equal(
        JSON.stringify(first.coordinates),
        firstSnapshot,
        'planning later legs must not mutate an earlier leg',
      );

      state = appendPlannedSegments(state, [first]);
      state = appendPlannedSegments(state, [second]);
      state = appendPlannedSegments(state, [third]);
      assert.equal(state.segments.length, 3);
      assert.equal(state.segments[0], first);

      const merged = mergeSegmentCoordinates(state.segments);
      const total = first.coordinates.length + second.coordinates.length + third.coordinates.length;
      assert.equal(merged.length, total - 2, 'both joints must be de-duplicated');

      for (let index = 1; index < merged.length; index += 1) {
        const previous = merged[index - 1];
        const current = merged[index];
        assert.ok(
          previous[0] !== current[0] || previous[1] !== current[1],
          `duplicate coordinate at ${index}`,
        );
      }

      const countOf = (target) =>
        merged.filter(
          ([lng, lat]) => Math.abs(lng - target[0]) < 1e-6 && Math.abs(lat - target[1]) < 1e-6,
        ).length;
      assert.equal(countOf(B), 1, 'joint B appears once');
      assert.equal(countOf(C), 1, 'joint C appears once');
      assert.equal(summarizeRoutingMode(state.segments), 'hybrid');
    });

    const undoOne = undoLastWaypoint(state);
    assert.equal(undoOne.waypoints.length, 3);
    assert.deepEqual(undoOne.segmentModes, ['snap', 'straight']);
    assert.equal(undoOne.segments.length, 2);
    assert.equal(undoOne.segments[0], state.segments[0], 'undo keeps earlier leg references');
    assert.equal(undoOne.segments[1], state.segments[1]);

    const undoTwo = undoLastWaypoint(undoOne);
    assert.equal(undoTwo.waypoints.length, 2);
    assert.deepEqual(undoTwo.segmentModes, ['snap']);
    assert.equal(undoTwo.segments.length, 1);
    assert.equal(undoTwo.segments[0], state.segments[0]);

    assert.equal(summarizeRoutingMode(undoTwo.segments), 'snap');
  });

  await check('a 2.8x switchback stays snapped', async () => {
    const A = point({ east: 0, north: 0 });
    const B = point({ east: 1000, north: 0 });
    // Ten 100 m legs alternating ±265 m north: every leg is ~284 m, so the
    // total is ~2.84x the direct distance, like a real zig-zag trail.
    const zigzag = [A];
    for (let leg = 1; leg <= 10; leg += 1) {
      zigzag.push(point({ east: leg * 100, north: leg % 2 === 1 ? 265 : 0 }));
    }
    assert.deepEqual(zigzag[zigzag.length - 1], B);

    const { fetch } = routedFetch([zigzag]);
    await withFetch(fetch, async () => {
      const segment = await planRouteSegment(A, B, 'hike', 'snap');
      assert.equal(segment.routingMode, 'snap');
      assert.equal(segment.usedStraightFallback, false);
      assert.ok(
        segment.distanceMeters > 2500 && segment.distanceMeters < 3200,
        `switchback distance ${segment.distanceMeters}`,
      );
    });
  });

  await check('an extreme >4x detour falls back to a straight leg', async () => {
    const A = point({ east: 0, north: 0 });
    const B = point({ east: 1000, north: 0 });
    // ~4.1 km around a 1 km direct line: the road leaves the mountain instead
    // of climbing it, which is exactly what the guard must reject.
    const detour = [A, point({ east: 500, north: 2000 }), B];

    const { fetch } = routedFetch([detour]);
    await withFetch(fetch, async () => {
      const segment = await planRouteSegment(A, B, 'hike', 'snap');
      assert.equal(segment.requestedMode, 'snap');
      assert.equal(segment.routingMode, 'straight');
      assert.equal(segment.usedStraightFallback, true);
      assert.equal(segment.provider, 'straight');
      assert.ok(
        Math.abs(segment.distanceMeters - 1000) < 25,
        `fallback distance ${segment.distanceMeters}`,
      );
      const maxNorth = Math.max(
        ...segment.coordinates.map(
          ([, lat]) => Math.abs((lat - BASE_LAT) * METERS_PER_DEG_LAT),
        ),
      );
      assert.ok(maxNorth < 5, `fallback geometry must follow the direct line (${maxNorth} m)`);
    });
  });

  await check('an unreachable router falls back to a straight leg with the toast flag', async () => {
    const A = point({ east: 0, north: 0 });
    const B = point({ east: 1000, north: 0 });
    await withFetch(
      async (url) => {
        if (String(url).includes('api.open-meteo.com')) {
          return jsonResponse({ elevation: Array.from({ length: 120 }, (_, index) => 700 + index) });
        }
        throw new Error('offline');
      },
      async () => {
        const segment = await planRouteSegment(A, B, 'hike', 'snap');
        assert.equal(segment.routingMode, 'straight');
        assert.equal(segment.usedStraightFallback, true);
        assert.ok(Math.abs(segment.distanceMeters - 1000) < 25);
      },
    );
  });

  await check('the fallback threshold requires both ratio and extra metres', () => {
    assert.equal(shouldFallbackToStraight(2800, 1000), false);
    assert.equal(shouldFallbackToStraight(4000, 1000), false, '4x exactly is allowed');
    assert.equal(shouldFallbackToStraight(4100, 1000), true);
    assert.equal(shouldFallbackToStraight(7000, 2000), false, '3.5x but < 1.5 km extra');
    assert.equal(shouldFallbackToStraight(8100, 2000), true);
    assert.equal(shouldFallbackToStraight(0, 0), false);
  });

  await check('3D distance follows the terrain and ignores DEM noise', () => {
    const climbing = Array.from({ length: 41 }, (_, index) => [
      ...point({ east: index * 100 }),
      700 + index * 15,
    ]);
    const distance3d = route3dDistanceMeters(climbing);
    // 4 km planar + 600 m of climb ⇒ ~4.04 km of terrain.
    assert.ok(distance3d > 4020 && distance3d < 4060, `3D distance ${distance3d}`);

    const noisyFlat = Array.from({ length: 41 }, (_, index) => [
      ...point({ east: index * 100 }),
      index % 2 === 0 ? 700 : 701,
    ]);
    const flatDistance = route3dDistanceMeters(noisyFlat);
    const planar = noisyFlat.reduce(
      (sum, _point, index, all) =>
        index === 0 ? 0 : sum + haversineMeters(all[index - 1], all[index]),
      0,
    );
    assert.ok(Math.abs(flatDistance - planar) < 1, `noisy flat distance ${flatDistance}`);

    assert.equal(elevationLossOf(climbing), 0);
    const descending = climbing.map(([lng, lat, ele]) => [lng, lat, 1300 - ele]);
    // The 5-point smoother trims the first/last half-step, so 570 m is the
    // expected measured loss for a 600 m descent.
    assert.ok(Math.abs(elevationLossOf(descending) - 570) <= 2);
  });

  await check('Naismith hike estimate is realistic (4 km + 600 m)', () => {
    const estimate = estimateSportMetrics('hike', 4000, 600);
    // 4 km / 4.5 km/h = 53 min, + 600 m × 10 min/100 m = 60 min ⇒ ~1 h 53 m.
    assert.ok(
      estimate.durationSeconds >= 6600 && estimate.durationSeconds <= 7000,
      `duration ${estimate.durationSeconds}`,
    );
    assert.equal(formatDuration(estimate.durationSeconds), '1j 53m');

    const withDescent = estimateSportMetrics('hike', 4000, 600, { descentMeters: 600 });
    assert.ok(withDescent.durationSeconds > estimate.durationSeconds);
    assert.equal(withDescent.durationSeconds - estimate.durationSeconds, 360);

    const terrain = estimateSportMetrics('hike', 4000, 600, { distance3DMeters: 4045 });
    assert.ok(terrain.durationSeconds > estimate.durationSeconds);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(`\n${results.length} checks`);
