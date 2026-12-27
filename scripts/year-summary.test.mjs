#!/usr/bin/env node
/**
 * Regression test for `src/lib/yearSummary.ts`, the pure Year in Sport maths
 * behind the recap sheet and the share card.
 *
 * Usage: node scripts/year-summary.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-year-summary-test-'));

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

/** Local-time ISO stamp so the calendar day never shifts across time zones. */
function iso(year, monthIndex, day, hour = 8) {
  return new Date(year, monthIndex, day, hour, 0, 0).toISOString();
}

function activity({
  id,
  title,
  year,
  monthIndex,
  day,
  km,
  elevation = 0,
  duration = 0,
  type = 'cycling',
  planned = false,
}) {
  return {
    id,
    title,
    activityType: type,
    isPlannedRoute: planned,
    distanceMeters: km * 1000,
    elevationGain: elevation,
    durationSeconds: duration,
    coordinates: [],
    createdAt: iso(year, monthIndex, day),
  };
}

const dataset = [
  activity({ id: 'jan-1', title: 'Gowes Pagi', year: 2026, monthIndex: 0, day: 1, km: 20, elevation: 200, duration: 3600 }),
  activity({ id: 'jan-2', title: 'Run Kota', year: 2026, monthIndex: 0, day: 2, km: 10, elevation: 100, duration: 3000, type: 'run' }),
  activity({ id: 'jan-3', title: 'Gowes Sore', year: 2026, monthIndex: 0, day: 3, km: 30, elevation: 300, duration: 5400 }),
  activity({ id: 'feb-hike', title: 'Puncak', year: 2026, monthIndex: 1, day: 10, km: 15, elevation: 800, duration: 7200, type: 'hike' }),
  activity({ id: 'feb-walk', title: 'Jalan Santai', year: 2026, monthIndex: 1, day: 11, km: 5, elevation: 50, duration: 3600, type: 'walking' }),
  activity({ id: 'mar-ride', title: 'Century Ride', year: 2026, monthIndex: 2, day: 5, km: 50, elevation: 500, duration: 7000 }),
  activity({ id: 'plan-2025', title: 'Rute Rencana', year: 2025, monthIndex: 5, day: 1, km: 40, planned: true }),
  activity({ id: 'old-2024', title: 'Lari Lama', year: 2024, monthIndex: 11, day: 20, km: 8, elevation: 40, duration: 2400, type: 'run' }),
];

