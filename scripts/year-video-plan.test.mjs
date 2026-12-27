#!/usr/bin/env node
/**
 * Regression test for `src/lib/yearVideoPlan.ts`, the pure planning layer behind
 * the Year in Sport video (chronological routes, `[-1, 1]` normalisation,
 * milestones, cumulative counters and the preview/exporter progress helpers).
 *
 * Usage: node scripts/year-video-plan.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-year-video-test-'));

async function transpile(name) {
  const source = await readFile(path.join(root, 'src/lib', `${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  await writeFile(
    path.join(tempDir, `${name}.mjs`),
    outputText.replace(/from '\.\/([a-zA-Z]+)'/g, "from './$1.mjs'"),
  );
}

await transpile('yearSummary');
await transpile('yearVideoPlan');
const planModule = await import(pathToFileURL(path.join(tempDir, 'yearVideoPlan.mjs')).href);
const summaryModule = await import(pathToFileURL(path.join(tempDir, 'yearSummary.mjs')).href);
const {
  EDITORIAL_GATHER_END,
  YEAR_VIDEO_MAX_ROUTE_POINTS,
  YEAR_VIDEO_MONTHS_UPPER,
  buildEditorialFrames,
  buildYearVideoPlan,
  computeEditorialDurationSec,
  editorialPerspective,
  editorialRouteReveal,
  editorialSlotCursor,
  formatEditorialRunningDate,
  formatYearVideoDayLabel,
  formatYearVideoDayTitle,
  formatYearVideoKm,
  interpolateYearVideoCumulative,
  mapJourneyProgress,
  normalizeRouteToUnitBox,
  selectYearVideoGridRoutes,
  yearVideoRouteAtProgress,
} = planModule;
const {
  filterActivitiesByPeriod,
  formatPeriodLabel,
  formatSubPeriodLabel,
  getAvailableSubPeriods,
} = summaryModule;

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

/** Local-midday ISO stamp so the calendar day never shifts across time zones. */
function iso(year, monthIndex, day) {
  return new Date(year, monthIndex, day, 12, 0, 0).toISOString();
}

/** A small north-east walk around a base coordinate, with `count` vertices. */
function routeCoordinates(baseLng, baseLat, count = 6) {
  const points = [];
  for (let index = 0; index < count; index += 1) {
    const step = index / Math.max(1, count - 1);
    points.push([baseLng + step * 0.02, baseLat + step * 0.01, 100 + index]);
  }
  return points;
}

function activity({
  id,
  title,
  year = 2026,
  monthIndex = 0,
  day = 5,
  km,
  elevation = 0,
  duration = 3600,
  type = 'cycling',
  planned = false,
  coordinates = routeCoordinates(107.6, -6.9),
}) {
  return {
    id,
    title,
    activityType: type,
    isPlannedRoute: planned,
    distanceMeters: km * 1000,
    elevationGain: elevation,
    durationSeconds: duration,
    coordinates,
    createdAt: iso(year, monthIndex, day),
  };
}

const dataset = [
  // Deliberately out of order so the sort is exercised.
  activity({ id: 'r3', title: 'Rute Terjauh', monthIndex: 2, day: 20, km: 45, elevation: 300 }),
  activity({ id: 'r1', title: 'Gowes Awal Tahun', monthIndex: 0, day: 5, km: 20, elevation: 200 }),
  activity({ id: 'r5', title: 'Sore Santai', monthIndex: 4, day: 1, km: 8, elevation: 50 }),
  activity({ id: 'r2', title: 'Puncak Berapi', monthIndex: 1, day: 10, km: 12, elevation: 900, type: 'hike' }),
  activity({ id: 'r4', title: 'Long Ride', monthIndex: 3, day: 12, km: 40, elevation: 120 }),
  activity({ id: 'r6', title: 'Jalan Pagi', monthIndex: 4, day: 2, km: 5, elevation: 20, type: 'walking' }),
  activity({ id: 'planned', title: 'Rute Rencana', monthIndex: 5, day: 1, km: 90, planned: true }),
  activity({ id: 'other-year', title: 'Tahun Lalu', year: 2025, monthIndex: 6, day: 1, km: 70 }),
  activity({ id: 'no-gps', title: 'Tanpa GPS', monthIndex: 7, day: 1, km: 15, coordinates: [] }),
  activity({
    id: 'one-point',
    title: 'Satu Titik',
    monthIndex: 8,
    day: 1,
    km: 3,
    coordinates: [[107.6, -6.9, 0]],
  }),
  { ...activity({ id: 'bad-date', title: 'Tanggal Rusak', monthIndex: 9, day: 1, km: 9 }), createdAt: 'bukan-tanggal' },
];

