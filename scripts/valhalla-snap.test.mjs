#!/usr/bin/env node
/**
 * Regression test for the map-matching deviation guard in `src/lib/valhalla.ts`.
 *
 * A flyover (or an off-road trail) keeps a route length close to the recorded
 * track even when Valhalla sends it onto the street below, so the length-ratio
 * check alone cannot reject it. These tests prove that:
 * - a matched shape that drifts more than 20 m on average is rejected even when
 *   its length ratio is ~1.0,
 * - a single matched point more than 50 m off the trace is rejected too,
 * - a close match is still accepted,
 * - the recorded track is returned untouched whenever the guard or the network
 *   says no,
 * - `enrichRecordedTrack` only touches elevations/timestamps, never geometry.
 *
 * The real source modules run; only the HTTP boundary (`fetch`) is faked.
 *
 * Usage: node scripts/valhalla-snap.test.mjs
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
const T0 = Date.parse('2026-12-10T05:00:00Z');

/** A `[lng, lat, ele, time]` point `north`/`east` metres from the base point. */
function tracePoint({ north = 0, east = 0, ele = 700, time = T0 }) {
  return [BASE_LNG + east / METERS_PER_DEG_LNG, BASE_LAT + north / METERS_PER_DEG_LAT, ele, time];
}

/** A straight 400 m trace with a fix every 10 m. */
function straightTrace(count = 41) {
  return Array.from({ length: count }, (_, index) =>
    tracePoint({ north: index * 10, time: T0 + index * 2000 }),
  );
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

const traceRouteReply = (shape) => async (url) => {
  if (String(url).endsWith('/trace_route')) {
    return jsonResponse({
      trip: { summary: { length: 0.4, time: 60 }, legs: [{ shape: encodePolyline(shape) }] },
    });
  }
  if (String(url).endsWith('/height')) {
    return jsonResponse({ range_height: shape.map((_, index) => [index * 10, 700 + index]) });
  }
  throw new Error(`unexpected request ${url}`);
};

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-valhalla-test-'));
// The transpiled copy lives in /tmp, where a bare package specifier cannot be
// resolved; pin the dependency to the copy installed in this repository.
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
await transpile('recordingDuration');
await transpile('hikeWaypoints');
await transpile('userStorage');
await transpile('offlineActivityQueue');

// The queue persists through `window.localStorage`, which Node does not have.
const memoryStorage = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (memoryStorage.has(key) ? memoryStorage.get(key) : null),
    setItem: (key, value) => memoryStorage.set(key, String(value)),
    removeItem: (key) => memoryStorage.delete(key),
  },
};

