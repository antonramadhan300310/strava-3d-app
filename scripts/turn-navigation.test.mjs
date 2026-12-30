#!/usr/bin/env node
/**
 * Regression test for Fase A — turn-by-turn navigation & smartwatch alerts.
 *
 * 1. `deriveTurnsFromCoordinates` classifies right/left/slight/uturn on a
 *    synthetic shape, ignores a gentle curve and collapses two maneuvers
 *    closer than the minimum spacing.
 * 2. `computeGuideProgress` reports the next turn and the metres to it.
 * 3. `advanceTurnNotifications` keeps the adaptive thresholds (150/30 m
 *    cycling, 50/15 m run/walk/hike), fires at most twice per turn and
 *    throttles off-route alerts for 60 s.
 * 4. The watch card text matches the compact watch layout, and the
 *    smartwatch preference defaults to on.
 * 5. Valhalla maneuvers are mapped and flattened with an absolute distance.
 *
 * Everything under test is the real `src/lib` source, transpiled on the fly;
 * only the platform boundary (Capacitor) is absent, which the modules treat as
 * "web" and no-op on.
 *
 * Usage: node scripts/turn-navigation.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-turn-navigation-'));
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
await transpile('guideRoute');
await transpile('turnNotifications');
await transpile('routeVoice');

const guideRoute = await import(pathToFileURL(path.join(tempDir, 'guideRoute.mjs')).href);
const turns = await import(pathToFileURL(path.join(tempDir, 'turnNotifications.mjs')).href);
const voice = await import(pathToFileURL(path.join(tempDir, 'routeVoice.mjs')).href);
const valhallaTurns = await import(pathToFileURL(path.join(tempDir, 'valhallaTurns.mjs')).href);

const METERS_PER_DEGREE = 111320;
const BASE_LAT = 0;
const BASE_LNG = 0;

/** `[lat, lng]` point `north`/`east` metres from the base point. */
function latLng({ north = 0, east = 0 } = {}) {
  return [BASE_LAT + north / METERS_PER_DEGREE, BASE_LNG + east / METERS_PER_DEGREE];
}

function startOf(from = {}) {
  return { north: from.north ?? 0, east: from.east ?? 0 };
}

/** Straight run of `lengthMeters` north from `{north, east}` sampled every `step`. */
function runNorth(lengthMeters, from = {}, step = 10) {
  const start = startOf(from);
  const points = [];
  const steps = Math.max(1, Math.round(lengthMeters / step));
  for (let i = 1; i <= steps; i += 1) {
    points.push(latLng({ north: start.north + (lengthMeters * i) / steps, east: start.east }));
  }
  return points;
}

function runEast(lengthMeters, from = {}, step = 10) {
  const start = startOf(from);
  const points = [];
  const steps = Math.max(1, Math.round(lengthMeters / step));
  for (let i = 1; i <= steps; i += 1) {
    points.push(latLng({ north: start.north, east: start.east + (lengthMeters * i) / steps }));
  }
  return points;
}

