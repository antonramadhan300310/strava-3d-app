#!/usr/bin/env node
/**
 * Regression test for the HUD speedometer on Live Record activities.
 *
 * The speed number and the arc gauge used to stay locked on one value for the
 * whole clip. Root causes covered here:
 *
 * - the save-time RDP pass deleted every fix on a straight road, so the stored
 *   geometry had two vertices ten minutes apart and therefore one constant
 *   speed; `cleanupRecordedPolyline` must now keep a vertex every few seconds,
 * - `attachTimestamps` must carry the *local* fix times onto a re-sampled shape,
 *   not spread the total duration uniformly from start to finish,
 * - `buildFlyoverTrackStats` must read the pace inside a 10–30 s clip window
 *   (time-based smoothing) instead of averaging minutes of riding,
 * - a track whose timestamps did not survive storage (`LineStringZ` column)
 *   must still animate, using a smooth slope-based estimate,
 * - the `track_times` mirror in the GeoJSON properties must restore the times on
 *   read.
 *
 * The real source modules run; only `fetch` is faked for the offline DEM path.
 *
 * Usage: node scripts/hud-speed.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const BASE_LAT = -6.9175;
const BASE_LNG = 107.6191;
const METERS_PER_DEG_LAT = 111320;
const METERS_PER_DEG_LNG = METERS_PER_DEG_LAT * Math.cos((BASE_LAT * Math.PI) / 180);
const T0 = Date.parse('2026-12-21T05:00:00Z');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-hud-speed-test-'));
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

for (const name of [
  'polyline',
  'recordingDuration',
  'metrics',
  'gpsFilter',
  'valhallaTurns',
  'valhalla',
  'flyoverStats',
  'hudTimeline',
  'userStorage',
  'weatherService',
  'hikeWaypoints',
  'activity',
]) {
  await transpile(name);
}

const importModule = (name) => import(path.join(tempDir, `${name}.mjs`));
const { cleanupRecordedPolyline, POLYLINE_CLEANUP_MAX_GAP_MS } = await importModule('gpsFilter');
const { attachTimestamps, enrichRecordedTrack } = await importModule('valhalla');
const { buildFlyoverTrackStats, flyoverStatsAtProgress } = await importModule('flyoverStats');
const { elapsedToProgress, clampHudTrimWindow } = await importModule('hudTimeline');
const { trackTimesOf } = await importModule('polyline');
const { toActivityRecord } = await importModule('activity');

/** A `[lng, lat, ele, time]` coordinate `north`/`east` metres from the base. */
function coordinate({ north = 0, east = 0, ele = 700, time = T0 }) {
  return [BASE_LNG + east / METERS_PER_DEG_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, ele, time];
}

function metersBetween(a, b) {
  const dx = (a[0] - b[0]) * METERS_PER_DEG_LNG;
  const dy = (a[1] - b[1]) * METERS_PER_DEG_LAT;
  return Math.hypot(dx, dy);
}

/** Constant-speed sections mimicking a Live Record: easy, fast, slow. */
const LIVE_PROFILE = [
  { seconds: 60, metersPerSecond: 3 },
  { seconds: 60, metersPerSecond: 9 },
  { seconds: 60, metersPerSecond: 1.5 },
];

/** A 1 Hz Live Record: a fix every second with gentle steering. */
function liveRecord(profile = LIVE_PROFILE) {
  const fixes = [];
  let north = 0;
  let east = 0;
  let time = T0;
  let step = 0;
  for (const section of profile) {
    for (let second = 0; second < section.seconds; second += 1) {
      fixes.push({
        lng: BASE_LNG + east / METERS_PER_DEG_LNG,
        lat: BASE_LAT + north / METERS_PER_DEG_LAT,
        ele: 700 + 15 * Math.sin(step / 40),
        time,
        accuracy: 6,
        speed: section.metersPerSecond,
      });
      const heading = 0.2 * Math.sin(step / 30);
      east += Math.cos(heading) * section.metersPerSecond;
      north += Math.sin(heading) * section.metersPerSecond;
      time += 1000;
      step += 1;
    }
  }
  return fixes;
}

const toTrack = (points) =>
  points.map((point) => [
    point.lng,
    point.lat,
    Number.isFinite(point.ele ?? NaN) ? point.ele : 0,
    point.time,
  ]);

/** Segment speeds (km/h) between consecutive vertices of a timed track. */
function segmentSpeeds(track) {
  const speeds = [];
  for (let index = 1; index < track.length; index += 1) {
    const seconds = (track[index][3] - track[index - 1][3]) / 1000;
    speeds.push(seconds > 0 ? (metersBetween(track[index], track[index - 1]) / seconds) * 3.6 : 0);
  }
  return speeds;
}