const plan = buildYearVideoPlan(dataset, 2026);

await check('keeps only valid recorded routes of the selected year', () => {
  assert.deepEqual(
    plan.routes.map((route) => route.id),
    ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
  );
  assert.equal(plan.routes.length, 6);
  assert.equal(plan.totals.activities, 6);
  assert.ok(plan.routes.every((route) => !route.id.includes('planned')));
});

await check('orders routes chronologically January → December', () => {
  const stamps = plan.routes.map((route) => Date.parse(route.dateIso));
  for (let index = 1; index < stamps.length; index += 1) {
    assert.ok(stamps[index] >= stamps[index - 1], 'routes are not chronological');
  }
  assert.deepEqual(
    plan.routes.map((route) => route.monthLabel),
    ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'MEI'],
  );
  assert.deepEqual(
    plan.routes.map((route) => route.index),
    [0, 1, 2, 3, 4, 5],
  );
});

await check('month table and short labels use the Indonesian uppercase form', () => {
  assert.equal(YEAR_VIDEO_MONTHS_UPPER.length, 12);
  assert.equal(YEAR_VIDEO_MONTHS_UPPER[7], 'AGU');
  const agosto = new Date(2026, 7, 30, 12, 0, 0);
  assert.equal(formatYearVideoDayLabel(agosto), '30 AGU');
  assert.equal(formatYearVideoDayTitle(agosto), '30 Agu');
  assert.equal(formatYearVideoKm(30), '30,0');
  assert.equal(formatYearVideoKm(1240.4), '1.240');
  const longest = plan.routes[2];
  assert.equal(longest.dayLabel, '20 MAR');
  assert.equal(longest.dayTitle, '20 Mar');
  assert.equal(longest.label, '20 MAR, 45,0 KM');
});

await check('normalised coordinates stay inside [-1, 1] and keep the aspect ratio', () => {
  for (const route of plan.routes) {
    assert.ok(route.points.length >= 2, `${route.id} lost its polyline`);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const point of route.points) {
      assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y), 'non-finite point');
      assert.ok(Math.abs(point.x) <= 1 + 1e-9, `x out of range: ${point.x}`);
      assert.ok(Math.abs(point.y) <= 1 + 1e-9, `y out of range: ${point.y}`);
      minX = Math.min(minX, point.x);
      maxX = Math.max(maxX, point.x);
      minY = Math.min(minY, point.y);
      maxY = Math.max(maxY, point.y);
    }
    // Centred on its own midpoint.
    assert.ok(Math.abs((minX + maxX) / 2) < 1e-9, 'x is not centred');
    assert.ok(Math.abs((minY + maxY) / 2) < 1e-9, 'y is not centred');
    // The wider axis touches the box edge, the other keeps its proportion.
    assert.ok(Math.abs(Math.max(maxX - minX, maxY - minY) - 2) < 1e-9, 'span is not normalised');
  }
});

await check('aspect ratio of a route is preserved by the normalisation', () => {
  const baseLng = 107.6;
  const baseLat = -6.9;
  const coordinates = [
    [baseLng, baseLat, 0],
    [baseLng + 0.02, baseLat + 0.01, 0],
    [baseLng + 0.02, baseLat, 0],
  ];
  const points = normalizeRouteToUnitBox(coordinates);
  // The normaliser centres on the polyline midpoint, so the longitude scale
  // uses that latitude, not the first vertex.
  const cosLat = Math.cos((((baseLat + (baseLat + 0.01)) / 2) * Math.PI) / 180);
  const rawRatio = (0.02 * cosLat) / 0.01;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const spanX = Math.max(...xs) - Math.min(...xs);
  const spanY = Math.max(...ys) - Math.min(...ys);
  assert.ok(Math.abs(spanX / spanY - rawRatio) < 1e-6, `ratio drifted: ${spanX / spanY}`);
});

