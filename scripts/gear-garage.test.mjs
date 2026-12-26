#!/usr/bin/env node
/**
 * Regression test for the pure Garasi Gear maths (`src/lib/gearGarage.ts`).
 *
 * Usage: node scripts/gear-garage.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-gear-garage-test-'));
const source = await readFile(path.join(root, 'src/lib/gearGarage.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
await writeFile(path.join(tempDir, 'gearGarage.mjs'), outputText);

const gearModule = await import(pathToFileURL(path.join(tempDir, 'gearGarage.mjs')).href);
const {
  computeGearStats,
  createGearItem,
  formatGearKm,
  formatGearWearLine,
  gearSportForActivityType,
  gearStatusForPercent,
  getActivityGearId,
  resolveDefaultGear,
  withDefaultGear,
  withGearProperties,
} = gearModule;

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

const CREATED_AT = '2026-01-01T00:00:00.000Z';

function gear(overrides) {
  const built = createGearItem({
    id: overrides.id,
    name: overrides.name ?? 'Test Gear',
    category: overrides.category ?? 'shoes',
    sportType: overrides.sportType ?? 'running',
    initialDistanceKm: overrides.initialDistanceKm ?? 0,
    maxDistanceKm: overrides.maxDistanceKm ?? 700,
    isDefault: overrides.isDefault ?? false,
    notes: overrides.notes,
    createdAt: CREATED_AT,
  });
  assert.ok(built, 'createGearItem must return a gear item');
  return { ...built, retired: overrides.retired ?? false };
}

function activity({ gearId, km, planned = false, id = 'a1' }) {
  return {
    id,
    distanceMeters: km * 1000,
    isPlannedRoute: planned,
    geojson: gearId ? { properties: { gear_id: gearId } } : { properties: {} },
  };
}

try {
  await check('computeGearStats adds initial km and only linked recorded activities', () => {
    const bike = gear({
      id: 'bike-1',
      name: 'Polygon Strattos S5',
      category: 'bike',
      sportType: 'cycling',
      initialDistanceKm: 100,
      maxDistanceKm: 3000,
    });
    const shoes = gear({
      id: 'shoes-1',
      name: 'Hoka Clifton 9',
      initialDistanceKm: 0,
      maxDistanceKm: 700,
    });

    const stats = computeGearStats(
      [bike, shoes],
      [
        activity({ id: 'a1', gearId: 'bike-1', km: 50 }),
        activity({ id: 'a2', gearId: 'bike-1', km: 25 }),
        // A planned route must not age the gear.
        activity({ id: 'a3', gearId: 'bike-1', km: 500, planned: true }),
        // No gear linked.
        activity({ id: 'a4', km: 40 }),
      ],
    );

    const bikeStat = stats.find((stat) => stat.gear.id === 'bike-1');
    assert.ok(bikeStat);
    assert.equal(bikeStat.distanceKm, 175);
    assert.equal(bikeStat.activityDistanceKm, 75);
    assert.equal(bikeStat.sessionCount, 2);
    assert.equal(bikeStat.status, 'ok');
    assert.equal(bikeStat.wearPercent, 5.8);

    const shoesStat = stats.find((stat) => stat.gear.id === 'shoes-1');
    assert.ok(shoesStat);
    assert.equal(shoesStat.distanceKm, 0);
    assert.equal(shoesStat.sessionCount, 0);
    assert.equal(shoesStat.wearPercent, 0);
  });

  await check('computeGearStats marks warning at 80% and replace at 100%', () => {
    const warningShoes = gear({ id: 'warn', initialDistanceKm: 0, maxDistanceKm: 700 });
    const replaceShoes = gear({ id: 'replace', initialDistanceKm: 100, maxDistanceKm: 700 });

    const stats = computeGearStats(
      [warningShoes, replaceShoes],
      [
        activity({ id: 'w1', gearId: 'warn', km: 560 }),
        activity({ id: 'r1', gearId: 'replace', km: 600 }),
      ],
    );

    const warning = stats.find((stat) => stat.gear.id === 'warn');
    assert.ok(warning);
    assert.equal(warning.wearPercent, 80);
    assert.equal(warning.status, 'warning');

    const replace = stats.find((stat) => stat.gear.id === 'replace');
    assert.ok(replace);
    assert.equal(replace.distanceKm, 700);
    assert.equal(replace.wearPercent, 100);
    assert.equal(replace.status, 'replace');
  });

  await check('resolveDefaultGear ignores retired gear and other sports', () => {
    const retiredDefault = gear({
      id: 'retired',
      sportType: 'running',
      isDefault: true,
      retired: true,
    });
    const activeDefault = gear({ id: 'active', sportType: 'running', isDefault: true });
    const bikeDefault = gear({
      id: 'bike',
      category: 'bike',
      sportType: 'cycling',
      isDefault: true,
    });
    const notDefault = gear({ id: 'plain', sportType: 'running' });

    const running = resolveDefaultGear(
      [retiredDefault, notDefault, activeDefault, bikeDefault],
      'running',
    );
    assert.equal(running?.id, 'active');

    const cycling = resolveDefaultGear([retiredDefault, notDefault, activeDefault, bikeDefault], 'cycling');
    assert.equal(cycling?.id, 'bike');

    // Hiking has no default at all.
    assert.equal(
      resolveDefaultGear([retiredDefault, notDefault, activeDefault, bikeDefault], 'hiking'),
      null,
    );
  });

  await check('withDefaultGear clears the previous default of the same sport', () => {
    const oldDefault = gear({ id: 'old', sportType: 'running', isDefault: true });
    const newDefault = gear({ id: 'new', sportType: 'running' });
    const otherSport = gear({
      id: 'bike',
      category: 'bike',
      sportType: 'cycling',
      isDefault: true,
    });

    const next = withDefaultGear([oldDefault, newDefault, otherSport], 'new');
    assert.equal(next.find((item) => item.id === 'old').isDefault, false);
    assert.equal(next.find((item) => item.id === 'new').isDefault, true);
    assert.equal(next.find((item) => item.id === 'bike').isDefault, true);
  });

  await check('getActivityGearId reads GeoJSON objects and JSON strings', () => {
    assert.equal(
      getActivityGearId({ geojson: { properties: { gear_id: 'shoes-1' } } }),
      'shoes-1',
    );
    assert.equal(
      getActivityGearId({
        geojson: JSON.stringify({ type: 'Feature', properties: { gear_id: ' bike-9 ' } }),
      }),
      'bike-9',
    );
    assert.equal(getActivityGearId({ geojson: { properties: { gear_id: '   ' } } }), null);
    assert.equal(getActivityGearId({ geojson: { properties: {} } }), null);
    assert.equal(getActivityGearId(null), null);
  });

  await check('withGearProperties keeps weather, RPE, waypoints and track_times', () => {
    const original = {
      weather: { temperatureC: 28 },
      rpe: 7,
      waypoints: [{ id: 'p1', name: 'Pos 1' }],
      track_times: [1, 2, 3],
    };

    const linked = withGearProperties(original, 'shoes-1');
    assert.equal(linked.gear_id, 'shoes-1');
    assert.deepEqual(linked.weather, original.weather);
    assert.equal(linked.rpe, 7);
    assert.deepEqual(linked.waypoints, original.waypoints);
    assert.deepEqual(linked.track_times, original.track_times);

    const unlinked = withGearProperties(linked, null);
    assert.equal('gear_id' in unlinked, false);
    assert.equal(unlinked.rpe, 7);
    assert.deepEqual(unlinked.waypoints, original.waypoints);
  });

  await check('status thresholds, sport mapping and Indonesian formatting', () => {
    assert.equal(gearStatusForPercent(79.9), 'ok');
    assert.equal(gearStatusForPercent(80), 'warning');
    assert.equal(gearStatusForPercent(99.9), 'warning');
    assert.equal(gearStatusForPercent(100), 'replace');

    assert.equal(gearSportForActivityType('cycling'), 'cycling');
    assert.equal(gearSportForActivityType('hike'), 'hiking');
    assert.equal(gearSportForActivityType('run'), 'running');
    assert.equal(gearSportForActivityType('walking'), 'running');

    assert.equal(formatGearKm(482), '482');
    assert.equal(formatGearKm(482.4), '482');
    assert.equal(formatGearKm(12.5), '12,5');
    assert.equal(formatGearKm(0), '0');
    assert.equal(formatGearWearLine(482, 700), '482 / 700 km');
  });

  await check('createGearItem applies defaults and rejects a nameless gear', () => {
    const built = createGearItem({ name: 'Sepatu Baru', category: 'shoes', sportType: 'running' });
    assert.ok(built);
    assert.equal(built.maxDistanceKm, 700);
    assert.equal(built.initialDistanceKm, 0);
    assert.equal(built.retired, false);
    assert.equal(built.category, 'shoes');

    const bike = createGearItem({ name: 'Road Bike', category: 'bike', sportType: 'cycling' });
    assert.equal(bike.maxDistanceKm, 3000);

    assert.equal(createGearItem({ name: '   ', category: 'bike', sportType: 'cycling' }), null);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Gear garage tests FAILED' : 'Gear garage tests passed');
