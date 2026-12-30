#!/usr/bin/env node
/**
 * Regression test for the recording pipeline in `src/lib/gpsFilter.ts`:
 *
 * - the accuracy gate drops only fixes worse than 100 m, so a jacket-pocket fix
 *   is still recorded (same limit as the native service),
 * - a buffered fix replayed after a newer live fix is backfilled at its
 *   chronological position instead of being rejected as stale,
 * - a coordinate spike is rejected for the sport's plausible top speed only
 *   across a short interval,
 * - a valid fix after a signal gap longer than 15 s is accepted untouched as
 *   the new reference instead of being blocked,
 * - light EMA smoothing calms the jitter without cutting a sharp corner,
 * - the elevation gain ignores altitude noise through a deadband,
 * - auto-pause pauses after five seconds below the sport threshold and resumes
 *   on its own once the athlete moves again.
 *
 * Only the real source modules are exercised; nothing is mocked.
 *
 * Usage: node scripts/gps-filter.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { distance as turfDistance } from '@turf/turf';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const BASE_LAT = -6.9175;
const BASE_LNG = 107.6191;
const METERS_PER_DEG_LAT = 111320;
const METERS_PER_DEG_LNG = METERS_PER_DEG_LAT * Math.cos((BASE_LAT * Math.PI) / 180);
const T0 = Date.parse('2026-11-27T05:00:00Z');

/** A fix `north`/`east` metres away from the base point. */
function fixAt({ north = 0, east = 0, accuracy = 5, altitude = null, speed = null, time }) {
  return {
    lat: BASE_LAT + north / METERS_PER_DEG_LAT,
    lng: BASE_LNG + east / METERS_PER_DEG_LNG,
    accuracy,
    altitude,
    speed,
    time,
  };
}

const eastMeters = (point) => Math.abs((point.lng - BASE_LNG) * METERS_PER_DEG_LNG);

/** An `AcceptedPoint` as the filter emits it, used by the cleanup tests. */
function pointAt({ north = 0, east = 0, time, ele = null }) {
  return {
    lat: BASE_LAT + north / METERS_PER_DEG_LAT,
    lng: BASE_LNG + east / METERS_PER_DEG_LNG,
    ele,
    time,
    accuracy: 5,
    speed: null,
  };
}

function pathLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += turfDistance(
      [points[i - 1].lng, points[i - 1].lat],
      [points[i].lng, points[i].lat],
      { units: 'meters' },
    );
  }
  return total;
}

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-gps-test-'));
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