/** Segment `lengthMeters` at `bearingDegrees` (0 = north, 90 = east). */
function runBearing(lengthMeters, bearingDegrees, from = {}, step = 10) {
  const start = startOf(from);
  const rad = (bearingDegrees * Math.PI) / 180;
  const points = [];
  const steps = Math.max(1, Math.round(lengthMeters / step));
  for (let i = 1; i <= steps; i += 1) {
    const distance = (lengthMeters * i) / steps;
    points.push(
      latLng({
        north: start.north + distance * Math.cos(rad),
        east: start.east + distance * Math.sin(rad),
      }),
    );
  }
  return points;
}

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ✓ ${name}`);
}

console.log('deriveTurnsFromCoordinates');

check('belokan kanan 90° terdeteksi tepat di sudut', () => {
  const points = [latLng(), ...runNorth(100), ...runEast(100, { north: 100 })];
  const detected = guideRoute.deriveTurnsFromCoordinates(points);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].direction, 'right');
  assert.equal(detected[0].instruction, 'Belok Kanan');
  assert.ok(Math.abs(detected[0].alongMeters - 100) <= 5, `along ${detected[0].alongMeters}`);
  assert.equal(detected[0].streetName, undefined);
});

check('belokan kiri 90° dan putar balik', () => {
  const left = guideRoute.deriveTurnsFromCoordinates([
    latLng(),
    ...runNorth(100),
    ...runEast(-100, { north: 100 }),
  ]);
  assert.equal(left.length, 1);
  assert.equal(left[0].direction, 'left');

  const uturn = guideRoute.deriveTurnsFromCoordinates([
    latLng(),
    ...runNorth(120),
    ...runNorth(-120, { north: 120 }),
  ]);
  assert.equal(uturn.length, 1);
  assert.equal(uturn[0].direction, 'uturn');
});

check('belokan serong 30° jadi slight-right', () => {
  const detected = guideRoute.deriveTurnsFromCoordinates([
    latLng(),
    ...runNorth(100),
    ...runBearing(120, 30, { north: 100 }),
  ]);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].direction, 'slight-right');
});

check('tikungan halus tidak dianggap belokan', () => {
  const points = [latLng()];
  let north = 0;
  let east = 0;
  let heading = 0;
  for (let i = 0; i < 20; i += 1) {
    const rad = (heading * Math.PI) / 180;
    north += 8 * Math.cos(rad);
    east += 8 * Math.sin(rad);
    points.push(latLng({ north, east }));
    heading += 6;
  }
  assert.equal(guideRoute.deriveTurnsFromCoordinates(points).length, 0);
});

check('dua belokan berdekatan digabung, yang berjauhan dipisah', () => {
  const close = guideRoute.deriveTurnsFromCoordinates([
    latLng(),
    ...runNorth(100),
    ...runEast(40, { north: 100 }),
    ...runNorth(100, { north: 100, east: 40 }),
  ]);
  assert.equal(close.length, 1);

  const far = guideRoute.deriveTurnsFromCoordinates([
    latLng(),
    ...runNorth(100),
    ...runEast(120, { north: 100 }),
    ...runNorth(100, { north: 100, east: 120 }),
  ]);
  assert.equal(far.length, 2);
  assert.deepEqual(
    far.map((turn) => turn.direction),
    ['right', 'left'],
  );
});

check('angka sudut dipetakan ke arah yang benar', () => {
  assert.equal(guideRoute.turnDirectionFromAngle(30), 'slight-right');
  assert.equal(guideRoute.turnDirectionFromAngle(-30), 'slight-left');
  assert.equal(guideRoute.turnDirectionFromAngle(90), 'right');
  assert.equal(guideRoute.turnDirectionFromAngle(-90), 'left');
  assert.equal(guideRoute.turnDirectionFromAngle(150), 'uturn');
  assert.equal(guideRoute.turnDirectionFromAngle(-150), 'uturn');
});

console.log('computeGuideProgress — nextTurn');

const guidedRoute = {
  id: 'guided',
  name: 'Rute Panduan',
  coordinates: [latLng(), ...runNorth(300)],
  distanceMeters: 300,
  turns: [
    { alongMeters: 100, direction: 'right', instruction: 'Belok Kanan', streetName: 'Jl. Cibeureum' },
    { alongMeters: 220, direction: 'left', instruction: 'Belok Kiri' },
  ],
};

check('posisi 40 m: belokan pertama 60 m lagi', () => {
  const progress = guideRoute.computeGuideProgress(guidedRoute, {
    lat: BASE_LAT + 40 / METERS_PER_DEGREE,
    lng: BASE_LNG,
  });
  assert.equal(progress.nextTurnIndex, 0);
  assert.equal(progress.nextTurn.direction, 'right');
  assert.ok(Math.abs(progress.distanceToNextTurnMeters - 60) <= 1.5);
});

check('setelah belokan: pindah ke belokan berikutnya lalu null', () => {
  const afterFirst = guideRoute.computeGuideProgress(guidedRoute, {
    lat: BASE_LAT + 110 / METERS_PER_DEGREE,
    lng: BASE_LNG,
  });
  assert.equal(afterFirst.nextTurnIndex, 1);
  assert.equal(afterFirst.nextTurn.direction, 'left');
  assert.ok(Math.abs(afterFirst.distanceToNextTurnMeters - 110) <= 1.5);

  const afterLast = guideRoute.computeGuideProgress(guidedRoute, {
    lat: BASE_LAT + 260 / METERS_PER_DEGREE,
    lng: BASE_LNG,
  });
  assert.equal(afterLast.nextTurn, null);
  assert.equal(afterLast.distanceToNextTurnMeters, null);
});

check('rute tanpa maneuvers memakai hasil derivasi', () => {
  const derivedRoute = {
    id: 'derived',
    name: 'GPX',
    coordinates: [latLng(), ...runNorth(100), ...runEast(200, { north: 100 })],
    distanceMeters: 300,
  };
  const detected = guideRoute.guideRouteTurns(derivedRoute);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].direction, 'right');
  // Cached per route object.
  assert.equal(guideRoute.guideRouteTurns(derivedRoute), detected);
  assert.equal(
    guideRoute.guideRouteTurns({ ...derivedRoute, turns: guidedRoute.turns }).length,
    2,
  );
});

console.log('advanceTurnNotifications — ambang & anti-spam');

const TURN = { alongMeters: 500, direction: 'right', instruction: 'Belok Kanan', streetName: 'Jl. Cibeureum' };
const NEXT_TURN = { alongMeters: 900, direction: 'left', instruction: 'Belok Kiri' };

function trackerInput(overrides) {
  return {
    activityType: 'cycling',
    nextTurnIndex: 0,
    nextTurn: TURN,
    distanceToNextTurnMeters: null,
    offRoute: false,
    remainingMeters: 6400,
    nowMs: 0,
    ...overrides,
  };
}

check('cycling: 150 m peringatan awal, 160 m belum', () => {
  let state = turns.createTurnTrackerState();

  let step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 160 }));
  assert.equal(step.events.length, 0);
  state = step.state;

  step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 150 }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].kind, 'turn');
  assert.equal(step.events[0].stage, 'approach');
  assert.equal(step.events[0].distanceMeters, 150);
  state = step.state;

  step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 120, nowMs: 5000 }));
  assert.equal(step.events.length, 0, 'tahap awal tidak boleh diulang');
  state = step.state;

  step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 30, nowMs: 12000 }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].stage, 'execute');
  state = step.state;

  step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 29, nowMs: 13000 }));
  assert.equal(step.events.length, 0, 'tahap eksekusi juga tidak boleh diulang');
});

check('run/walk/hike: 50 m lalu 15 m, maksimal dua notifikasi', () => {
  for (const activityType of ['run', 'walking', 'hike']) {
    let state = turns.createTurnTrackerState();
    const fired = [];

    for (const distance of [60, 50, 44, 20, 15, 10, 5]) {
      const step = turns.advanceTurnNotifications(
        state,
        trackerInput({ activityType, distanceToNextTurnMeters: distance }),
      );
      state = step.state;
      fired.push(...step.events.map((event) => event.stage));
    }
    assert.deepEqual(fired, ['approach', 'execute'], activityType);
  }
});

check('belokan berikutnya punya jatah notifikasi sendiri', () => {
  let state = turns.createTurnTrackerState();

  let step = turns.advanceTurnNotifications(state, trackerInput({ distanceToNextTurnMeters: 30 }));
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].stage, 'execute', 'masuk jalur dekat belokan: eksekusi saja');
  state = step.state;

  step = turns.advanceTurnNotifications(
    state,
    trackerInput({ nextTurnIndex: 1, nextTurn: NEXT_TURN, distanceToNextTurnMeters: 150, nowMs: 30000 }),
  );
  assert.equal(step.events.length, 1);
  assert.equal(step.events[0].turnIndex, 1);
  assert.equal(step.events[0].stage, 'approach');
});

check('off-route: sekali per 60 detik, kembali ke rute selalu diumumkan', () => {
  let state = turns.createTurnTrackerState();
  const off = (offRoute, nowMs) =>
    turns.advanceTurnNotifications(state, trackerInput({ offRoute, nowMs }));

  let step = off(true, 0);
  assert.deepEqual(step.events.map((event) => event.kind), ['off-route']);
  state = step.state;

  step = off(false, 1000);
  assert.deepEqual(step.events.map((event) => event.kind), ['back-on-route']);
  state = step.state;

  step = off(true, 30000);
  assert.equal(step.events.length, 0, 'cooldown 60 detik masih berjalan');
  state = step.state;

  step = off(false, 31000);
  assert.deepEqual(step.events.map((event) => event.kind), ['back-on-route']);
  state = step.state;

  step = off(true, 61000);
  assert.deepEqual(step.events.map((event) => event.kind), ['off-route']);
});

check('tanpa belokan tersisa tidak ada event belokan', () => {
  const step = turns.advanceTurnNotifications(
    turns.createTurnTrackerState(),
    trackerInput({ nextTurnIndex: null, nextTurn: null, distanceToNextTurnMeters: null }),
  );
  assert.equal(step.events.length, 0);
});

console.log('format kartu notifikasi jam');

check('judul & isi ringkas untuk layar kecil', () => {
  const content = turns.buildTurnNotificationContent({
    kind: 'turn',
    stage: 'approach',
    turnIndex: 0,
    turn: TURN,
    distanceMeters: 150,
    remainingMeters: 6400,
  });
  assert.equal(content.title, '↱ 150m • Belok Kanan');
  assert.equal(content.body, 'Jl. Cibeureum • Sisa 6,4 km');

  const left = turns.buildTurnNotificationContent({
    kind: 'turn',
    stage: 'execute',
    turnIndex: 1,
    turn: NEXT_TURN,
    distanceMeters: 30,
    remainingMeters: 1200,
  });
  assert.equal(left.title, '↰ 30m • Belok Kiri');
  assert.equal(left.body, 'Sisa 1,2 km');

  const offRoute = turns.buildTurnNotificationContent({ kind: 'off-route', remainingMeters: 1200 });
  assert.equal(offRoute.title, '⚠️ Keluar Jalur');
  assert.equal(offRoute.body, 'Kembali ke rute • Sisa 1,2 km');

  const back = turns.buildTurnNotificationContent({ kind: 'back-on-route', remainingMeters: 900 });
  assert.equal(back.title, '✓ Kembali ke Rute');
  assert.equal(back.body, 'Sisa 900 m');
});

check('preferensi smartwatch default aktif', () => {
  assert.equal(turns.loadSmartwatchTurnsEnabled(), true);
  assert.equal(turns.TURN_TRIGGER_METERS.cycling.approach, 150);
  assert.equal(turns.TURN_TRIGGER_METERS.cycling.execute, 30);
  assert.equal(turns.TURN_TRIGGER_METERS.run.approach, 50);
  assert.equal(turns.TURN_TRIGGER_METERS.hike.execute, 15);
  assert.equal(turns.turnTriggerStage(150, 'cycling'), 'approach');
  assert.equal(turns.turnTriggerStage(150, 'run'), null);
  assert.equal(turns.turnTriggerStage(15, 'run'), 'execute');
  assert.equal(turns.turnTriggerStage(null, 'cycling'), null);
});

console.log('audio cue');

check('frasa suara memakai arah & nama jalan', () => {
  assert.equal(
    voice.buildTurnPhrase({
      direction: 'right',
      stage: 'approach',
      distanceMeters: 148,
      streetName: 'Jl. Cibeureum',
    }),
    'Dalam 150 meter, belok kanan ke Jl. Cibeureum',
  );
  assert.equal(
    voice.buildTurnPhrase({ direction: 'left', stage: 'execute', distanceMeters: 12 }),
    'Sekarang belok kiri',
  );
});

console.log('maneuver Valhalla');

/** Polyline precision 6 encoder, mirroring `decodePolyline(shape, 6)`. */
function encodePolyline6(points) {
  let output = '';
  let previousLat = 0;
  let previousLng = 0;
  for (const [lng, lat] of points) {
    const intLat = Math.round(lat * 1e6);
    const intLng = Math.round(lng * 1e6);
    for (const delta of [intLat - previousLat, intLng - previousLng]) {
      let value = delta < 0 ? ~(delta * 2) : delta * 2;
      while (value >= 0x20) {
        output += String.fromCharCode((0x20 | (value & 0x1f)) + 63);
        value = Math.floor(value / 32);
      }
      output += String.fromCharCode(value + 63);
    }
    previousLat = intLat;
    previousLng = intLng;
  }
  return output;
}

check('kode maneuver dipetakan ke tipe ringkas', () => {
  assert.equal(valhallaTurns.mapValhallaManeuverType(10), 'right');
  assert.equal(valhallaTurns.mapValhallaManeuverType(9), 'slight-right');
  assert.equal(valhallaTurns.mapValhallaManeuverType(15), 'left');
  assert.equal(valhallaTurns.mapValhallaManeuverType(16), 'slight-left');
  assert.equal(valhallaTurns.mapValhallaManeuverType(12), 'uturn');
  assert.equal(valhallaTurns.mapValhallaManeuverType(26), 'straight');
  assert.equal(valhallaTurns.mapValhallaManeuverType(4), 'arrive');
  assert.equal(valhallaTurns.mapValhallaManeuverType(0), null);
  assert.equal(valhallaTurns.mapValhallaManeuverType(undefined), null);
});

check('maneuvers diratakan dengan alongMeters absolut', () => {
  const legOneShape = [
    [BASE_LNG, BASE_LAT],
    [BASE_LNG, BASE_LAT + 100 / METERS_PER_DEGREE],
  ];
  const legTwoShape = [
    [BASE_LNG, BASE_LAT + 100 / METERS_PER_DEGREE],
    [BASE_LNG + 100 / METERS_PER_DEGREE, BASE_LAT + 100 / METERS_PER_DEGREE],
  ];

  const read = valhallaTurns.readValhallaTurns([
    {
      shape: encodePolyline6(legOneShape),
      maneuvers: [
        { type: 1, begin_shape_index: 0 },
        {
          type: 10,
          begin_shape_index: 1,
          instruction: 'Turn right onto Jl. Cibeureum',
          street_names: ['Jl. Cibeureum'],
        },
      ],
    },
    {
      shape: encodePolyline6(legTwoShape),
      maneuvers: [
        { type: 15, begin_shape_index: 1, instruction: 'Turn left onto Jl. Braga' },
        { type: 4, begin_shape_index: 1 },
      ],
    },
  ]);

  assert.equal(read.length, 2);
  assert.equal(read[0].direction, 'right');
  assert.equal(read[0].instruction, 'Turn right onto Jl. Cibeureum');
  assert.equal(read[0].streetName, 'Jl. Cibeureum');
  assert.ok(Math.abs(read[0].alongMeters - 100) <= 2, `along ${read[0].alongMeters}`);
  assert.equal(read[1].direction, 'left');
  assert.equal(read[1].streetName, undefined);
  assert.ok(Math.abs(read[1].alongMeters - 200) <= 3, `along ${read[1].alongMeters}`);
});

await rm(tempDir, { recursive: true, force: true });
console.log(`\n${checks} pemeriksaan lulus.`);