await check('degenerate routes collapse to the centre instead of NaN', () => {
  const same = normalizeRouteToUnitBox([
    [107.6, -6.9],
    [107.6, -6.9],
    [107.6, -6.9],
  ]);
  assert.equal(same.length, 3);
  assert.ok(same.every((point) => point.x === 0 && point.y === 0));
});

await check('heavy polylines are downsampled and keep both ends', () => {
  assert.ok(YEAR_VIDEO_MAX_ROUTE_POINTS >= 120, 'editorial smoothing needs a denser polyline');
  const many = [];
  for (let index = 0; index < 900; index += 1) {
    many.push([107.6 + index * 0.00002, -6.9 + Math.sin(index / 12) * 0.0006, 0]);
  }
  const heavy = buildYearVideoPlan(
    [activity({ id: 'heavy', title: 'Panjang', monthIndex: 10, day: 3, km: 60, coordinates: many })],
    2026,
  );
  const route = heavy.routes[0];
  assert.ok(route.points.length <= YEAR_VIDEO_MAX_ROUTE_POINTS, 'downsample cap ignored');
  assert.ok(route.points.length >= 2);
  // First and last vertex match the raw endpoints' relative position.
  assert.ok(route.points[0].x <= route.points[route.points.length - 1].x + 1e-9);
});

await check('flags the longest route of the year', () => {
  assert.equal(plan.longestRouteId, 'r3');
  assert.equal(plan.longestRouteIndex, 2);
  assert.equal(plan.routes[plan.longestRouteIndex].distanceKm, 45);
});

await check('detects the automatic milestone moments in chronological order', () => {
  assert.deepEqual(
    plan.milestones.map((milestone) => [milestone.routeIndex, milestone.kind]),
    [
      [0, 'first'],
      [1, 'climb'],
      [2, 'longest'],
      [3, 'big'],
    ],
  );
  assert.equal(plan.milestones[2].label, '20 MAR, 45,0 KM');
  assert.equal(plan.milestones[1].elevationGainM, 900);
  // Every milestone points at a real route.
  for (const milestone of plan.milestones) {
    assert.ok(plan.routes[milestone.routeIndex], 'milestone points outside the route list');
  }
});

await check('one milestone per route even when a ride is first and longest', () => {
  const single = buildYearVideoPlan(
    [activity({ id: 'only', title: 'Solo', monthIndex: 0, day: 2, km: 30, elevation: 100 })],
    2026,
  );
  assert.equal(single.longestRouteId, 'only');
  assert.equal(single.milestones.length, 1);
  assert.equal(single.milestones[0].kind, 'longest');
});

await check('cumulative counters are monotonic and end on the totals', () => {
  assert.deepEqual(
    plan.cumulative.map((entry) => entry.cumulativeKm),
    [20, 32, 77, 117, 125, 130],
  );
  assert.deepEqual(
    plan.cumulative.map((entry) => entry.cumulativeActivities),
    [1, 2, 3, 4, 5, 6],
  );
  assert.deepEqual(
    plan.cumulative.map((entry) => entry.monthLabel),
    ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'MEI'],
  );
  const last = plan.cumulative[plan.cumulative.length - 1];
  assert.equal(last.cumulativeKm, plan.totals.distanceKm);
  assert.equal(last.cumulativeActivities, plan.totals.activities);
  assert.equal(last.cumulativeElevationM, plan.totals.elevationM);
  assert.equal(plan.totals.elevationM, 1590);
  assert.ok(Math.abs(plan.totals.hours - 6) < 1e-6);
  const hours = plan.cumulative.map((entry) => entry.cumulativeHours);
  for (let index = 1; index < hours.length; index += 1) {
    assert.ok(hours[index] >= hours[index - 1], 'hours are not cumulative');
  }
});

