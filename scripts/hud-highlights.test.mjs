#!/usr/bin/env node
/**
 * Regression test for the Auto-Magic moment finder (`src/lib/hudHighlights.ts`)
 * and the adaptive HUD geometry / auto-contrast maths (`src/lib/hudLayout.ts`).
 *
 * Usage: node scripts/hud-highlights.test.mjs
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
const START_TIME = Date.UTC(2026, 0, 1, 6, 0, 0);

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-hud-highlights-test-'));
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
await transpile('flyoverStats');
await transpile('hudTimeline');
await transpile('hudHighlights');
await transpile('hudLayout');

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

/**
 * Timed track from per-second steps. `grade` is the elevation fraction per
 * horizontal metre (0.12 → a 12 % climb).
 */
function trackFromSteps(steps, { startElevation = 100, grade = 0 } = {}) {
  let north = 0;
  let elevation = startElevation;
  const coordinates = [[BASE_LNG, BASE_LAT, elevation, START_TIME]];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    north += step;
    elevation += step * grade;
    coordinates.push([
      BASE_LNG,
      BASE_LAT + north / METERS_PER_DEG_LAT,
      elevation,
      START_TIME + (index + 1) * 1000,
    ]);
  }
  return coordinates;
}

function stepsOf(spec) {
  const steps = [];
  for (const [seconds, metersPerSecond] of spec) {
    for (let index = 0; index < seconds; index += 1) steps.push(metersPerSecond);
  }
  return steps;
}

/** Timed track from legs of `[seconds, metresPerSecond, gradeFraction]`. */
function trackFromLegs(legs) {
  let north = 0;
  let elevation = 100;
  const coordinates = [[BASE_LNG, BASE_LAT, elevation, START_TIME]];
  let elapsed = 0;
  for (const [seconds, metersPerSecond, grade = 0] of legs) {
    for (let index = 0; index < seconds; index += 1) {
      north += metersPerSecond;
      elevation += metersPerSecond * grade;
      elapsed += 1;
      coordinates.push([
        BASE_LNG,
        BASE_LAT + north / METERS_PER_DEG_LAT,
        elevation,
        START_TIME + elapsed * 1000,
      ]);
    }
  }
  return coordinates;
}