/** Speed of the table row whose elapsed time is closest to `seconds`. */
function speedAt(seconds, stats) {
  let best = stats.points[0];
  for (const point of stats.points) {
    if (Math.abs(point.elapsedSeconds - seconds) < Math.abs(best.elapsedSeconds - seconds)) {
      best = point;
    }
  }
  return best.speedKmh;
}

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
  await check('attachTimestamps keeps the local pace of the source fixes', () => {
    const source = toTrack(liveRecord());
    // A map-matched shape: fewer vertices, no altitude-only times of their own.
    const snapped = source
      .filter((_, index) => index % 5 === 0)
      .map(([lng, lat, ele]) => [lng, lat, ele]);

    const timed = attachTimestamps(snapped, source);
    assert.equal(timed.length, snapped.length);
    assert.ok(
      timed.every((point) => typeof point[3] === 'number'),
      'every snapped vertex needs a timestamp',
    );

    const speeds = segmentSpeeds(timed);
    const thirds = [0, 1, 2].map((third) => {
      const from = Math.floor((third * speeds.length) / 3);
      const to = Math.floor(((third + 1) * speeds.length) / 3);
      const slice = speeds.slice(from, to);
      return slice.reduce((sum, value) => sum + value, 0) / slice.length;
    });

    // 3 m/s → 10.8 km/h, 9 m/s → 32.4 km/h, 1.5 m/s → 5.4 km/h.
    assert.ok(Math.abs(thirds[0] - 10.8) < 2, `easy section ${thirds[0].toFixed(1)} km/h`);
    assert.ok(Math.abs(thirds[1] - 32.4) < 2, `fast section ${thirds[1].toFixed(1)} km/h`);
    assert.ok(Math.abs(thirds[2] - 5.4) < 1.5, `slow section ${thirds[2].toFixed(1)} km/h`);
    assert.ok(
      thirds[1] > thirds[0] * 2.5 && thirds[0] > thirds[2] * 1.5,
      'the local pace must survive, not become one uniform average',
    );
  });

  await check('the save-time cleanup keeps a vertex every few seconds', () => {
    const cleaned = cleanupRecordedPolyline(liveRecord());

    assert.ok(cleaned.length > 30, `cleanup kept only ${cleaned.length} of 180 fixes`);
    let worstGap = 0;
    const gaps = [];
    for (let index = 1; index < cleaned.length; index += 1) {
      gaps.push(cleaned[index].time - cleaned[index - 1].time);
      worstGap = Math.max(worstGap, cleaned[index].time - cleaned[index - 1].time);
    }
    if (process.env.DEBUG_GAPS) console.log(gaps.join(','));
    assert.ok(
      worstGap <= POLYLINE_CLEANUP_MAX_GAP_MS * 1.5,
      `worst time gap ${worstGap} ms is too long for a per-second speed`,
    );
  });

  await check('a real Live Record keeps a varied speed after clean + enrich', async () => {
    const cleaned = cleanupRecordedPolyline(liveRecord());
    const track = toTrack(cleaned);

    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    let enriched;
    try {
      enriched = await enrichRecordedTrack(track);
    } finally {
      globalThis.fetch = realFetch;
    }

    const stats = buildFlyoverTrackStats(enriched.coordinates, {
      fallbackDurationSeconds: 180,
    });
    assert.equal(stats.hasTimestamps, true, 'the saved track must keep its timestamps');

    const easy = speedAt(30, stats);
    const fast = speedAt(90, stats);
    const slow = speedAt(150, stats);
    assert.ok(fast > easy * 2 && easy > slow * 1.4, `easy ${easy}, fast ${fast}, slow ${slow}`);
    assert.ok(!Number.isNaN(fast) && fast < 60, `plausible speed ${fast}`);
  });

  await check('the HUD clip window reads the acceleration, not the whole ride', () => {
    const stats = buildFlyoverTrackStats(toTrack(liveRecord()));
    const trim = clampHudTrimWindow(50, 80, stats.totalDurationSeconds);

    const samples = [];
    for (let frame = 0; frame < 300; frame += 1) {
      const offset = (frame / 299) * trim.durationSeconds;
      const progress = elapsedToProgress(stats, trim.startSec + offset);
      samples.push(flyoverStatsAtProgress(stats, progress).speedKmh);
    }

    const min = Math.min(...samples);
    const max = Math.max(...samples);
    const distinct = new Set(samples.map((value) => value.toFixed(1))).size;
    assert.ok(max - min > 5, `a 30 s clip must move the gauge (${min.toFixed(1)}–${max.toFixed(1)})`);
    assert.ok(distinct > 10, `only ${distinct} distinct HUD speeds in the clip`);
  });

  await check('a track without timestamps animates with the grade', () => {
    // 200 m flat, 300 m at +8 %, 300 m at -8 %, 200 m flat.
    const coordinates = [];
    let north = 0;
    let ele = 700;
    let travelled = 0;
    coordinates.push(coordinate({ north, ele }));
    while (travelled < 1000) {
      const step = 10;
      if (travelled >= 200 && travelled < 500) ele += step * 0.08;
      else if (travelled >= 500 && travelled < 800) ele -= step * 0.08;
      travelled += step;
      north += step;
      coordinates.push(coordinate({ north, ele }));
    }

    const stats = buildFlyoverTrackStats(coordinates, {
      fallbackDurationSeconds: 300,
      fallbackAverageSpeedKmh: 12,
    });
    assert.equal(stats.hasTimestamps, false);

    const speeds = stats.points.map((point) => point.speedKmh);
    assert.ok(speeds.every((value) => Number.isFinite(value) && value > 0), 'no NaN/zero speeds');
    assert.ok(Math.max(...speeds) < 25, `clamped speed ${Math.max(...speeds)}`);

    const flat = speeds[15];
    const climb = speeds[35];
    const descent = speeds[65];
    assert.ok(climb < flat * 0.95, `climb ${climb} must be slower than flat ${flat}`);
    assert.ok(descent > flat * 1.05, `descent ${descent} must be faster than flat ${flat}`);

    const average = speeds.reduce((sum, value) => sum + value, 0) / speeds.length;
    assert.ok(Math.abs(average - 12) < 1.2, `mean ${average.toFixed(2)} should stay near 12 km/h`);

    let worstStep = 0;
    for (let index = 1; index < speeds.length; index += 1) {
      worstStep = Math.max(worstStep, Math.abs(speeds[index] - speeds[index - 1]));
    }
    assert.ok(worstStep < 2, `grade estimate must stay smooth, jumped ${worstStep.toFixed(2)}`);
  });

  await check('track_times in the GeoJSON properties restore the pace after reload', () => {
    const live = toTrack(liveRecord());
    const times = trackTimesOf(live);
    assert.ok(Array.isArray(times) && times.length === live.length);

    const row = {
      id: 7,
      user_id: 'user-1',
      title: 'Rekaman',
      activity_type: 'cycling',
      is_planned_route: false,
      distance_meters: 810,
      elevation_gain: 20,
      duration_seconds: 180,
      geojson: {
        type: 'Feature',
        properties: { track_times: times },
        // A `geometry(LineStringZ, …)` column returns three ordinates only.
        geometry: {
          type: 'LineString',
          coordinates: live.map(([lng, lat, ele]) => [lng, lat, ele]),
        },
      },
      created_at: '2026-12-21T05:00:00Z',
    };

    const record = toActivityRecord(row);
    assert.ok(record, 'the row must still parse');
    assert.equal(record.coordinates[2][3], times[2], 'the mirror restores the fourth ordinate');

    const stats = buildFlyoverTrackStats(record.coordinates, { fallbackDurationSeconds: 180 });
    assert.equal(stats.hasTimestamps, true);
    assert.ok(speedAt(90, stats) > speedAt(30, stats) * 2, 'restored times keep the pace');

    // A mismatched mirror is ignored instead of inventing a speed curve.
    const broken = toActivityRecord({
      ...row,
      geojson: { ...row.geojson, properties: { track_times: times.slice(0, 10) } },
    });
    assert.ok(broken);
    assert.equal(broken.coordinates[0][3], undefined);
  });

  await check('a stored 0 m gain is repaired from a climbing geometry', () => {
    const climb = Array.from({ length: 5 }, (_, index) => [
      BASE_LNG,
      BASE_LAT + (index * 10) / METERS_PER_DEG_LAT,
      700 + index * 15,
    ]);
    const row = {
      id: 9,
      user_id: 'user-1',
      title: 'Rekaman lama',
      activity_type: 'cycling',
      is_planned_route: false,
      distance_meters: 40,
      elevation_gain: 0,
      duration_seconds: 60,
      geojson: {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: climb },
      },
      created_at: '2026-12-21T05:00:00Z',
    };

    const repaired = toActivityRecord(row);
    assert.ok(repaired);
    assert.equal(repaired.elevationGain, 60);
    assert.equal(repaired.elevationSource, null);

    const flat = toActivityRecord({
      ...row,
      geojson: {
        ...row.geojson,
        geometry: {
          type: 'LineString',
          coordinates: climb.map(([lng, lat]) => [lng, lat, 700]),
        },
      },
    });
    assert.ok(flat);
    assert.equal(flat.elevationGain, 0);

    // A row that says the DEM was unavailable had its Z column filled, so the
    // geometry cannot be trusted to invent a climb.
    const unavailable = toActivityRecord({
      ...row,
      geojson: { ...row.geojson, properties: { elevation_source: 'unavailable' } },
    });
    assert.ok(unavailable);
    assert.equal(unavailable.elevationGain, 0);
    assert.equal(unavailable.elevationSource, 'unavailable');

    const kept = toActivityRecord({ ...row, elevation_gain: 120 });
    assert.ok(kept);
    assert.equal(kept.elevationGain, 120);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'HUD speed tests FAILED' : 'HUD speed tests passed');