await check('empty year stays safe for the renderer', () => {
  const empty = buildYearVideoPlan(dataset, 2024);
  assert.deepEqual(empty.routes, []);
  assert.deepEqual(empty.milestones, []);
  assert.deepEqual(empty.cumulative, []);
  assert.equal(empty.longestRouteId, null);
  assert.equal(empty.longestRouteIndex, -1);
  assert.deepEqual(empty.totals, { distanceKm: 0, activities: 0, hours: 0, elevationM: 0 });
  assert.equal(yearVideoRouteAtProgress(empty, 0.5).index, -1);
  assert.equal(interpolateYearVideoCumulative(empty, 0.5), null);
  assert.deepEqual(selectYearVideoGridRoutes(empty, 12), []);
});

await check('grid selection caps the cells and always keeps the longest route', () => {
  const cells = selectYearVideoGridRoutes(plan, 4);
  assert.ok(cells.length <= 4);
  assert.ok(cells.some((route) => route.id === 'r3'), 'longest route was dropped');
  const indexes = cells.map((route) => route.index);
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b));
  // Fewer routes than cells keeps everything.
  assert.equal(selectYearVideoGridRoutes(plan, 12).length, 6);
});

await check('clip progress maps onto the chronological route list', () => {
  const start = yearVideoRouteAtProgress(plan, 0);
  assert.equal(start.index, 0);
  assert.equal(start.fraction, 0);
  assert.equal(start.route.id, 'r1');

  const half = yearVideoRouteAtProgress(plan, 0.5);
  assert.equal(half.index, 3);
  assert.ok(Math.abs(half.fraction) < 1e-9);
  assert.equal(half.route.id, 'r4');

  const end = yearVideoRouteAtProgress(plan, 1);
  assert.equal(end.index, 5);
  assert.equal(end.fraction, 1);
  assert.equal(end.route.id, 'r6');

  // Out-of-range input is clamped instead of overflowing.
  assert.equal(yearVideoRouteAtProgress(plan, -2).index, 0);
  assert.equal(yearVideoRouteAtProgress(plan, 4).index, 5);
});

await check('cumulative counters animate between routes and land on the totals', () => {
  const start = interpolateYearVideoCumulative(plan, 0);
  assert.equal(start.cumulativeKm, 0);

  const oneAndHalf = interpolateYearVideoCumulative(plan, (1 + 0.5) / 6);
  assert.equal(oneAndHalf.monthLabel, 'FEB');
  assert.equal(oneAndHalf.cumulativeActivities, 1.5);
  assert.equal(oneAndHalf.cumulativeKm, 26);

  const finish = interpolateYearVideoCumulative(plan, 1);
  assert.equal(finish.cumulativeKm, plan.totals.distanceKm);
  assert.equal(finish.cumulativeActivities, plan.totals.activities);
  assert.equal(finish.cumulativeElevationM, plan.totals.elevationM);
});

await check('a route without a stored distance falls back to its polyline length', () => {
  const coordinates = routeCoordinates(107.6, -6.9, 10);
  const noDistance = buildYearVideoPlan(
    [
      {
        ...activity({ id: 'no-distance', title: 'Tanpa Jarak', monthIndex: 1, day: 1, km: 0 }),
        distanceMeters: 0,
        coordinates,
      },
    ],
    2026,
  );
  assert.ok(noDistance.routes[0].distanceKm > 0, 'polyline distance was not derived');
});

await check('editorial perspective clamps the virtual Z and drifts far routes up', () => {
  const camera = editorialPerspective(1);
  assert.equal(camera.depth, 1);
  assert.equal(camera.scale, 1);
  assert.equal(camera.horizon, 0);

  const far = editorialPerspective(99);
  assert.ok(far.depth <= 2.8, 'far depth was not clamped');
  assert.ok(far.scale < 1, 'far routes must shrink');
  assert.ok(far.horizon < 0, 'far routes must sit above the horizon');

  const near = editorialPerspective(0.01);
  assert.ok(near.depth >= 0.16, 'near depth was not clamped');
  assert.ok(near.scale > 1, 'passed routes must grow past the camera');
});