await transpile('metrics');
await transpile('gpsFilter');
await transpile('recordingClock');
await transpile('nativeBufferReplay');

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
    GPS_ACCURACY_LIMIT_METERS,
    GPS_SPIKE_MAX_GAP_SECONDS,
    AUTO_PAUSE_HOLD_MS,
    autoPauseSpeedKmh,
    spikeSpeedLimitKmh,
    smoothingAlpha,
    smoothedElevationGain,
    cleanupRecordedPolyline,
    createGpsFilter,
    createAutoPauseTracker,
    trackGapWarning,
    isFixBeforeSessionStart,
    dropColdStartOutlier,
    RECORDING_START_TOLERANCE_MS,
    COLD_START_JUMP_MIN_METERS,
    COLD_START_JUMP_MIN_KMH,
  } = await import(pathToFileURL(path.join(tempDir, 'gpsFilter.mjs')).href);

  const { createRecordingClock } = await import(
    pathToFileURL(path.join(tempDir, 'recordingClock.mjs')).href
  );

  const { replayNativeFixBatch } = await import(
    pathToFileURL(path.join(tempDir, 'nativeBufferReplay.mjs')).href
  );

  await check('accuracy gate drops only fixes worse than 100 m', () => {
    assert.equal(GPS_ACCURACY_LIMIT_METERS, 100);

    const filter = createGpsFilter('cycling');
    const cell = filter.push(fixAt({ accuracy: 110, time: T0 }));
    assert.equal(cell.accepted, false);
    assert.equal(cell.reason, 'accuracy');

    // A 41 m fix from inside a jacket pocket is still usable.
    const pocket = filter.push(fixAt({ north: 5, accuracy: 41, time: T0 + 1000 }));
    assert.equal(pocket.accepted, true);
    assert.equal(pocket.reason, null);

    const satellite = filter.push(fixAt({ north: 10, accuracy: 8, time: T0 + 2000 }));
    assert.equal(satellite.accepted, true);
    assert.equal(satellite.reason, null);
    assert.equal(filter.points.length, 2);
  });

  await check('a teleported fix is rejected as a spike', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));

    // 40 m in one second is 144 km/h: a spike, not a ride.
    const spike = filter.push(fixAt({ north: 40, time: T0 + 1000 }));
    assert.equal(spike.accepted, false);
    assert.equal(spike.reason, 'spike');

    // 10 m in one second is 36 km/h: normal cycling.
    const ride = filter.push(fixAt({ north: 10, time: T0 + 2000 }));
    assert.equal(ride.accepted, true);
  });

  await check('spike limits follow the sport', () => {
    assert.equal(spikeSpeedLimitKmh('cycling'), 90);
    assert.equal(spikeSpeedLimitKmh('run'), 35);

    const runner = createGpsFilter('run');
    runner.push(fixAt({ time: T0 }));
    // 15 m in one second is 54 km/h, far above a run.
    const sprint = runner.push(fixAt({ north: 15, time: T0 + 1000 }));
    assert.equal(sprint.reason, 'spike');

    // 5 m in one second is 18 km/h: a fast downhill run.
    const jog = runner.push(fixAt({ north: 5, time: T0 + 2000 }));
    assert.equal(jog.accepted, true);
  });

  await check('a cell-tower fix does not poison the next speed reading', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));

    // 300 m away with a 120 m uncertainty: dropped without becoming the
    // reference for the next speed reading.
    assert.equal(filter.push(fixAt({ north: 300, accuracy: 120, time: T0 + 1000 })).reason, 'accuracy');

    const back = filter.push(fixAt({ north: 10, time: T0 + 2000 }));
    assert.equal(back.accepted, true);
    assert.ok(back.speedKmh < 40, `speed ${back.speedKmh} km/h must stay near the ride`);
  });

  await check('consecutive fixes while standing still are never blocked', () => {
    const filter = createGpsFilter('run');
    filter.push(fixAt({ time: T0 }));

    for (let i = 1; i <= 5; i += 1) {
      const drift = filter.push(fixAt({ north: 0.4 * (i % 2), time: T0 + i * 1000 }));
      assert.equal(drift.accepted, true);
      assert.equal(drift.reason, null);
    }
    assert.equal(filter.points.length, 6);

    // The post-recording cleanup still removes the stationary zig-zag.
    const cleaned = cleanupRecordedPolyline(filter.points);
    assert.ok(cleaned.length <= 2, `cleanup kept ${cleaned.length} stationary points`);
  });

  await check('a repeated or backwards timestamp is dropped', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));
    assert.equal(filter.push(fixAt({ north: 8, time: T0 })).reason, 'stale');
    assert.equal(filter.push(fixAt({ north: 8, time: T0 - 500 })).reason, 'stale');
  });

  await check('smoothing calms the jitter of a straight line', () => {
    const filter = createGpsFilter('run');
    const raw = [fixAt({ north: 0, time: T0 })];
    filter.push(raw[0]);

    for (let i = 1; i <= 10; i += 1) {
      const fix = fixAt({ north: i * 4, east: i % 2 === 0 ? 1.6 : -1.6, time: T0 + i * 1000 });
      raw.push(fix);
      assert.equal(filter.push(fix).accepted, true);
    }

    const smoothedLateral = Math.max(...filter.points.map(eastMeters));
    const rawLateral = Math.max(...raw.map(eastMeters));
    assert.ok(
      smoothedLateral < rawLateral * 0.7,
      `smoothed ${smoothedLateral.toFixed(2)} m should be well under raw ${rawLateral.toFixed(2)} m`,
    );
    assert.ok(smoothedLateral > 0, 'the smoothing should not flatten the line into a single axis');

    const smoothedLength = pathLength(filter.points);
    assert.ok(
      smoothedLength <= pathLength(raw) + 0.5,
      `smoothed ${smoothedLength.toFixed(1)} m must not be longer than raw ${pathLength(raw).toFixed(1)} m`,
    );
  });

  await check('a sharp corner is followed instead of being cut', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));
    for (let i = 1; i <= 5; i += 1) {
      filter.push(fixAt({ north: i * 10, time: T0 + i * 1000 }));
    }

    // 36 km/h up the road, then a 90° turn onto the cross street.
    const turn = fixAt({ north: 60, east: 10, time: T0 + 6000 });
    const result = filter.push(turn);
    assert.equal(result.accepted, true);

    const covered = turfDistance(
      [result.point.lng, result.point.lat],
      [turn.lng, turn.lat],
      { units: 'meters' },
    );
    assert.ok(covered < 14.2 * 0.25, `the corner was cut by ${covered.toFixed(1)} m`);
  });

  await check('smoothing weight grows with the offset from the last fix', () => {
    assert.ok(smoothingAlpha(1, 5) < smoothingAlpha(10, 5));
    assert.ok(smoothingAlpha(10, 5) <= smoothingAlpha(60, 5));
    assert.ok(smoothingAlpha(0, 0) > 0 && smoothingAlpha(0, 0) < 0.75);
    assert.ok(
      smoothingAlpha(0, 5) > smoothingAlpha(0, 45),
      'a clean satellite fix must be trusted more than a pocket fix',
    );
  });

  await check('elevation noise on a flat road adds no climb', () => {
    const flat = [100, 101, 99.5, 100.5, 99.8, 100.2, 100.1, 99.9, 100.4, 99.6];
    assert.equal(smoothedElevationGain(flat), 0);
  });

  await check('a single valid altitude yields 0 m of gain', () => {
    assert.equal(smoothedElevationGain([700]), 0);
    assert.equal(smoothedElevationGain([700, null, null]), 0);
    assert.equal(smoothedElevationGain([null, null, null]), 0);
  });

  await check('null altitudes are skipped, not read as sea level', () => {
    // A mixed GPS series behaves exactly like the same series with the missing
    // fixes removed: no sea-level cliff is invented and no real climb is lost.
    const complete = smoothedElevationGain([700, 730, 760]);
    const mixed = smoothedElevationGain([700, null, 730, null, null, 760]);
    assert.equal(mixed, complete);
    assert.ok(mixed > 0, `mixed gain ${mixed} should keep the climb`);
  });

  await check('a recorded track with missing altitudes keeps the GPS fallback gain', () => {
    const filter = createGpsFilter('hike');
    for (let i = 0; i <= 20; i += 1) {
      filter.push(
        fixAt({
          north: i * 5,
          altitude: i % 3 === 0 ? 500 + i * 2 : null,
          time: T0 + i * 1000,
        }),
      );
    }
    const gain = filter.elevationGainMeters;
    assert.ok(gain >= 20 && gain <= 42, `filter gain ${gain} should stay near the 40 m climb`);
  });

  await check('a real climb is still counted through the deadband', () => {
    const climb = Array.from({ length: 51 }, (_, index) => 100 + index);
    const gain = smoothedElevationGain(climb);
    assert.ok(gain >= 45 && gain <= 51, `climb gain ${gain} should be close to 50 m`);

    const noisyClimb = Array.from(
      { length: 41 },
      (_, index) => 100 + index * 0.5 + (index % 2 === 0 ? 3 : -3),
    );
    const noisyGain = smoothedElevationGain(noisyClimb);
    assert.ok(
      noisyGain >= 12 && noisyGain <= 22,
      `noisy 20 m climb gain ${noisyGain} should stay near 20 m`,
    );
  });

  await check('the recorded elevation gain uses the smoothed sum', () => {
    const filter = createGpsFilter('hike');
    for (let i = 0; i <= 20; i += 1) {
      filter.push(
        fixAt({
          north: i * 5,
          altitude: 500 + i * 2 + (i % 2 === 0 ? 1.5 : -1.5),
          time: T0 + i * 1000,
        }),
      );
    }
    const gain = filter.elevationGainMeters;
    assert.ok(gain >= 30 && gain <= 42, `filter gain ${gain} should be close to 40 m`);
  });

  await check('auto-pause thresholds match the sport', () => {
    assert.equal(autoPauseSpeedKmh('cycling'), 2.5);
    assert.equal(autoPauseSpeedKmh('run'), 1.5);
    assert.equal(autoPauseSpeedKmh('walking'), 1.5);
    assert.equal(AUTO_PAUSE_HOLD_MS, 5000);
  });

  await check('auto-pause triggers after five seconds below the threshold', () => {
    const tracker = createAutoPauseTracker('cycling');
    assert.equal(tracker.update(18, T0).state, 'moving');
    assert.equal(tracker.update(0.8, T0 + 1000).state, 'holding');
    assert.equal(tracker.update(0.8, T0 + 4000).paused, false);

    const paused = tracker.update(0.8, T0 + 6000);
    assert.equal(paused.paused, true);
    assert.equal(paused.changed, true);
    assert.equal(tracker.paused, true);
  });

  await check('auto-pause resumes once the speed passes the resume threshold', () => {
    const tracker = createAutoPauseTracker('cycling');
    tracker.update(0.5, T0);
    assert.equal(tracker.update(0.5, T0 + 5000).paused, true);

    // 2.0 km/h is still inside the hysteresis band, so the pause holds.
    assert.equal(tracker.update(2.0, T0 + 6000).paused, true);
    assert.equal(tracker.update(3.0, T0 + 7000).paused, true);

    const resumed = tracker.update(3.6, T0 + 8000);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.changed, true);
    assert.equal(tracker.state, 'moving');
  });

  await check('a short burst above the threshold resets the hold timer', () => {
    const tracker = createAutoPauseTracker('run');
    assert.equal(tracker.update(0.5, T0).state, 'holding');
    assert.equal(tracker.update(5, T0 + 1000).state, 'moving');
    assert.equal(tracker.update(0.5, T0 + 2000).state, 'holding');
    assert.equal(tracker.update(0.5, T0 + 6500).paused, false);
    assert.equal(tracker.update(0.5, T0 + 7000).paused, true);
  });

  await check('a stationary session pauses and the drift is cleaned at save', () => {
    const filter = createGpsFilter('run');
    const tracker = createAutoPauseTracker('run');

    filter.push(fixAt({ time: T0, speed: 0 }));
    let pausedAt = null;

    for (let i = 1; i <= 8; i += 1) {
      const time = T0 + i * 1000;
      const result = filter.push(fixAt({ north: 0.2 * (i % 2), speed: 0.1, time }));
      assert.equal(result.accepted, true, 'consecutive drift fixes are never blocked');
      const update = tracker.update(result.speedKmh, time);
      if (update.paused && pausedAt === null) pausedAt = time;
    }

    assert.equal(pausedAt, T0 + 6000);
    assert.equal(filter.points.length, 9);

    const cleaned = cleanupRecordedPolyline(filter.points);
    assert.ok(cleaned.length <= 2, `cleanup kept ${cleaned.length} stationary points`);
  });

  await check('movement after an auto-pause resumes the session', () => {
    const filter = createGpsFilter('cycling');
    const tracker = createAutoPauseTracker('cycling');

    filter.push(fixAt({ time: T0, speed: 0 }));
    assert.equal(tracker.update(0, T0 + 1000).state, 'holding');
    assert.equal(tracker.update(0, T0 + 6000).paused, true);

    // The athlete starts pedalling again; the next fixes carry real speed.
    let resumed = false;
    for (let i = 7; i <= 10; i += 1) {
      const time = T0 + i * 1000;
      const result = filter.push(fixAt({ north: (i - 6) * 6, speed: 6, time }));
      const update = tracker.update(result.speedKmh, time);
      if (!update.paused) resumed = true;
    }

    assert.equal(resumed, true);
    assert.ok(filter.points.length >= 2, 'the moving fixes are recorded again');
  });

  await check('the accuracy gate accepts every fix up to 100 m', () => {
    const filter = createGpsFilter('cycling');
    // There is no stricter initial lock: a 35 m fix anchors the track.
    assert.equal(filter.push(fixAt({ time: T0, accuracy: 35 })).accepted, true);
    assert.equal(filter.push(fixAt({ north: 10, accuracy: 6, time: T0 + 1000 })).accepted, true);

    // Riding at 36 km/h with the phone inside a jacket pocket: 50–85 m fixes
    // are exactly the ones that used to leave a hole in the track.
    const pocket = filter.push(fixAt({ north: 20, accuracy: 68, time: T0 + 2000 }));
    assert.equal(pocket.accepted, true);
    assert.equal(pocket.reason, null);

    const edge = filter.push(fixAt({ north: 30, accuracy: 100, time: T0 + 3000 }));
    assert.equal(edge.accepted, true);

    // A cell-tower position is still refused.
    const cell = filter.push(fixAt({ north: 40, accuracy: 101, time: T0 + 4000 }));
    assert.equal(cell.accepted, false);
    assert.equal(cell.reason, 'accuracy');
  });

  await check('a poor accuracy fix is smoothed harder than a good one', () => {
    assert.ok(
      smoothingAlpha(10, 40) < smoothingAlpha(10, 5),
      'a 40 m fix must get a smaller weight than a 5 m fix at the same offset',
    );
  });

  await check('a sideways jitter is no longer rejected as a lateral spike', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));
    for (let i = 1; i <= 5; i += 1) {
      filter.push(fixAt({ north: i * 10, time: T0 + i * 1000 }));
    }

    // 20 m sideways in one second at 36 km/h: 74 km/h implied, below the
    // cycling spike limit, so the fix is kept instead of locking the track.
    const side = filter.push(fixAt({ north: 55, east: 20, time: T0 + 6000 }));
    assert.equal(side.accepted, true);
    assert.equal(side.reason, null);

    const next = filter.push(fixAt({ north: 60, east: 21, time: T0 + 7000 }));
    assert.equal(next.accepted, true);
  });

  await check('a valid fix after a >15 s gap becomes the new reference', () => {
    assert.equal(GPS_SPIKE_MAX_GAP_SECONDS, 15);

    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 }));

    // 600 m in 10 s is 216 km/h: a spike inside the short window.
    const spike = filter.push(fixAt({ north: 600, time: T0 + 10000 }));
    assert.equal(spike.accepted, false);
    assert.equal(spike.reason, 'spike');

    // The same jump after a 20 s signal gap is a lost lock, not a teleport.
    const target = fixAt({ north: 600, time: T0 + 20000 });
    const afterGap = filter.push(target);
    assert.equal(afterGap.accepted, true);
    assert.equal(afterGap.reason, null);

    // Accepted untouched: no EMA pull back toward the pre-gap point.
    const gapOffset = turfDistance(
      [afterGap.point.lng, afterGap.point.lat],
      [target.lng, target.lat],
      { units: 'meters' },
    );
    assert.ok(
      gapOffset < 0.5,
      `the gap fix was smoothed ${gapOffset.toFixed(2)} m away from the measurement`,
    );

    // Recording continues normally, with no consecutive lock-out.
    const next = filter.push(fixAt({ north: 610, time: T0 + 21000 }));
    assert.equal(next.accepted, true);
    assert.equal(next.reason, null);
    assert.equal(filter.points.length, 3);
  });

  await check('auto-pause resumes by itself when Android reports speed null', () => {
    const filter = createGpsFilter('cycling');
    const tracker = createAutoPauseTracker('cycling');
    // Mirrors the recorder: the unsmoothed speed drives the state machine.
    const feed = (fix) => {
      const result = filter.push(fix);
      return tracker.update(result.instantSpeedKmh ?? result.speedKmh, fix.time);
    };

    let time = T0;
    for (let i = 0; i <= 4; i += 1) {
      feed(fixAt({ north: i * 8, speed: null, time }));
      time += 1000;
    }
    assert.equal(tracker.paused, false, 'moving with speed null must not pause');

    // Stopped: the fixes do not move and still report no speed at all.
    let pausedAt = null;
    for (let i = 0; i < 6; i += 1) {
      const update = feed(fixAt({ north: 32, speed: null, time }));
      if (update.paused && pausedAt === null) pausedAt = time;
      time += 1000;
    }
    assert.equal(pausedAt, T0 + 10000, 'auto-pause after five stationary seconds');

    // Moving again, still without a reported speed: the net displacement has
    // to resume the session with no manual tap.
    let resumed = false;
    for (let i = 1; i <= 4; i += 1) {
      const update = feed(fixAt({ north: 32 + i * 8, speed: null, time }));
      if (!update.paused) resumed = true;
      time += 1000;
    }
    assert.equal(resumed, true, 'auto-resume must work with coords.speed === null');
  });

  await check('duration follows the wall clock across a screen-off gap', () => {
    const clock = createRecordingClock();
    const start = T0;
    clock.start(start);

    // The HUD tick managed 44 s before the WebView was frozen.
    assert.equal(clock.activeMs(start + 44000), 44000);

    // Six minutes later the athlete is still riding 3 km further.
    const wake = start + 6 * 60 * 1000;
    const activeSeconds = Math.floor(clock.activeMs(wake) / 1000);
    assert.equal(activeSeconds, 360);

    const frozenAverage = 3 / (44 / 3600);
    assert.ok(frozenAverage > 200, 'the frozen-timer bug reads as >200 km/h');
    const average = 3 / (activeSeconds / 3600);
    assert.ok(average > 25 && average < 35, `wall-clock average ${average.toFixed(1)} km/h`);
  });

  await check('paused windows are excluded from the active duration', () => {
    const clock = createRecordingClock();
    clock.start(T0);
    clock.pause(T0 + 10000);
    clock.resume(T0 + 40000);

    assert.equal(clock.activeMs(T0 + 50000), 20000);
    assert.equal(clock.pausedMs(T0 + 50000), 30000);

    clock.pause(T0 + 60000);
    assert.equal(clock.activeMs(T0 + 90000), 30000, 'a pause freezes the duration');
  });

  await check('a restored session keeps its active duration', () => {
    const clock = createRecordingClock();
    clock.restoreFrom({ startedAt: T0, activeMs: 600000, paused: false, at: T0 + 1200000 });

    assert.equal(Math.round(clock.activeMs(T0 + 1200000) / 1000), 600);
    assert.equal(Math.round(clock.activeMs(T0 + 1260000) / 1000), 660);
  });

  await check('a clock that steps backwards never yields a negative duration', () => {
    const clock = createRecordingClock();
    clock.start(T0);
    assert.equal(clock.activeMs(T0 + 10000), 10000);
    assert.equal(clock.activeMs(T0 + 5000), 10000);
  });

  await check('post-recording cleanup drops the trailing zig-zag but keeps corners', () => {
    const points = [];
    // A straight 100 m leg.
    for (let i = 0; i <= 10; i += 1) points.push(pointAt({ north: i * 10, time: T0 + i * 1000 }));
    // A 90° corner, then another 100 m leg.
    for (let i = 1; i <= 10; i += 1) {
      points.push(pointAt({ north: 100, east: i * 10, time: T0 + (10 + i) * 1000 }));
    }
    // Stopped at the end: 30 s of jitter inside a couple of metres.
    for (let i = 1; i <= 30; i += 1) {
      points.push(
        pointAt({
          north: 100 + (i % 2 ? 1.2 : -1.2),
          east: 100 + (i % 3 ? 0.8 : -0.8),
          time: T0 + (20 + i) * 1000,
        }),
      );
    }

    const cleaned = cleanupRecordedPolyline(points);
    assert.ok(cleaned.length < points.length, 'the zig-zag is removed');
    assert.deepEqual(cleaned[0], points[0], 'the start is preserved');
    assert.deepEqual(cleaned[cleaned.length - 1], points[points.length - 1], 'the finish is preserved');

    const cornerLat = BASE_LAT + 100 / METERS_PER_DEG_LAT;
    const cornerLng = BASE_LNG;
    const cornerKept = cleaned.some(
      (point) =>
        turfDistance([point.lng, point.lat], [cornerLng, cornerLat], { units: 'meters' }) < 1.5,
    );
    assert.equal(cornerKept, true, 'the 90° corner must not be cut');

    const cleanedLength = pathLength(cleaned);
    assert.ok(
      cleanedLength > 195 && cleanedLength < 215,
      `cleaned length ${cleanedLength.toFixed(1)} m should stay near the two 100 m legs`,
    );
  });

  await check('a live fix never makes the buffered screen-off fixes stale', () => {
    const filter = createGpsFilter('cycling');

    // Screen locked in a pocket: the native service recorded the whole ride,
    // but the first fix that reaches JS after waking is a brand-new live one.
    const bufferFixes = [];
    for (let i = 0; i < 240; i += 1) {
      bufferFixes.push(
        fixAt({
          north: i * 3,
          east: Math.sin(i / 4) * 4,
          // The pocket accuracy range this bug was about.
          accuracy: i % 7 === 0 ? 85 : i % 3 === 0 ? 72 : 60,
          time: T0 + i * 1000,
        }),
      );
    }

    const live = fixAt({ north: 240 * 3, accuracy: 12, time: T0 + 240 * 1000 });
    assert.equal(filter.push(live).accepted, true);

    let acceptedCount = 0;
    for (const fix of bufferFixes) {
      const result = filter.push(fix, { backfill: true });
      assert.equal(result.reason, null, `buffer fix at ${fix.time} was rejected as ${result.reason}`);
      if (result.accepted) acceptedCount += 1;
    }

    assert.equal(acceptedCount, bufferFixes.length, 'every buffered fix must be recorded');
    assert.equal(filter.points.length, bufferFixes.length + 1);

    // Sorted by time, with the live fix last and no hole in between.
    for (let i = 1; i < filter.points.length; i += 1) {
      assert.ok(filter.points[i].time > filter.points[i - 1].time, 'points must stay sorted');
    }
    assert.equal(filter.points[0].time, T0);
    assert.equal(filter.points[filter.points.length - 1].time, live.time);

    // The replay is a continuous line, not a straight jump to the finish.
    let maxStep = 0;
    for (let i = 1; i < filter.points.length; i += 1) {
      maxStep = Math.max(
        maxStep,
        turfDistance(
          [filter.points[i - 1].lng, filter.points[i - 1].lat],
          [filter.points[i].lng, filter.points[i].lat],
          { units: 'meters' },
        ),
      );
    }
    assert.ok(maxStep < 30, `largest step ${maxStep.toFixed(1)} m must stay on the ride`);

    // A fix already recorded live is not duplicated by the replay.
    const duplicate = filter.push(bufferFixes[10], { backfill: true });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'stale');
    assert.equal(filter.points.length, bufferFixes.length + 1);
  });

  await check('a non-backfill push still rejects an older fix as stale', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ time: T0 + 1000 }));
    const older = filter.push(fixAt({ north: 5, time: T0 }));
    assert.equal(older.accepted, false);
    assert.equal(older.reason, 'stale');
  });

  await check('the buffer cursor does not skip a batch that failed to process', () => {
    const fixes = [{ index: 41 }, { index: 42 }, { index: 43 }];
    const seen = [];

    const outcome = replayNativeFixBatch(
      fixes,
      (fix) => {
        if (fix.index === 43) throw new Error('filter blew up');
        seen.push(fix.index);
      },
      41,
      44,
    );

    assert.deepEqual(seen, [41, 42]);
    assert.equal(outcome.processed, 2);
    assert.equal(outcome.nextIndex, 43, 'the cursor stops at the failed fix');
    assert.ok(outcome.error instanceof Error);

    // The next drain retries from the failed fix and only then advances.
    const retry = replayNativeFixBatch(
      fixes.filter((fix) => fix.index >= outcome.nextIndex),
      (fix) => seen.push(fix.index),
      outcome.nextIndex,
      44,
    );
    assert.deepEqual(seen, [41, 42, 43]);
    assert.equal(retry.error, null);
    assert.equal(retry.nextIndex, 44);

    // A batch that is fully handled advances to the server cursor.
    const clean = replayNativeFixBatch([{ index: 44 }], () => {}, 44, 45);
    assert.equal(clean.nextIndex, 45);
    assert.equal(clean.processed, 1);
  });

  await check('a cached fix timestamped before the session start is rejected', () => {
    assert.equal(RECORDING_START_TOLERANCE_MS, 3000);

    // The last known location of the previous ride is minutes old: refused.
    assert.equal(isFixBeforeSessionStart(T0 - 60000, T0), true);
    assert.equal(isFixBeforeSessionStart(T0 - 7000, T0), true);
    assert.equal(isFixBeforeSessionStart(T0 - 3001, T0), true);

    // GNSS clock jitter around the Start tap is tolerated.
    assert.equal(isFixBeforeSessionStart(T0 - 3000, T0), false);
    assert.equal(isFixBeforeSessionStart(T0 + 500, T0), false);

    // No session (preview) never rejects, and a broken timestamp always does.
    assert.equal(isFixBeforeSessionStart(T0 - 60000, 0), false);
    assert.equal(isFixBeforeSessionStart(Number.NaN, T0), true);
  });

  await check('a cold-start jump drops the cached first point and starts at the real fix', () => {
    assert.equal(COLD_START_JUMP_MIN_METERS, 150);
    assert.equal(COLD_START_JUMP_MIN_KMH, 120);

    const filter = createGpsFilter('cycling');
    // Point #1 is the cached location of the previous ride, 7 km north.
    const cached = filter.push(fixAt({ north: 7000, time: T0, speed: 0 }));
    assert.equal(cached.accepted, true);

    // Point #2 is the real start: an impossible jump, so it is not locked yet.
    const second = filter.push(fixAt({ north: 0, time: T0 + 2000 }));
    assert.equal(second.accepted, false);
    assert.equal(second.reason, 'spike');
    assert.equal(filter.points.length, 1, 'the cached point is still the only one');

    // Point #3 agrees with #2, so #2 is the real start and #1 is discarded.
    const third = filter.push(fixAt({ north: 8, time: T0 + 3000 }));
    assert.equal(third.accepted, true);
    assert.equal(filter.points.length, 2);
    assert.equal(filter.points[0].time, T0 + 2000, 'the start moved to point #2');

    const startOffset = turfDistance(
      [filter.points[0].lng, filter.points[0].lat],
      [BASE_LNG, BASE_LAT],
      { units: 'meters' },
    );
    assert.ok(startOffset < 1, `start is ${startOffset.toFixed(1)} m away from the real fix`);

    // Point #4 keeps recording normally.
    assert.equal(filter.push(fixAt({ north: 16, time: T0 + 4000 })).accepted, true);

    const total = pathLength(filter.points);
    assert.ok(total > 5 && total < 40, `track length ${total.toFixed(1)} m must not include the 7 km jump`);
  });

  await check('a cold-start jump across a signal gap is validated too', () => {
    const filter = createGpsFilter('cycling');
    filter.push(fixAt({ north: 7000, time: T0, speed: 0 }));

    // 20 s later the real fix arrives: a >15 s gap, so the spike gate is not
    // used, but the jump is still implausible for the very first two points.
    const second = filter.push(fixAt({ north: 0, time: T0 + 20000 }));
    assert.equal(second.accepted, false);
    assert.equal(second.reason, 'cold-start');

    const third = filter.push(fixAt({ north: 8, time: T0 + 21000 }));
    assert.equal(third.accepted, true);
    assert.equal(filter.points[0].time, T0 + 20000);
    assert.ok(pathLength(filter.points) < 40, 'the gap jump is not part of the distance');

    // The save-time cleanup applies the same rule as a safety net.
    const cleaned = cleanupRecordedPolyline([
      pointAt({ north: 7000, time: T0 }),
      pointAt({ north: 0, time: T0 + 20000 }),
      pointAt({ north: 8, east: 3, time: T0 + 21000 }),
      pointAt({ north: 16, time: T0 + 22000 }),
    ]);
    assert.equal(cleaned[0].time, T0 + 20000, 'cleanup drops the cached head');
    assert.ok(pathLength(cleaned) < 40, `cleaned length ${pathLength(cleaned).toFixed(1)} m`);

    // A normal track keeps its first point.
    const normal = [
      pointAt({ time: T0 }),
      pointAt({ north: 10, time: T0 + 1000 }),
      pointAt({ north: 20, time: T0 + 2000 }),
    ];
    assert.equal(dropColdStartOutlier(normal).length, 3);
  });

  await check('a recording with a hole in the track raises a warning', () => {
    // Short sessions are not judged.
    assert.equal(trackGapWarning([], 60), null);

    // Multi-minute recording with almost no points.
    const few = [pointAt({ time: T0 }), pointAt({ north: 10, time: T0 + 1000 })];
    const fewWarning = trackGapWarning(few, 300);
    assert.ok(fewWarning && /titik GPS/i.test(fewWarning), 'few points must warn');

    // A single 3 km jump between consecutive points.
    const gappy = [
      pointAt({ time: T0 }),
      pointAt({ north: 100, time: T0 + 1000 }),
      pointAt({ north: 200, time: T0 + 2000 }),
      pointAt({ north: 3200, time: T0 + 3000 }),
    ];
    const gapWarning = trackGapWarning(gappy, 300);
    assert.ok(gapWarning && /celah GPS/i.test(gapWarning), 'a 3 km jump must warn');

    // A normal 10-minute ride with points every 100 m stays quiet.
    const normal = Array.from({ length: 40 }, (_, index) =>
      pointAt({ north: index * 100, time: T0 + index * 1000 }),
    );
    assert.equal(trackGapWarning(normal, 600), null);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'GPS filter tests FAILED' : 'GPS filter tests passed');