// Only the database boundary is replaced: the queue, the elevation maths and
// the enrichment request all run for real.
const supabaseStub = path.join(tempDir, 'supabase.mjs');
await writeFile(
  supabaseStub,
  [
    'export const savedActivities = [];',
    'export async function saveRecordedActivity(activity) { savedActivities.push(activity); }',
  ].join('\n'),
);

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
    MAX_SNAP_MEAN_DEVIATION_METERS,
    MAX_SNAP_MAX_DEVIATION_METERS,
    measureTrackDeviation,
    snapRouteToRoad,
    enrichRecordedTrack,
    calculateElevationGain,
  } = await import(pathToFileURL(path.join(tempDir, 'valhalla.mjs')).href);

  const original = straightTrace();

  await check('deviation guard thresholds are 20 m mean / 50 m max', () => {
    assert.equal(MAX_SNAP_MEAN_DEVIATION_METERS, 20);
    assert.equal(MAX_SNAP_MAX_DEVIATION_METERS, 50);
  });

  await check('measureTrackDeviation reports mean and max distance', () => {
    const parallel = original.map((_, index) => tracePoint({ north: index * 10, east: 30 }));
    const deviation = measureTrackDeviation(original, parallel);
    assert.ok(Math.abs(deviation.meanMeters - 30) < 0.5, `mean ${deviation.meanMeters}`);
    assert.ok(Math.abs(deviation.maxMeters - 30) < 0.5, `max ${deviation.maxMeters}`);
  });

  await check('a length-preserving detour is rejected by the mean guard', async () => {
    // Same start and finish, but the middle is pushed 30 m sideways: the length
    // ratio stays ~1.06 while the average deviation is ~27 m.
    const detour = [
      tracePoint({ north: 0 }),
      ...Array.from({ length: 19 }, (_, index) =>
        tracePoint({ north: (index + 1) * 10, east: 30 }),
      ),
      tracePoint({ north: 400 }),
    ];

    await withFetch(traceRouteReply(detour), async () => {
      const result = await snapRouteToRoad(original, 'cycling');
      assert.equal(result.snapped, false);
      assert.deepEqual(result.coordinates, original);
    });
  });

  await check('a single far point is rejected by the max guard', async () => {
    // Everything matches except one point 80 m off: the mean stays under 20 m,
    // so only the maximum threshold can reject this match.
    const withSpike = original.map((point, index) =>
      index === 10 ? tracePoint({ north: 100, east: 80 }) : point,
    );

    const deviation = measureTrackDeviation(original, withSpike);
    assert.ok(deviation.meanMeters < MAX_SNAP_MEAN_DEVIATION_METERS, `mean ${deviation.meanMeters}`);
    assert.ok(deviation.maxMeters > MAX_SNAP_MAX_DEVIATION_METERS, `max ${deviation.maxMeters}`);

    await withFetch(traceRouteReply(withSpike), async () => {
      const result = await snapRouteToRoad(original, 'cycling');
      assert.equal(result.snapped, false);
      assert.deepEqual(result.coordinates, original);
    });
  });

  await check('a close match is accepted and keeps its timestamps', async () => {
    const close = original.map((_, index) => tracePoint({ north: index * 10, east: 4 }));

    await withFetch(traceRouteReply(close), async () => {
      const result = await snapRouteToRoad(original, 'cycling');
      assert.equal(result.snapped, true);
      assert.equal(result.usedGpsAltitude, false);
      assert.equal(result.coordinates.length, close.length);
      assert.ok(Math.abs(result.coordinates[0][0] - close[0][0]) < 1e-6);
      assert.ok(result.coordinates.every((point) => Number.isFinite(point[3])));
    });
  });

  await check('a failed request keeps the original track', async () => {
    const failing = async () => {
      throw new Error('offline');
    };
    await withFetch(failing, async () => {
      const result = await snapRouteToRoad(original, 'cycling');
      assert.equal(result.snapped, false);
      assert.deepEqual(result.coordinates, original);
    });
  });

  await check('enrichRecordedTrack only changes elevation, never geometry', async () => {
    await withFetch(
      async (url) => {
        assert.ok(String(url).endsWith('/height'));
        return jsonResponse({
          range_height: original.map((_, index) => [index * 10, 720 + index]),
        });
      },
      async () => {
        const result = await enrichRecordedTrack(original);
        assert.equal(result.usedGpsAltitude, false);
        assert.equal(result.coordinates.length, original.length);
        result.coordinates.forEach((point, index) => {
          assert.ok(Math.abs(point[0] - original[index][0]) < 1e-12);
          assert.ok(Math.abs(point[1] - original[index][1]) < 1e-12);
          assert.equal(point[2], 720 + index);
          assert.ok(Math.abs(point[3] - original[index][3]) < 0.5);
        });
      },
    );
  });

  await check('enrichRecordedTrack falls back to GPS altitudes offline', async () => {
    const failing = async () => {
      throw new Error('offline');
    };
    await withFetch(failing, async () => {
      const result = await enrichRecordedTrack(original);
      assert.equal(result.usedGpsAltitude, true);
      assert.equal(result.elevationSource, 'gps');
      assert.deepEqual(
        result.coordinates.map((point) => point.slice(0, 3)),
        original.map((point) => point.slice(0, 3)),
      );
    });
  });

  await check('a single known altitude yields 0 m and never becomes sea level', async () => {
    const failing = async () => {
      throw new Error('offline');
    };
    const partial = [
      tracePoint({ north: 0, ele: 701 }),
      tracePoint({ north: 10, ele: null }),
      tracePoint({ north: 20, ele: null }),
    ];

    assert.equal(calculateElevationGain([[0, 0, 701], [0, 0, null], [0, 0, null]]), 0);

    await withFetch(failing, async () => {
      const result = await enrichRecordedTrack(partial);
      assert.equal(result.elevationSource, 'unavailable');
      assert.equal(result.elevationGainMeters, 0);
      // The unknown tail is carried from the only known fix, not written as 0.
      assert.deepEqual(result.coordinates.map((point) => point[2]), [701, 701, 701]);
    });
  });

  await check('an empty range_height keeps the GPS altitudes', async () => {
    const gps = [
      tracePoint({ north: 0, ele: 700 }),
      tracePoint({ north: 10, ele: 720 }),
      tracePoint({ north: 20, ele: null }),
    ];

    await withFetch(
      async (url) => {
        assert.ok(String(url).endsWith('/height'));
        return jsonResponse({ range_height: [] });
      },
      async () => {
        const result = await enrichRecordedTrack(gps);
        assert.equal(result.elevationSource, 'gps');
        assert.deepEqual(result.coordinates.map((point) => point[2]), [700, 720, 720]);
        assert.equal(result.elevationGainMeters, 20);
      },
    );
  });

  await check('a partial range_height does not repeat the last height', async () => {
    // GPS altitudes stay distinct from the DEM's last sample, so a tail that
    // repeats 710 m can only come from the old clamp-to-last bug.
    const trace = [700, 710, 900, 910, 920].map((ele, index) =>
      tracePoint({ north: index * 10, ele }),
    );

    await withFetch(
      async () =>
        jsonResponse({
          range_height: [
            [0, 700],
            [10, 710],
          ],
        }),
      async () => {
        const result = await enrichRecordedTrack(trace);
        assert.equal(result.elevationSource, 'gps');
        assert.deepEqual(
          result.coordinates.map((point) => point[2]),
          [700, 710, 900, 910, 920],
        );
      },
    );
  });

  await check('non-finite height samples fall back to GPS for the rest', async () => {
    const trace = [700, 710, 900, 910].map((ele, index) =>
      tracePoint({ north: index * 10, ele }),
    );

    await withFetch(
      async () =>
        jsonResponse({
          range_height: [
            [0, 700],
            [10, Number.NaN],
          ],
        }),
      async () => {
        const result = await enrichRecordedTrack(trace);
        assert.equal(result.elevationSource, 'gps');
        assert.deepEqual(result.coordinates.map((point) => point[2]), [700, 710, 900, 910]);
      },
    );
  });

  await check('a constant DEM profile adds no climb', async () => {
    const trace = straightTrace(5);
    await withFetch(
      async () =>
        jsonResponse({ range_height: trace.map((_, index) => [index * 10, 700]) }),
      async () => {
        const result = await enrichRecordedTrack(trace);
        assert.equal(result.elevationSource, 'dem');
        assert.equal(result.elevationGainMeters, 0);
        assert.ok(result.coordinates.every((point) => point[2] === 700));
      },
    );
  });

  await check('a queued 0 m recording is re-enriched before upload', async () => {
    const { enqueueOfflineActivity, flushOfflineActivityQueue } = await import(
      pathToFileURL(path.join(tempDir, 'offlineActivityQueue.mjs')).href
    );
    const { savedActivities } = await import(pathToFileURL(supabaseStub).href);

    enqueueOfflineActivity('queue-user', {
      title: 'Rekaman offline',
      activityType: 'cycling',
      distanceMeters: 30,
      elevationGain: 0,
      elevationSource: 'unavailable',
      durationSeconds: 60,
      coordinates: [
        tracePoint({ north: 0, ele: 700 }),
        tracePoint({ north: 10, ele: 700 }),
        tracePoint({ north: 20, ele: null }),
      ],
      weather: null,
      rpe: null,
      waypoints: [],
      gearId: null,
    });

    await withFetch(
      async () =>
        jsonResponse({
          range_height: [
            [0, 700],
            [10, 710],
            [20, 720],
          ],
        }),
      async () => {
        assert.equal(await flushOfflineActivityQueue('queue-user'), 1);
      },
    );

    assert.equal(savedActivities.length, 1);
    assert.equal(savedActivities[0].elevationGain, 20);
    assert.equal(savedActivities[0].elevationSource, 'dem');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(`\n${results.length} checks`);