await check('editorial web keeps the active route on the camera plane', () => {
  const progress = 0.36;
  const frames = buildEditorialFrames(plan, progress);
  assert.ok(frames.length > 0);

  const active = frames.filter((frame) => frame.active);
  assert.equal(active.length, 1, 'exactly one route is active at a time');
  const activeFrame = active[0];
  // The slow-motion time-remap drives the cursor, so the expected route comes
  // from the same slot cursor the renderer uses.
  const cursor = editorialSlotCursor(plan, progress / EDITORIAL_GATHER_END);
  assert.equal(activeFrame.index, Math.min(plan.routes.length - 1, Math.floor(cursor)));
  assert.ok(activeFrame.depth >= 1 && activeFrame.depth <= 1.25, 'active z must sit near 1');
  assert.ok(activeFrame.opacity >= 0.4, 'active route must be the sharpest');
  assert.ok(activeFrame.scale >= 0.8 && activeFrame.scale <= 1, 'active scale near the camera');
});

await check('editorial web recedes upcoming routes and blows past finished ones', () => {
  const progress = 0.36;
  const frames = buildEditorialFrames(plan, progress);
  const active = frames.find((frame) => frame.active);
  const upcoming = frames.filter((frame) => frame.index > active.index);
  assert.ok(upcoming.length > 0);
  for (const frame of upcoming) {
    assert.ok(frame.depth > active.depth, 'upcoming route is not behind the active one');
    assert.ok(frame.opacity < active.opacity, 'upcoming route is not faint');
    assert.ok(frame.scale < 1, 'upcoming route is not smaller');
    assert.ok(!frame.passed && !frame.active);
  }

  const passed = frames.filter((frame) => frame.passed);
  assert.ok(passed.length > 0);
  for (const frame of passed) {
    assert.ok(frame.depth < 1, 'passed route did not cross the camera plane');
    assert.ok(frame.opacity <= 1, 'passed opacity out of range');
    assert.ok(frame.scale >= 1, 'passed route must grow');
  }
  // The most recent of the passed routes is the brightest and the least blown up.
  const recent = passed.reduce((best, frame) => (frame.opacity > best.opacity ? frame : best));
  const oldest = passed.reduce((worst, frame) => (frame.opacity < worst.opacity ? frame : worst));
  assert.ok(recent.opacity >= oldest.opacity, 'passed routes must thin out with time');
  assert.ok(recent.scale <= oldest.scale, 'older routes must be blown up further');
});

await check('editorial route reveal inks one route at a time without a gap', () => {
  // Blank before its slot, inking inside it, complete once it flew past.
  assert.equal(editorialRouteReveal(2.4, 3), 0, 'an upcoming route must still be blank');
  assert.ok(
    Math.abs(editorialRouteReveal(2.4, 2) - 0.4) < 1e-9,
    'the route under the cursor inks partially',
  );
  assert.equal(editorialRouteReveal(2.4, 1), 1, 'a finished route stays fully drawn');
  assert.equal(editorialRouteReveal(0, 0), 0, 'the first route starts from zero');
  assert.equal(editorialRouteReveal(-1, 0), 0, 'a negative cursor cannot ink anything');
  assert.equal(editorialRouteReveal(Number.NaN, 0), 0);
  assert.equal(editorialRouteReveal(2, Number.NaN), 0);

  // Hand-off: route `i` reaches 100 % exactly when route `i + 1` starts at 0 %,
  // so no frame is left without a route being drawn.
  const count = plan.routes.length;
  for (let index = 0; index < count - 1; index += 1) {
    const handoff = editorialRouteReveal(index + 1, index);
    assert.equal(handoff, 1, 'the outgoing route must be complete at the hand-off');
    assert.equal(editorialRouteReveal(index + 1, index + 1), 0, 'the next route must start blank');
  }
});

