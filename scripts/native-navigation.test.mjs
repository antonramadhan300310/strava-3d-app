#!/usr/bin/env node
/**
 * Regression test for Fase B — native screen-off turn-by-turn engine,
 * smartwatch notification and native Indonesian TTS.
 *
 * Two layers are kept honest:
 *
 * 1. The pure payload builder the web layer hands to the service
 *    (`src/lib/nativeNavigation.ts`), transpiled from the real source.
 * 2. A source contract over the Java that cannot run here: the navigation
 *    channel must be HIGH (and separate from the LOW tracking channel), the card
 *    id must be fixed, the engine must keep the 45/35 m hysteresis, the 30 m
 *    arrival radius, the 60 s cooldown and the 150/30 & 50/15 m triggers, and the
 *    TTS must be Indonesian, navigation-usage and shut down with the service.
 *
 * Usage: node scripts/native-navigation.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const javaDir = path.join(root, 'android/app/src/main/java/com/allmova/app');

const read = (file) => readFile(file, 'utf8');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-native-navigation-'));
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
for (const name of [
  'polyline',
  'valhallaTurns',
  'routeSegments',
  'routePlannerEngine',
  'guideRoute',
  'nativeNavigation',
]) {
  await transpile(name);
}

const { buildNativeNavigationPayload } = await import(
  pathToFileURL(path.join(tempDir, 'nativeNavigation.mjs')).href
);

const engine = await read(path.join(javaDir, 'NavigationEngine.java'));
const service = await read(path.join(javaDir, 'AllmovaTrackingService.java'));
const plugin = await read(path.join(javaDir, 'AllmovaTrackingPlugin.java'));
const bridge = await read(path.join(root, 'src/lib/nativeTrackingService.ts'));
const hook = await read(path.join(root, 'src/hooks/useGuideProgress.ts'));

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ✓ ${name}`);
}

try {
  console.log('buildNativeNavigationPayload');

  check('koordinat dikirim sebagai [lat, lng] tanpa elevasi dan tanpa titik rusak', () => {
    const payload = buildNativeNavigationPayload({
      id: 'r1',
      name: 'Rute uji',
      distanceMeters: 1200,
      coordinates: [
        [-6.9, 107.6],
        [-6.901, 107.6, 780],
        [Number.NaN, 107.6],
        [-6.902, 107.7, 800],
      ],
      turns: [],
    });
    assert.ok(payload);
    assert.deepEqual(payload.coordinates, [
      [-6.9, 107.6],
      [-6.901, 107.6],
      [-6.902, 107.7],
    ]);
  });

  check('rute tanpa titik yang cukup dianggap tidak ada', () => {
    assert.equal(buildNativeNavigationPayload(null), null);
    assert.equal(
      buildNativeNavigationPayload({ id: 'r2', name: 'x', distanceMeters: 0, coordinates: [[1, 2]] }),
      null,
    );
  });

  check('belokan Valhalla dipetakan dengan pembulatan meter dan nama jalan', () => {
    const payload = buildNativeNavigationPayload(
      {
        id: 'r3',
        name: 'Rute uji',
        distanceMeters: 4000,
        coordinates: [
          [-6.9, 107.6],
          [-6.92, 107.6],
        ],
        turns: [
          {
            alongMeters: 150.4,
            direction: 'right',
            instruction: 'Belok Kanan',
            streetName: 'Jl. Cibeureum',
          },
          { alongMeters: 900.6, direction: 'straight', instruction: 'Lurus' },
        ],
      },
      { activityType: 'hike', notificationsEnabled: false, voiceEnabled: true },
    );
    assert.ok(payload);
    assert.equal(payload.activityType, 'hike');
    assert.equal(payload.notificationsEnabled, false);
    assert.equal(payload.voiceEnabled, true);
    assert.deepEqual(payload.turns, [
      {
        alongMeters: 150,
        direction: 'right',
        instruction: 'Belok Kanan',
        streetName: 'Jl. Cibeureum',
      },
      { alongMeters: 901, direction: 'straight', instruction: 'Lurus' },
    ]);
  });

  check('rute tanpa maneuver tetap membawa belokan hasil derivasi polyline', () => {
    const payload = buildNativeNavigationPayload({
      id: 'r4',
      name: 'Rute lurus lalu belok',
      distanceMeters: 400,
      coordinates: [
        [-6.9, 107.6],
        [-6.89, 107.6],
        [-6.89, 107.61],
        [-6.89, 107.62],
      ],
    });
    assert.ok(payload);
    assert.ok(payload.turns.length >= 1, 'deriveTurnsFromCoordinates harus menghasilkan belokan');
    assert.equal(payload.turns[0].direction, 'right');
    assert.equal(payload.activityType, 'cycling');
    assert.equal(payload.notificationsEnabled, true);
    assert.equal(payload.voiceEnabled, true);
  });

  console.log('NavigationEngine.java');

  check('histeresis off-route, radius tiba dan cooldown sesuai Fase A', () => {
    assert.match(engine, /OFF_ROUTE_ENTER_METERS = 45d/);
    assert.match(engine, /OFF_ROUTE_EXIT_METERS = 35d/);
    assert.match(engine, /ARRIVAL_RADIUS_METERS = 30d/);
    assert.match(engine, /OFF_ROUTE_COOLDOWN_MS = 60000L/);
  });

  check('pemicu adaptif 150/30 m sepeda dan 50/15 m jalan kaki', () => {
    assert.match(engine, /CYCLING_APPROACH_METERS = 150d/);
    assert.match(engine, /CYCLING_EXECUTE_METERS = 30d/);
    assert.match(engine, /ON_FOOT_APPROACH_METERS = 50d/);
    assert.match(engine, /ON_FOOT_EXECUTE_METERS = 15d/);
    const stageFor = engine.match(/static int stageFor\([\s\S]*?\n    \}/);
    assert.ok(stageFor, 'stageFor tidak ditemukan');
    for (const sport of ['run', 'walking', 'hike']) {
      assert.ok(stageFor[0].includes(`"${sport}"`), `stageFor harus mengenali ${sport}`);
    }
  });

  check('maksimal dua pemicu per belokan (approach lalu execute)', () => {
    assert.match(engine, /STAGE_APPROACH = 1/);
    assert.match(engine, /STAGE_EXECUTE = 2/);
    assert.match(engine, /announcedStage\.put\(progress\.nextTurnIndex, stage\)/);
    assert.match(engine, /if \(previous < stage\)/);
  });

  check('teks kartu jam memakai format panah • jarak • arah dan sisa rute', () => {
    assert.match(engine, /"Sisa " \+ formatDistance\(alert\.remainingMeters\)/);
    assert.match(engine, /BULLET/);
    assert.match(engine, /"\\u26A0\\\\uFE0F" \+ " Keluar Jalur"|Keluar Jalur/);
    assert.match(engine, /Kembali ke Rute/);
    assert.match(engine, /formatTriggerDistance/);
  });

  console.log('AllmovaTrackingService.java');

  check('channel navigasi terpisah dan HIGH, channel tracking tetap LOW', () => {
    assert.match(service, /NAVIGATION_CHANNEL_ID = "allmova_navigation_turns"/);
    assert.equal(service.includes('CHANNEL_ID = "allmova_tracking_channel"'), true);

    const tracking = service.match(/new NotificationChannel\(\s*CHANNEL_ID,[\s\S]*?\);/);
    const navigation = service.match(/new NotificationChannel\(\s*NAVIGATION_CHANNEL_ID,[\s\S]*?\);/);
    assert.ok(tracking, 'channel tracking tidak ditemukan');
    assert.ok(navigation, 'channel navigasi tidak ditemukan');
    assert.match(tracking[0], /IMPORTANCE_LOW/);
    assert.match(navigation[0], /IMPORTANCE_HIGH/);
    assert.match(service, /channel\.enableVibration\(true\)/);
  });

  check('notifikasi memakai id tetap 1002 dan dibersihkan saat rute/stop', () => {
    assert.match(service, /NAVIGATION_NOTIFICATION_ID = 1002/);
    assert.match(service, /manager\.notify\(NAVIGATION_NOTIFICATION_ID, notification\)/);

    const clearNavigation = service.match(/private void clearNavigation\(\) \{[\s\S]*?\n    \}/);
    assert.ok(clearNavigation, 'clearNavigation tidak ditemukan');
    assert.match(clearNavigation[0], /cancelNavigationNotification\(\)/);

    const onDestroy = service.match(/public void onDestroy\(\) \{[\s\S]*?\n    \}/);
    assert.ok(onDestroy, 'onDestroy tidak ditemukan');
    assert.match(onDestroy[0], /clearNavigation\(\)/);
    assert.match(onDestroy[0], /textToSpeech\.shutdown\(\)/);
  });

  check('setiap fix menjalankan mesin navigasi native', () => {
    const handleLocation = service.match(/private void handleLocation\(Location location\) \{[\s\S]*?\n    \}/);
    assert.ok(handleLocation, 'handleLocation tidak ditemukan');
    assert.match(handleLocation[0], /handleNavigation\(location\)/);

    const handleNavigation = service.match(/private void handleNavigation\(Location location\) \{[\s\S]*?\n    \}/);
    assert.ok(handleNavigation, 'handleNavigation tidak ditemukan');
    assert.match(handleNavigation[0], /session\.onFix\(/);
    assert.match(handleNavigation[0], /NavigationEngine\.cardText\(alert\)/);
    assert.match(handleNavigation[0], /NavigationEngine\.spokenText\(alert\)/);
    assert.match(handleNavigation[0], /notificationsEnabled/);
    assert.match(handleNavigation[0], /voiceEnabled/);
  });

  check('rute native bertahan sebelum service hidup dan bisa dibersihkan', () => {
    assert.match(service, /static void setNavigationRoute\(String payloadJson\)/);
    assert.match(service, /static void setNavigationPreferences\(boolean notificationsEnabled, boolean voiceEnabled\)/);
    assert.match(service, /static void clearNavigationRoute\(\)/);
    assert.match(service, /pendingRouteJson/);
    assert.match(service, /applyPendingNavigation\(\)/);
  });

  check('TTS Bahasa Indonesia memakai AudioAttributes navigasi dan dihentikan rapi', () => {
    assert.match(service, /import android\.speech\.tts\.TextToSpeech;/);
    assert.match(service, /new Locale\("id", "ID"\)/);
    assert.match(service, /LANG_NOT_SUPPORTED/);
    assert.match(service, /AudioAttributes\.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE/);
    assert.match(service, /TextToSpeech\.QUEUE_FLUSH/);
    const stopSpeaking = service.match(/private void stopSpeaking\(\) \{[\s\S]*?\n    \}/);
    assert.ok(stopSpeaking, 'stopSpeaking tidak ditemukan');
    assert.match(stopSpeaking[0], /textToSpeech\.stop\(\)/);
    assert.match(service, /java\.util\.Locale/);
  });

  console.log('AllmovaTrackingPlugin.java');

  check('plugin mengekspos hasNativeNavigation/setNavigationRoute/clearNavigationRoute/updateNavigationPrefs', () => {
    for (const method of [
      'hasNativeNavigation',
      'setNavigationRoute',
      'clearNavigationRoute',
      'updateNavigationPrefs',
    ]) {
      assert.match(
        plugin,
        new RegExp(`@PluginMethod\\s+public void ${method}\\(PluginCall call\\)`),
        `${method} tidak diekspos`,
      );
    }
    assert.match(plugin, /AllmovaTrackingService\.setNavigationRoute\(payload\.toString\(\)\)/);
    assert.match(plugin, /AllmovaTrackingService\.clearNavigationRoute\(\)/);
    assert.match(plugin, /AllmovaTrackingService\.setNavigationPreferences\(/);
  });

  console.log('Web bridge & hook');

  check('nativeTrackingService feature-detect aman untuk APK lama', () => {
    assert.match(bridge, /hasNativeNavigation\(\): Promise<\{ available: boolean \}>/);
    assert.match(bridge, /export function hasNativeNavigation\(\): Promise<boolean>/);
    assert.match(bridge, /export async function setNativeNavigationRoute\(/);
    assert.match(bridge, /export async function clearNativeNavigationRoute\(\)/);
    assert.match(bridge, /export async function updateNativeNavigationPrefs\(/);
    const detect = bridge.match(/async function detectNativeNavigation\(\)[\s\S]*?\n\}/);
    assert.ok(detect, 'detectNativeNavigation tidak ditemukan');
    assert.match(detect[0], /catch \{/);
    assert.match(detect[0], /return false;/);
  });

  check('hook memakai mesin native bila ada dan mematikan pemicu JS', () => {
    assert.match(hook, /import \{[\s\S]*hasNativeNavigation[\s\S]*\} from '@\/lib\/nativeTrackingService'/);
    assert.match(hook, /buildNativeNavigationPayload\(route/);
    assert.match(hook, /void setNativeNavigationRoute\(payload\)/);
    assert.match(hook, /void clearNativeNavigationRoute\(\)/);
    assert.match(hook, /void updateNativeNavigationPrefs\(/);
    assert.match(hook, /if \(voiceEnabled && !nativeEngine\)/);
    assert.match(hook, /if \(!nativeEngine\) \{/);
    // The Fase A fallback must survive for old APKs and the web.
    assert.match(hook, /postTurnNotification\(event\)/);
    assert.match(hook, /announceTurnCue\(/);
  });

  console.log(`\n${checks} pemeriksaan lulus.`);
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
