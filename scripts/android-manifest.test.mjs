#!/usr/bin/env node
/**
 * Regression test for the Android notification wiring added in Fase 2.
 *
 * A startup force close happens when an APK built without
 * `google-services.json` still calls `PushNotifications.register()`:
 * `FirebaseMessaging.getInstance()` throws on Capacitor's plugin thread and the
 * bridge rethrows it as an uncaught RuntimeException. This test keeps the three
 * layers that prevent it honest:
 *
 * - the app manifest merges cleanly with the push/local notification plugins on
 *   Android 13/14 (permissions, exported components, foreground service type),
 * - `build.gradle` only applies the google-services plugin when the file exists,
 * - CI writes the file from `secrets.GOOGLE_SERVICES_JSON` (raw JSON or base64)
 *   and validates it before Gradle runs,
 * - the web layer registers through the native guard and never calls the raw
 *   plugin method.
 *
 * Usage: node scripts/android-manifest.test.mjs
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const read = (...parts) => readFileSync(path.join(root, ...parts), 'utf8');

const appManifest = read('android/app/src/main/AndroidManifest.xml');
const pushManifest = read(
  'node_modules/@capacitor/push-notifications/android/src/main/AndroidManifest.xml',
);
const localManifest = read(
  'node_modules/@capacitor/local-notifications/android/src/main/AndroidManifest.xml',
);
const appGradle = read('android/app/build.gradle');
const workflow = read('.github/workflows/build-apk.yml');
const androidIgnore = read('android/.gitignore');
const pushTs = read('src/lib/pushNotifications.ts');
const nativePlugin = read(
  'android/app/src/main/java/com/allmova/app/AllmovaNotificationsPlugin.java',
);

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hasPermission = (xml, name) =>
  new RegExp(`<uses-permission\\s+android:name="${escape(name)}"`).test(xml);

const componentBlock = (xml, tag, name) => {
  const match = xml.match(
    new RegExp(`<${tag}[\\s\\S]*?android:name="${escape(name)}"[\\s\\S]*?/>`),
  );
  return match ? match[0] : '';
};

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(`ok — ${name}`);
  } catch (error) {
    results.push(`FAIL — ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}

check('app manifest declares the Android 13/14 runtime permissions', () => {
  for (const permission of [
    'android.permission.INTERNET',
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION',
    'android.permission.ACCESS_BACKGROUND_LOCATION',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_LOCATION',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.WAKE_LOCK',
    'android.permission.RECEIVE_BOOT_COMPLETED',
    'android.permission.SCHEDULE_EXACT_ALARM',
  ]) {
    assert.ok(hasPermission(appManifest, permission), `AndroidManifest.xml is missing ${permission}`);
  }
  assert.equal(
    hasPermission(appManifest, 'android.permission.USE_EXACT_ALARM'),
    false,
    'USE_EXACT_ALARM is alarm-clock only and Play-policy restricted; SCHEDULE_EXACT_ALARM is the correct one',
  );
});

check('location foreground services declare their type for Android 14', () => {
  const tracking = componentBlock(appManifest, 'service', '.AllmovaTrackingService');
  assert.ok(tracking, 'AllmovaTrackingService is not declared');
  assert.match(tracking, /android:foregroundServiceType="location"/);
  assert.match(tracking, /android:exported="false"/);

  const fallback = componentBlock(
    appManifest,
    'service',
    'com.equimaps.capacitor_background_geolocation.BackgroundGeolocationService',
  );
  assert.match(fallback, /android:foregroundServiceType="location"/);
});

check('app manifest does not redeclare plugin notification components', () => {
  // Duplicated <service>/<receiver> entries are the classic source of a manifest
  // merger failure; the plugins already declare them.
  for (const name of [
    'com.capacitorjs.plugins.pushnotifications.MessagingService',
    'com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher',
    'com.capacitorjs.plugins.localnotifications.NotificationDismissReceiver',
    'com.capacitorjs.plugins.localnotifications.LocalNotificationRestoreReceiver',
  ]) {
    assert.equal(
      appManifest.includes(name),
      false,
      `AndroidManifest.xml redeclares ${name}; remove it and let the plugin merge`,
    );
  }
});

check('push plugin exposes only a non-exported MessagingService', () => {
  const service = componentBlock(
    pushManifest,
    'service',
    'com.capacitorjs.plugins.pushnotifications.MessagingService',
  );
  assert.ok(service, 'MessagingService is not declared by @capacitor/push-notifications');
  assert.match(service, /android:exported="false"/);
  assert.match(pushManifest, /com\.google\.firebase\.MESSAGING_EVENT/);
});

check('local notifications plugin declares its receivers and permissions', () => {
  for (const name of [
    'com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher',
    'com.capacitorjs.plugins.localnotifications.NotificationDismissReceiver',
  ]) {
    assert.ok(componentBlock(localManifest, 'receiver', name), `${name} is not declared`);
  }
  const restore = componentBlock(
    localManifest,
    'receiver',
    'com.capacitorjs.plugins.localnotifications.LocalNotificationRestoreReceiver',
  );
  assert.ok(restore, 'LocalNotificationRestoreReceiver is not declared');
  assert.match(restore, /android:exported="false"/);
  assert.match(localManifest, /android\.intent\.action\.BOOT_COMPLETED/);
  for (const permission of [
    'android.permission.RECEIVE_BOOT_COMPLETED',
    'android.permission.WAKE_LOCK',
    'android.permission.POST_NOTIFICATIONS',
  ]) {
    assert.ok(hasPermission(localManifest, permission), `local-notifications is missing ${permission}`);
  }
});

check('gradle applies google-services only when google-services.json exists', () => {
  assert.match(
    appGradle,
    /if \(googleServicesFile\.exists\(\) && googleServicesFile\.length\(\) > 0\)\s*\{\s*apply plugin: 'com\.google\.gms\.google-services'/,
  );
  assert.match(appGradle, /google-services plugin not applied/);
});

check('google-services.json is gitignored', () => {
  assert.match(androidIgnore, /^app\/google-services\.json$/m);
});

check('CI injects the secret before Gradle and validates the JSON', () => {
  const injectIndex = workflow.indexOf('Inject Firebase google-services.json');
  const gradleIndex = workflow.indexOf('./gradlew assembleRelease');
  assert.ok(injectIndex > 0, 'the injection step is missing');
  assert.ok(gradleIndex > injectIndex, 'the injection step must run before Gradle');

  assert.match(workflow, /GOOGLE_SERVICES_JSON: \$\{\{ secrets\.GOOGLE_SERVICES_JSON \}\}/);
  assert.match(workflow, /FIRST_CHAR/);
  assert.match(workflow, /FIRST_CHAR" = "\{"/);
  assert.match(workflow, /base64 -d/);
  assert.match(workflow, /JSON\.parse\(require\('fs'\)\.readFileSync\('\$DEST','utf8'\)\)/);
  assert.match(workflow, /has_google_services=true/);
  assert.match(workflow, /HAS_GOOGLE_SERVICES: \$\{\{ steps\.google_services\.outputs\.has_google_services \}\}/);
});

check('CI never prints the secret content', () => {
  assert.equal(workflow.includes('cat "$DEST"'), false);
  assert.equal(workflow.includes('echo "$SECRET_CONTENT"'), false);
  assert.equal(workflow.includes('echo "$GOOGLE_SERVICES_JSON"'), false);
});

check('web layer registers through the native guard, never the raw plugin method', () => {
  assert.equal(
    /^\s*(?:await\s+)?PushNotifications\.register\(/m.test(pushTs),
    false,
    'pushNotifications.ts must call the AllmovaNotifications.registerForPush wrapper',
  );
  assert.match(pushTs, /registerForPush\(\)/);
  assert.match(pushTs, /canRegisterForPush\(/);
});

check('native guard checks Firebase init and catches registration failures', () => {
  assert.match(nativePlugin, /void registerForPush\(PluginCall call\)/);
  assert.match(nativePlugin, /Class\.forName\("com\.google\.firebase\.FirebaseApp"\)/);
  assert.match(nativePlugin, /catch \(Throwable error\)/);
  assert.match(nativePlugin, /call\.reject\(/);
});

console.log(results.join('\n'));
if (process.exitCode) {
  console.error(`\n${results.filter((line) => line.startsWith('FAIL')).length} failing check(s).`);
}