await check('editorial reveal grows monotonically and completes by the finale', () => {
  const count = plan.routes.length;
  const previous = new Array(count).fill(-1);
  for (let step = 0; step <= 600; step += 1) {
    const gather = (step / 600) * 0.999;
    const cursor = editorialSlotCursor(plan, gather);
    for (let index = 0; index < count; index += 1) {
      const reveal = editorialRouteReveal(cursor, index);
      assert.ok(reveal >= previous[index] - 1e-9, `route ${index} reveal went backwards`);
      assert.ok(reveal >= 0 && reveal <= 1, `route ${index} reveal out of range`);
      previous[index] = reveal;
    }
  }

  // The gathering phase ends with every route fully inked.
  const finalCursor = editorialSlotCursor(plan, 1);
  for (let index = 0; index < count; index += 1) {
    assert.equal(editorialRouteReveal(finalCursor, index), 1, `route ${index} is not complete`);
  }

  // Mid-journey the active frame is the only partially drawn route.
  const progress = 0.36;
  const cursor = editorialSlotCursor(plan, progress / EDITORIAL_GATHER_END);
  const frames = buildEditorialFrames(plan, progress);
  const partial = frames.filter((frame) => {
    const reveal = editorialRouteReveal(cursor, frame.index);
    return reveal > 0 && reveal < 1;
  });
  assert.equal(partial.length, 1, 'exactly one route is mid-draw');
  assert.ok(partial[0].active, 'the mid-draw route must be the active one');
});

await check('editorial finale settles a tidy tilted stack with an opaque ink web', () => {
  const frames = buildEditorialFrames(plan, 0.92);
  assert.equal(frames.length, plan.routes.length);
  assert.ok(frames.every((frame) => !frame.active && !frame.passed), 'finale froze a live state');
  for (let index = 1; index < frames.length; index += 1) {
    assert.ok(
      frames[index - 1].depth >= frames[index].depth,
      'older routes must sit deeper in the finale stack',
    );
    assert.ok(
      frames[index - 1].opacity >= 0.28 && frames[index - 1].opacity <= 0.42 + 1e-9,
      'finale web opacity left the 0.25–0.45 ink range',
    );
  }
  const whole = frames.every(
    (frame) => frame.flatten < 1 && frame.flatten > 0.8 && frame.scale <= 1,
  );
  assert.ok(whole, 'finale tilt / pull-back missing');
  const newest = frames[frames.length - 1];
  assert.equal(newest.depth, 1);
  assert.ok(newest.opacity > 0.8, 'newest route must stay bright in the finale');
});

await check('empty plan produces no editorial frames', () => {
  const empty = buildYearVideoPlan([], 2026);
  assert.deepEqual(buildEditorialFrames(empty, 0.4), []);
});

await check('editorial duration follows the route count and clamps to 12–60 s', () => {
  assert.equal(computeEditorialDurationSec(0), 12);
  assert.equal(computeEditorialDurationSec(1), 12);
  assert.equal(computeEditorialDurationSec(5), 12);
  // ~0.85 s per route + the 4 s finale.
  assert.equal(computeEditorialDurationSec(23), 23.6);
  assert.equal(computeEditorialDurationSec(40), 38);
  assert.equal(computeEditorialDurationSec(500), 60);
  assert.equal(computeEditorialDurationSec(Number.NaN), 12);
  assert.equal(computeEditorialDurationSec(-8), 12);
});

await check('journey cursor is non-decreasing from 0 to routeCount - 1', () => {
  const count = 30;
  const milestones = [0, 7, 18, 29];
  let previous = -Infinity;
  for (let step = 0; step <= 1000; step += 1) {
    const cursor = mapJourneyProgress(step / 1000, count, milestones);
    assert.ok(Number.isFinite(cursor), `cursor is not finite at ${step}`);
    assert.ok(cursor >= previous - 1e-9, `cursor went backwards at ${step}`);
    assert.ok(cursor >= 0 && cursor <= count - 1 + 1e-9, `cursor out of range at ${step}`);
    previous = cursor;
  }
  assert.equal(mapJourneyProgress(0, count, milestones), 0);
  assert.ok(Math.abs(mapJourneyProgress(1, count, milestones) - (count - 1)) < 1e-9);
  // Clamped input and degenerate route counts stay safe for the renderer.
  assert.equal(mapJourneyProgress(-3, count, milestones), 0);
  assert.ok(Math.abs(mapJourneyProgress(9, count, milestones) - (count - 1)) < 1e-9);
  assert.equal(mapJourneyProgress(0.5, 0, []), 0);
  assert.equal(mapJourneyProgress(0.5, 1, [0]), 0);
});