try {
  const { buildFlyoverTrackStats } = await import(
    pathToFileURL(path.join(tempDir, 'flyoverStats.mjs')).href
  );
  const {
    HUD_HIGHLIGHT_MAX_WINDOW_SECONDS,
    HUD_HIGHLIGHT_MIN_WINDOW_SECONDS,
    detectHudHighlights,
  } = await import(pathToFileURL(path.join(tempDir, 'hudHighlights.mjs')).href);
  const {
    HUD_LUMINANCE_THRESHOLD,
    detectHudAspect,
    hudContrastActive,
    hudContrastShadow,
    hudLayoutFor,
    hudZoneLuminance,
    recommendHudPreset,
    resolveHudContrastZones,
  } = await import(pathToFileURL(path.join(tempDir, 'hudLayout.mjs')).href);

  const statsOf = (steps, options) =>
    buildFlyoverTrackStats(trackFromSteps(steps, options));

  const sprintSteps = stepsOf([
    [40, 4],
    [20, 12],
    [40, 4],
  ]);
  const sprintStats = statsOf(sprintSteps);

  await check('peak sprint wins the Auto-Magic slot', async () => {
    const { best, highlights } = detectHudHighlights(sprintStats, {
      activityType: 'cycling',
    });
    assert.ok(best, 'expected a best highlight');
    assert.equal(best.type, 'sprint');
    assert.match(best.label, /^Sprint \d+,\d km\/j$/);
    assert.ok(best.startSec >= 28 && best.startSec <= 50, `sprint window at ${best.startSec}`);
    assert.ok(best.score > 0.5, `sprint score ${best.score}`);
    assert.ok(highlights.length >= 1 && highlights.length <= 4);
  });

  await check('every highlight obeys the 15–30 s window contract', async () => {
    const { highlights } = detectHudHighlights(sprintStats, {
      activityType: 'cycling',
      targetWindowSeconds: 45,
    });
    assert.ok(highlights.length > 0);
    for (const highlight of highlights) {
      const duration = highlight.endSec - highlight.startSec;
      assert.ok(duration >= 3, `duration ${duration}`);
      assert.ok(duration <= 30, `duration ${duration} must stay under 30 s`);
      assert.ok(duration <= HUD_HIGHLIGHT_MAX_WINDOW_SECONDS + 1);
      assert.ok(highlight.endSec <= sprintStats.totalDurationSeconds + 0.001);
      assert.ok(highlight.startSec >= 0);
    }
  });

  await check('highlights never overlap each other by more than a third', async () => {
    const { highlights } = detectHudHighlights(sprintStats, { activityType: 'cycling' });
    for (let a = 0; a < highlights.length; a += 1) {
      for (let b = a + 1; b < highlights.length; b += 1) {
        const first = highlights[a];
        const second = highlights[b];
        const overlap =
          Math.min(first.endSec, second.endSec) - Math.max(first.startSec, second.startSec);
        const shortest = Math.min(
          first.endSec - first.startSec,
          second.endSec - second.startSec,
        );
        assert.ok(
          overlap / shortest <= 0.35,
          `windows ${first.id} and ${second.id} overlap too much`,
        );
      }
    }
  });

  await check('steepest climb becomes the Tanjakan highlight', async () => {
    const climbStats = statsOf(
      stepsOf([
        [60, 4],
        [120, 4],
      ]),
      { grade: 0.12 },
    );
    const { best } = detectHudHighlights(climbStats, { activityType: 'run' });
    assert.ok(best, 'expected a best highlight');
    assert.equal(best.type, 'climb');
    assert.match(best.label, /^Tanjakan \+\d+%$/);
    assert.match(best.reason, /Gradien \+/);
  });

  await check('crossing a Pos waypoint is a highlight', async () => {
    const walkStats = statsOf(stepsOf([[120, 1.1]]));
    const waypoints = [
      {
        id: 'pos-1',
        name: 'Pos 2',
        category: 'pos',
        lat: BASE_LAT,
        lng: BASE_LNG,
        elevation: 100,
        distanceFromStart: 66,
        elapsedSeconds: 60,
        createdAt: '2026-01-01T06:01:00.000Z',
      },
    ];
    const { best, highlights } = detectHudHighlights(walkStats, {
      activityType: 'hike',
      waypoints,
    });
    assert.ok(best, 'expected a best highlight');
    assert.equal(best.type, 'waypoint');
    assert.equal(best.label, 'Lewat Pos 2');
    assert.ok(best.startSec <= 60 && best.endSec >= 60);
    assert.ok(highlights.some((highlight) => highlight.label === 'Lewat Pos 2'));
  });

  await check('standing still is penalised and never becomes the best moment', async () => {
    const stopStats = statsOf(
      stepsOf([
        [30, 4],
        [20, 12],
        [60, 0],
        [30, 4],
      ]),
    );
    const { best, highlights } = detectHudHighlights(stopStats, { activityType: 'cycling' });
    assert.ok(best, 'expected a best highlight');
    assert.equal(best.type, 'sprint');
    assert.ok(best.startSec < 50, `best starts at ${best.startSec}`);
    for (const highlight of highlights) {
      const overlapsStop = highlight.startSec < 105 && highlight.endSec > 55;
      assert.ok(!overlapsStop, `${highlight.id} covers the stationary stretch`);
    }
  });

  await check('a fully stationary activity has no highlight at all', async () => {
    const parked = statsOf(stepsOf([[120, 0]]));
    const { best, highlights } = detectHudHighlights(parked, { activityType: 'cycling' });
    assert.equal(best, null);
    assert.deepEqual(highlights, []);
  });

  await check('windowBounds keeps Mode 1 inside the footage range', async () => {
    // 0–50 s flat sprint, 50–150 s easy flat, 150–240 s a 12 % climb.
    const climbStats = buildFlyoverTrackStats(
      trackFromLegs([
        [30, 4, 0],
        [20, 12, 0],
        [100, 4, 0],
        [90, 4, 0.12],
      ]),
    );
    assert.ok(climbStats.totalDurationSeconds >= 240);

    const bounds = { minSec: 150, maxSec: 250 };
    const { best, highlights } = detectHudHighlights(climbStats, {
      activityType: 'cycling',
      windowBounds: bounds,
    });
    assert.ok(best, 'expected a best highlight inside the bounds');
    assert.equal(best.type, 'climb');
    for (const highlight of highlights) {
      assert.ok(highlight.startSec >= bounds.minSec - 0.001, `${highlight.id} starts too early`);
      assert.ok(highlight.endSec <= bounds.maxSec + 0.001, `${highlight.id} ends too late`);
      const duration = highlight.endSec - highlight.startSec;
      assert.ok(duration >= 3 && duration <= 30);
    }

    // Bounds that only cover the flat start return the sprint instead.
    const early = detectHudHighlights(climbStats, {
      activityType: 'cycling',
      windowBounds: { minSec: 0, maxSec: 100 },
    });
    assert.ok(early.best);
    assert.equal(early.best.type, 'sprint');
    assert.ok(early.best.endSec <= 100, `early best ends at ${early.best.endSec}`);
  });

  await check('empty stats resolve to no highlight', async () => {
    assert.deepEqual(detectHudHighlights(null), { best: null, highlights: [] });
    assert.deepEqual(detectHudHighlights({ points: [], totalDurationSeconds: 0 }), {
      best: null,
      highlights: [],
    });
  });

  await check('recommendHudPreset maps sports to the right layout', async () => {
    assert.equal(recommendHudPreset('cycling'), 'cockpit');
    assert.equal(recommendHudPreset('hike'), 'cockpit');
    assert.equal(recommendHudPreset('run'), 'minimal');
    assert.equal(recommendHudPreset('walking'), 'minimal');
    assert.equal(recommendHudPreset('unknown-sport'), 'cockpit');
  });

  await check('layout detects the aspect and scales the gauges', async () => {
    assert.equal(detectHudAspect(720, 1280), 'portrait');
    assert.equal(detectHudAspect(1280, 720), 'landscape');
    assert.equal(detectHudAspect(1080, 1080), 'square');

    const portrait = hudLayoutFor(720, 1280);
    assert.equal(portrait.margin, 56);
    assert.ok(Math.abs(portrait.gaugeRadius - 310) < 0.5);
    assert.ok(Math.abs(portrait.gaugeCenterY - 650) < 0.5);

    const landscape = hudLayoutFor(1280, 720);
    assert.equal(landscape.aspect, 'landscape');
    assert.ok(landscape.gaugeRadius < portrait.gaugeRadius);
    assert.ok(landscape.fontScale < landscape.u);
    // The arc plus the safe margin must stay inside the canvas.
    assert.ok(landscape.gaugeCenterY + landscape.gaugeRadius <= landscape.height);
    assert.ok(landscape.margin * 2 < landscape.width);

    const square = hudLayoutFor(1080, 1080);
    assert.equal(square.aspect, 'square');
    assert.ok(square.u > portrait.u);
    assert.ok(square.gaugeCenterY + square.gaugeRadius <= square.height);
  });

  await check('auto-contrast flags only the bright corners', async () => {
    const width = 4;
    const height = 4;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    // Paint the bottom-right quadrant dark.
    for (let y = 2; y < height; y += 1) {
      for (let x = 2; x < width; x += 1) {
        const index = (y * width + x) * 4;
        pixels[index] = 0;
        pixels[index + 1] = 0;
        pixels[index + 2] = 0;
      }
    }

    const luminance = hudZoneLuminance(pixels, width, height);
    assert.ok(Math.abs(luminance.topLeft - 1) < 1e-6);
    assert.ok(Math.abs(luminance.bottomRight) < 1e-6);

    const zones = resolveHudContrastZones(luminance);
    assert.equal(zones.topLeft, true);
    assert.equal(zones.bottomRight, false);
    assert.equal(hudContrastActive(zones), true);
    assert.equal(hudContrastActive(resolveHudContrastZones({ topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 })), false);

    const shadow = hudContrastShadow(true, 1);
    assert.equal(shadow.color, 'rgba(0, 0, 0, 0.92)');
    assert.ok(shadow.blur >= 3);
    assert.equal(hudContrastShadow(false), null);
    assert.ok(HUD_LUMINANCE_THRESHOLD > 0.5 && HUD_LUMINANCE_THRESHOLD < 0.8);

    const malformed = hudZoneLuminance(new Uint8ClampedArray(4), width, height);
    assert.deepEqual(malformed, { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 });
  });

  await check('target window stays inside the documented 15–20 s band', async () => {
    const { highlights } = detectHudHighlights(sprintStats, {
      activityType: 'cycling',
      targetWindowSeconds: 19,
    });
    assert.ok(highlights.length > 0);
    for (const highlight of highlights) {
      const duration = highlight.endSec - highlight.startSec;
      assert.ok(duration >= HUD_HIGHLIGHT_MIN_WINDOW_SECONDS - 1, `duration ${duration}`);
      assert.ok(duration <= HUD_HIGHLIGHT_MAX_WINDOW_SECONDS + 1, `duration ${duration}`);
    }
  });
} finally {
  console.log(results.join('\n'));
  await rm(tempDir, { recursive: true, force: true });
}