try {
  const {
    YEAR_MONTH_LABELS,
    computeYearSummary,
    formatYearDuration,
    getAvailableActivityYears,
  } = await import(pathToFileURL(path.join(tempDir, 'yearSummary.mjs')).href);

  await check('available years skip planned routes and sort newest first', () => {
    assert.deepEqual(getAvailableActivityYears(dataset), [2026, 2024]);
    assert.deepEqual(
      getAvailableActivityYears([{ ...dataset[6] }]),
      [],
      'a planned route alone yields no year',
    );
  });

  const summary = computeYearSummary(dataset, 2026);

  await check('totals aggregate distance, elevation, duration and sessions', () => {
    assert.equal(summary.year, 2026);
    assert.equal(summary.totalActivities, 6);
    assert.equal(summary.totalDistanceKm, 130);
    assert.equal(summary.totalElevationGainM, 1950);
    assert.equal(summary.totalMovingTimeSec, 29800);
  });

  await check('active days count unique days and the longest streak', () => {
    assert.equal(summary.activeDays, 6);
    assert.equal(summary.longestStreakDays, 3, 'Jan 1–3 is a 3-day streak');
  });

  await check('monthly bars cover all 12 months with the right totals', () => {
    assert.equal(summary.monthlyBars.length, 12);
    assert.deepEqual(
      summary.monthlyBars.map((bar) => bar.label),
      [...YEAR_MONTH_LABELS],
    );
    assert.equal(summary.monthlyBars[0].distanceKm, 60);
    assert.equal(summary.monthlyBars[0].activitiesCount, 3);
    assert.equal(summary.monthlyBars[0].elevationGainM, 600);
    assert.equal(summary.monthlyBars[1].distanceKm, 20);
    assert.equal(summary.monthlyBars[1].activitiesCount, 2);
    assert.equal(summary.monthlyBars[2].distanceKm, 50);
    assert.equal(summary.monthlyBars[2].activitiesCount, 1);
    assert.equal(summary.monthlyBars[11].distanceKm, 0);
    assert.equal(summary.monthlyBars[11].activitiesCount, 0);
  });

  await check('sport breakdown is distance-share sorted with a top sport', () => {
    assert.deepEqual(
      summary.sportBreakdown.map((item) => item.sport),
      ['cycling', 'hike', 'run', 'walking'],
    );
    const bySport = Object.fromEntries(
      summary.sportBreakdown.map((item) => [item.sport, item]),
    );
    assert.equal(bySport.cycling.distanceKm, 100);
    assert.equal(bySport.cycling.activitiesCount, 3);
    assert.equal(bySport.cycling.percent, 76.9);
    assert.equal(bySport.hike.percent, 11.5);
    assert.equal(bySport.run.percent, 7.7);
    assert.equal(bySport.walking.percent, 3.8);
    assert.equal(summary.topSport.sport, 'cycling');
  });

  await check('records pick the longest ride, the biggest climb and the best month', () => {
    assert.equal(summary.records.longestActivity.id, 'mar-ride');
    assert.equal(summary.records.longestActivity.distanceKm, 50);
    assert.equal(summary.records.highestClimbActivity.id, 'feb-hike');
    assert.equal(summary.records.highestClimbActivity.elevationGainM, 800);
    assert.deepEqual(summary.records.bestMonth, {
      monthIndex: 0,
      label: 'Jan',
      distanceKm: 60,
    });
  });

  await check('an empty year yields a clean zero summary', () => {
    const empty = computeYearSummary(dataset, 2023);
    assert.equal(empty.totalActivities, 0);
    assert.equal(empty.totalDistanceKm, 0);
    assert.equal(empty.totalElevationGainM, 0);
    assert.equal(empty.totalMovingTimeSec, 0);
    assert.equal(empty.activeDays, 0);
    assert.equal(empty.longestStreakDays, 0);
    assert.deepEqual(empty.sportBreakdown, []);
    assert.equal(empty.topSport, null);
    assert.equal(empty.monthlyBars.length, 12);
    assert.ok(empty.monthlyBars.every((bar) => bar.distanceKm === 0));
    assert.equal(empty.records.longestActivity, null);
    assert.equal(empty.records.highestClimbActivity, null);
    assert.equal(empty.records.bestMonth, null);
  });

  await check('two sessions on one day count as a single active day', () => {
    const twice = [
      activity({ id: 'a', title: 'A', year: 2026, monthIndex: 4, day: 4, km: 4 }),
      activity({ id: 'b', title: 'B', year: 2026, monthIndex: 4, day: 4, km: 6 }),
      activity({ id: 'c', title: 'C', year: 2026, monthIndex: 4, day: 5, km: 6 }),
    ];
    const result = computeYearSummary(twice, 2026);
    assert.equal(result.activeDays, 2);
    assert.equal(result.longestStreakDays, 2);
    assert.equal(result.monthlyBars[4].activitiesCount, 3);
    assert.equal(result.monthlyBars[4].distanceKm, 16);
  });

  await check('duration formatter stays compact in Indonesian', () => {
    assert.equal(formatYearDuration(29800), '8j 16m');
    assert.equal(formatYearDuration(600), '10m');
    assert.equal(formatYearDuration(45), '45d');
  });

  await check('a bare year keeps the full-year window', () => {
    assert.deepEqual(summary.period, { kind: 'year', year: 2026 });
    assert.equal(summary.periodLabel, '2026');
  });

  await check('quarter and half windows narrow the totals and the monthly bars', () => {
    const q1 = computeYearSummary(dataset, { kind: 'quarter', year: 2026, quarter: 1 });
    assert.equal(q1.periodLabel, 'Q1 2026');
    assert.equal(q1.totalActivities, 6);
    assert.equal(q1.totalDistanceKm, 130);
    assert.deepEqual(
      q1.monthlyBars.map((bar) => bar.label),
      ['Jan', 'Feb', 'Mar'],
    );

    const emptyQuarter = computeYearSummary(dataset, { kind: 'quarter', year: 2026, quarter: 4 });
    assert.equal(emptyQuarter.totalActivities, 0);
    assert.deepEqual(
      emptyQuarter.monthlyBars.map((bar) => bar.label),
      ['Okt', 'Nov', 'Des'],
    );

    const h2 = computeYearSummary(dataset, { kind: 'half', year: 2026, half: 2 });
    assert.equal(h2.periodLabel, 'H2 2026');
    assert.equal(h2.totalActivities, 0);
    assert.deepEqual(
      h2.monthlyBars.map((bar) => bar.label),
      ['Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'],
    );
  });

  await check('a monthly window only aggregates its own month', () => {
    const february = computeYearSummary(dataset, { kind: 'month', year: 2026, month: 2 });
    assert.equal(february.periodLabel, 'FEB 2026');
    assert.equal(february.period.kind, 'month');
    assert.equal(february.totalActivities, 2);
    assert.equal(february.totalDistanceKm, 20);
    assert.equal(february.totalElevationGainM, 850);
    assert.equal(february.activeDays, 2);
    assert.equal(february.monthlyBars.length, 1);
    assert.equal(february.monthlyBars[0].label, 'Feb');
    assert.equal(february.monthlyBars[0].distanceKm, 20);
    assert.deepEqual(february.records.bestMonth, {
      monthIndex: 1,
      label: 'Feb',
      distanceKm: 20,
    });

    const december = computeYearSummary(dataset, { kind: 'month', year: 2026, month: 12 });
    assert.equal(december.totalActivities, 0);
    assert.equal(december.monthlyBars.length, 1);
    assert.equal(december.monthlyBars[0].label, 'Des');
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Year summary tests FAILED' : 'Year summary tests passed');