await check('journey cursor slows down around milestone routes', () => {
  const count = 30;
  const milestone = 15;
  const step = 0.001;
  const rateAt = (progress) =>
    (mapJourneyProgress(progress + step, count, [milestone]) -
      mapJourneyProgress(progress - step, count, [milestone])) /
    (2 * step);

  let milestoneProgress = 0;
  let ordinaryProgress = 0;
  for (let progress = 0.05; progress <= 0.95; progress += 0.0005) {
    const cursor = mapJourneyProgress(progress, count, [milestone]);
    if (!milestoneProgress && Math.abs(cursor - milestone) < 0.1) milestoneProgress = progress;
    if (!ordinaryProgress && cursor > 2 && cursor < 8) ordinaryProgress = progress;
    if (milestoneProgress && ordinaryProgress) break;
  }
  assert.ok(milestoneProgress > 0, 'the milestone cursor was never reached');
  assert.ok(ordinaryProgress > 0, 'no ordinary stretch found');

  const milestoneRate = rateAt(milestoneProgress);
  const ordinaryRate = rateAt(ordinaryProgress);
  assert.ok(
    milestoneRate < ordinaryRate * 0.75,
    `milestone rate ${milestoneRate.toFixed(3)} is not slower than ${ordinaryRate.toFixed(3)}`,
  );
});

await check('period filters split the year into halves, quarters and months', () => {
  const idsFor = (period) => filterActivitiesByPeriod(dataset, period).map((item) => item.id);

  assert.deepEqual(idsFor({ kind: 'year', year: 2026 }), [
    'r3',
    'r1',
    'r5',
    'r2',
    'r4',
    'r6',
    'no-gps',
    'one-point',
  ]);
  assert.deepEqual(idsFor(2026), idsFor({ kind: 'year', year: 2026 }), 'a bare year means full year');
  assert.deepEqual(idsFor({ kind: 'half', year: 2026, half: 1 }), ['r3', 'r1', 'r5', 'r2', 'r4', 'r6']);
  assert.deepEqual(idsFor({ kind: 'half', year: 2026, half: 2 }), ['no-gps', 'one-point']);
  assert.deepEqual(idsFor({ kind: 'quarter', year: 2026, quarter: 1 }), ['r3', 'r1', 'r2']);
  assert.deepEqual(idsFor({ kind: 'quarter', year: 2026, quarter: 2 }), ['r5', 'r4', 'r6']);
  assert.deepEqual(idsFor({ kind: 'quarter', year: 2026, quarter: 3 }), ['no-gps', 'one-point']);
  assert.deepEqual(idsFor({ kind: 'quarter', year: 2026, quarter: 4 }), []);
  assert.deepEqual(idsFor({ kind: 'month', year: 2026, month: 2 }), ['r2']);
  assert.deepEqual(idsFor({ kind: 'month', year: 2026, month: 5 }), ['r5', 'r6']);
  assert.deepEqual(idsFor({ kind: 'month', year: 2025, month: 12 }), []);
  assert.ok(
    filterActivitiesByPeriod(dataset, { kind: 'year', year: 2026 }).every(
      (item) => !item.isPlannedRoute,
    ),
    'planned routes never enter a recap window',
  );
});

await check('available sub-periods list only the windows that hold an activity', () => {
  assert.deepEqual(getAvailableSubPeriods(dataset, 2026, 'half'), [1, 2]);
  assert.deepEqual(getAvailableSubPeriods(dataset, 2026, 'quarter'), [1, 2, 3]);
  assert.deepEqual(getAvailableSubPeriods(dataset, 2026, 'month'), [1, 2, 3, 4, 5, 8, 9]);
  assert.deepEqual(getAvailableSubPeriods(dataset, 2025, 'month'), [7]);
  assert.deepEqual(getAvailableSubPeriods(dataset, 2024, 'half'), []);
  assert.deepEqual(getAvailableSubPeriods([], 2026, 'quarter'), []);
});

await check('period labels read as modern short formats', () => {
  assert.equal(formatPeriodLabel(2026), '2026');
  assert.equal(formatPeriodLabel({ kind: 'year', year: 2026 }), '2026');
  assert.equal(formatPeriodLabel({ kind: 'half', year: 2026, half: 1 }), 'H1 2026');
  assert.equal(formatPeriodLabel({ kind: 'half', year: 2026, half: 2 }, 'compact'), 'H2 26');
  assert.equal(formatPeriodLabel({ kind: 'quarter', year: 2026, quarter: 4 }), 'Q4 2026');
  assert.equal(formatPeriodLabel({ kind: 'quarter', year: 2026, quarter: 1 }, 'compact'), 'Q1 26');
  assert.equal(formatPeriodLabel({ kind: 'month', year: 2026, month: 1 }), 'JAN 2026');
  assert.equal(formatPeriodLabel({ kind: 'month', year: 2026, month: 12 }), 'DES 2026');
  assert.equal(formatPeriodLabel({ kind: 'month', year: 2026, month: 12 }, 'compact'), 'DES 26');
  assert.equal(formatPeriodLabel({ kind: 'month', year: 2026, month: 13 }), 'DES 2026', 'clamped');
  assert.equal(formatSubPeriodLabel('half', 2), 'H2');
  assert.equal(formatSubPeriodLabel('quarter', 3), 'Q3');
  assert.equal(formatSubPeriodLabel('month', 12), 'DES');
  assert.equal(formatSubPeriodLabel('month', 0), 'JAN');
});

await check('video plans follow the quarter and month windows', () => {
  assert.equal(plan.periodLabel, '2026');
  assert.equal(plan.compactPeriodLabel, '2026');

  const quarter = buildYearVideoPlan(dataset, { kind: 'quarter', year: 2026, quarter: 2 });
  assert.equal(quarter.periodLabel, 'Q2 2026');
  assert.equal(quarter.compactPeriodLabel, 'Q2 26');
  assert.deepEqual(
    quarter.routes.map((route) => route.id),
    ['r4', 'r5', 'r6'],
  );
  assert.equal(quarter.totals.distanceKm, 53, 'Apr Counter + May rides only');
  assert.equal(quarter.period.kind, 'quarter');

  const february = buildYearVideoPlan(dataset, { kind: 'month', year: 2026, month: 2 });
  assert.equal(february.periodLabel, 'FEB 2026');
  assert.equal(february.compactPeriodLabel, 'FEB 26');
  assert.deepEqual(
    february.routes.map((route) => route.id),
    ['r2'],
  );
  assert.equal(february.totals.activities, 1);
  assert.equal(february.longestRouteIndex, 0);
});

await check('monthly editorial indicator runs through the ride dates', () => {
  const december = [
    activity({ id: 'd1', title: 'Awal Desember', monthIndex: 11, day: 3, km: 12 }),
    activity({ id: 'd2', title: 'Tengah Desember', monthIndex: 11, day: 14, km: 30, elevation: 400 }),
    activity({ id: 'd3', title: 'Akhir Desember', monthIndex: 11, day: 27, km: 22 }),
  ];
  const monthPlan = buildYearVideoPlan(december, { kind: 'month', year: 2026, month: 12 });
  assert.equal(monthPlan.periodLabel, 'DES 2026');
  assert.equal(formatEditorialRunningDate(monthPlan, 0), '03 DES');
  assert.equal(formatEditorialRunningDate(monthPlan, 0.5), '15 DES');
  assert.equal(formatEditorialRunningDate(monthPlan, 1), '27 DES');
  assert.equal(formatEditorialRunningDate(monthPlan, -2), '03 DES', 'clamped low');
  assert.equal(formatEditorialRunningDate(monthPlan, 9), '27 DES', 'clamped high');

  // An empty month still runs across the calendar month.
  const emptyMonth = buildYearVideoPlan(december, { kind: 'month', year: 2027, month: 2 });
  assert.equal(formatEditorialRunningDate(emptyMonth, 0), '01 FEB');
  assert.equal(formatEditorialRunningDate(emptyMonth, 1), '28 FEB');

  // Longer windows keep the static month name in that corner.
  assert.equal(formatEditorialRunningDate(plan, 0.5), null);
  assert.equal(
    formatEditorialRunningDate(
      buildYearVideoPlan(dataset, { kind: 'half', year: 2026, half: 1 }),
      0.5,
    ),
    null,
  );
});

await rm(tempDir, { recursive: true, force: true });

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Year video plan tests FAILED' : 'Year video plan tests passed');
