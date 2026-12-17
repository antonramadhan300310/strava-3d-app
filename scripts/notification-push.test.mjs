#!/usr/bin/env node
/**
 * Regression test for Fase 2 notifications.
 *
 * Covers the pure helpers behind the local workout reminder schedule
 * (`src/lib/workoutReminder.ts`) and the FCM payload/token handling
 * (`src/lib/pushNotifications.ts`). The Capacitor bridge and the Supabase
 * client are the only stubbed boundaries; every module under test is the real
 * source, transpiled on the fly.
 *
 * Usage: node scripts/notification-push.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-notification-test-'));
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

await writeFile(
  path.join(tempDir, 'supabase.mjs'),
  [
    'let client = null;',
    'export const getSupabaseClientOrNull = () => client;',
    'export const isSupabaseConfigured = false;',
    'export const setTestClient = (next) => { client = next; };',
    '',
  ].join('\n'),
);

// The transpiled modules live in the temp dir, so bare `@capacitor/core`
// imports resolve against this platform-boundary stub instead of the repo.
const capacitorCoreDir = path.join(tempDir, 'node_modules', '@capacitor', 'core');
await mkdir(capacitorCoreDir, { recursive: true });
await writeFile(
  path.join(capacitorCoreDir, 'package.json'),
  JSON.stringify({ name: '@capacitor/core', version: '0.0.0', type: 'module', main: 'index.mjs' }),
);
await writeFile(
  path.join(capacitorCoreDir, 'index.mjs'),
  [
    "export const Capacitor = { isNativePlatform: () => false, getPlatform: () => 'web' };",
    'export const registerPlugin = () => ({ isFirebaseConfigured: async () => ({ configured: false }) });',
    '',
  ].join('\n'),
);

const store = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    get length() {
      return store.size;
    },
    key: (index) => Array.from(store.keys())[index] ?? null,
  },
  dispatchEvent: () => true,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
};

for (const name of ['appEvents', 'userStorage', 'workoutReminder', 'pushNotifications']) {
  await transpile(name);
}

// The Edge Function imports no Deno globals at module scope (the server only
// starts when `Deno` exists), so the same helpers can be tested here.
const edgeSource = await readFile(
  path.join(root, 'supabase/functions/send-announcement-push/index.ts'),
  'utf8',
);
const { outputText: edgeOutput } = ts.transpileModule(edgeSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
await writeFile(path.join(tempDir, 'edgeSendAnnouncement.mjs'), edgeOutput);

const load = (name) => import(pathToFileURL(path.join(tempDir, `${name}.mjs`)).href);
const reminder = await load('workoutReminder');
const push = await load('pushNotifications');
const edge = await load('edgeSendAnnouncement');
const supabaseStub = await load('supabase');

const results = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => results.push({ name, ok: true }))
    .catch((error) => {
      results.push({ name, ok: false, error });
    });
}

// ---------------------------------------------------------------------------
// Workout reminder helpers
// ---------------------------------------------------------------------------
await test('parseReminderTime accepts HH:MM and 6:00, rejects out of range', () => {
  assert.deepEqual(reminder.parseReminderTime('06:30'), { hour: 6, minute: 30 });
  assert.deepEqual(reminder.parseReminderTime('6:05'), { hour: 6, minute: 5 });
  assert.deepEqual(reminder.parseReminderTime(' 18.45 '), { hour: 18, minute: 45 });
  assert.equal(reminder.parseReminderTime('24:00'), null);
  assert.equal(reminder.parseReminderTime('06:60'), null);
  assert.equal(reminder.parseReminderTime('pagi'), null);
  assert.equal(reminder.parseReminderTime(600), null);
});

await test('sanitizeWorkoutReminder clamps, de-duplicates and sorts weekdays', () => {
  const safe = reminder.sanitizeWorkoutReminder({
    enabled: true,
    hour: 99,
    minute: -5,
    weekdays: [5, 1, 5, 9, 0, 3],
  });
  assert.deepEqual(safe, { enabled: true, hour: 23, minute: 0, weekdays: [1, 3, 5] });

  const fromTime = reminder.sanitizeWorkoutReminder({ enabled: true, time: '07:15' });
  assert.equal(fromTime.hour, 7);
  assert.equal(fromTime.minute, 15);

  assert.deepEqual(reminder.sanitizeWorkoutReminder(null), {
    enabled: false,
    hour: 6,
    minute: 0,
    weekdays: [1, 2, 3, 4, 5],
  });
  assert.deepEqual(reminder.sanitizeWorkoutReminder({ enabled: false, weekdays: [] }).weekdays, []);
});

await test('capacitorWeekday maps ISO Monday..Sunday to Date.getDay semantics', () => {
  assert.equal(reminder.capacitorWeekday(1), 2); // Monday
  assert.equal(reminder.capacitorWeekday(6), 7); // Saturday
  assert.equal(reminder.capacitorWeekday(7), 1); // Sunday
});

await test('buildReminderSchedule creates one weekly alarm per selected day', () => {
  const schedule = reminder.buildReminderSchedule({
    enabled: true,
    hour: 6,
    minute: 30,
    weekdays: [1, 7],
  });
  assert.equal(schedule.length, 2);
  assert.deepEqual(
    schedule.map((entry) => entry.schedule.on),
    [
      { weekday: 2, hour: 6, minute: 30 },
      { weekday: 1, hour: 6, minute: 30 },
    ],
  );
  assert.deepEqual(
    schedule.map((entry) => entry.id),
    [4311, 4317],
  );
  assert.ok(schedule.every((entry) => entry.schedule.repeats === true));
  assert.ok(schedule.every((entry) => entry.schedule.allowWhileIdle === true));
  assert.equal(reminder.buildReminderSchedule({ enabled: false, hour: 6, minute: 0, weekdays: [1] }).length, 0);
  assert.equal(reminder.buildReminderSchedule({ enabled: true, hour: 6, minute: 0, weekdays: [] }).length, 0);
});

await test('nextReminderAt returns today, later this week, or next week', () => {
  // Thursday 2026-12-17 (ISO weekday 4), local time.
  const thursdayMorning = new Date(2026, 11, 17, 5, 0, 0);
  const today = reminder.nextReminderAt(
    { enabled: true, hour: 6, minute: 0, weekdays: [4] },
    thursdayMorning,
  );
  assert.equal(new Date(today).getTime(), new Date(2026, 11, 17, 6, 0, 0).getTime());

  const thursdayEvening = new Date(2026, 11, 17, 7, 0, 0);
  const nextWeek = reminder.nextReminderAt(
    { enabled: true, hour: 6, minute: 0, weekdays: [4] },
    thursdayEvening,
  );
  assert.equal(new Date(nextWeek).getTime(), new Date(2026, 11, 24, 6, 0, 0).getTime());

  const monday = reminder.nextReminderAt(
    { enabled: true, hour: 6, minute: 0, weekdays: [1, 5] },
    thursdayMorning,
  );
  assert.equal(new Date(monday).getTime(), new Date(2026, 11, 18, 6, 0, 0).getTime());

  assert.equal(
    reminder.nextReminderAt({ enabled: false, hour: 6, minute: 0, weekdays: [1] }, thursdayMorning),
    null,
  );
});

await test('formatReminderDays summarises the selection', () => {
  assert.equal(reminder.formatReminderDays([1, 2, 3, 4, 5]), 'Senin–Jumat');
  assert.equal(reminder.formatReminderDays([7, 6, 5, 4, 3, 2, 1]), 'Setiap hari');
  assert.equal(reminder.formatReminderDays([3, 1, 5, 3]), 'Sen, Rab, Jum');
  assert.equal(reminder.formatReminderDays([]), 'Belum ada hari dipilih');
});

await test('buildTestReminder fires ~3 seconds later', () => {
  const now = Date.UTC(2026, 11, 17, 6, 0, 0);
  const test = reminder.buildTestReminder(now, 3000);
  assert.equal(test.id, reminder.REMINDER_TEST_NOTIFICATION_ID);
  assert.equal(test.schedule.at.getTime(), now + 3000);
  assert.match(test.title, /Tes Pengingat/);
});

await test('saveWorkoutReminder persists sanitized settings when native scheduling is absent', async () => {
  const saved = await reminder.saveWorkoutReminder('user-7', {
    enabled: true,
    hour: 6,
    minute: 15,
    weekdays: [2, 2, 9],
  });
  assert.deepEqual(saved.settings, { enabled: true, hour: 6, minute: 15, weekdays: [2] });
  assert.deepEqual(saved.result, { scheduled: 0, permission: false });
  assert.deepEqual(
    JSON.parse(store.get('tracker3d_workout_reminder_v1_user-7')),
    saved.settings,
  );
});

// ---------------------------------------------------------------------------
// Push payload helpers
// ---------------------------------------------------------------------------
await test('isPushToken rejects short or whitespace-bearing tokens', () => {
  assert.equal(push.isPushToken('a'.repeat(40)), true);
  assert.equal(push.isPushToken('short'), false);
  assert.equal(push.isPushToken(`abc def ${'x'.repeat(30)}`), false);
  assert.equal(push.isPushToken(null), false);
});

await test('buildPushTokenRow builds a valid row and normalises the platform', () => {
  const now = Date.UTC(2026, 11, 17, 6, 0, 0);
  const row = push.buildPushTokenRow('user-1', 'f'.repeat(50), 'ios', now);
  assert.deepEqual(row, {
    user_id: 'user-1',
    token: 'f'.repeat(50),
    platform: 'ios',
    updated_at: new Date(now).toISOString(),
  });
  assert.equal(push.buildPushTokenRow('user-1', 'f'.repeat(50), 'windows').platform, 'android');
  assert.equal(push.buildPushTokenRow(null, 'f'.repeat(50)), null);
  assert.equal(push.buildPushTokenRow('user-1', 'bad token'), null);
});

await test('parsePushActionData accepts ota_check, safe url and tab targets', () => {
  assert.deepEqual(push.parsePushActionData({ action_type: 'ota_check' }), {
    actionType: 'ota_check',
    actionUrl: null,
    tab: null,
  });
  assert.deepEqual(
    push.parsePushActionData({
      action_type: 'url',
      action_url: 'https://allmova.vercel.app/tutorial',
    }),
    {
      actionType: 'url',
      actionUrl: 'https://allmova.vercel.app/tutorial',
      tab: null,
    },
  );
  assert.deepEqual(push.parsePushActionData({ action_type: 'tab', action_url: '#/activities' }), {
    actionType: 'tab',
    actionUrl: 'activities',
    tab: 'activities',
  });
  assert.equal(push.parsePushActionData({ action_type: 'url', action_url: 'javascript:alert(1)' }).actionType, null);
  assert.equal(push.parsePushActionData({ action_type: 'tab', action_url: 'settings' }).actionType, null);
  assert.equal(push.parsePushActionData({ action_type: 'explode' }).actionType, null);
  assert.equal(push.parsePushActionData(null).actionType, null);
});

await test('buildAnnouncementPushPayload keeps only safe action data', () => {
  assert.deepEqual(
    push.buildAnnouncementPushPayload({
      title: '  Pembaruan  ',
      body: ' Versi baru tersedia ',
      actionType: 'OTA_CHECK',
    }),
    {
      title: 'Pembaruan',
      body: 'Versi baru tersedia',
      data: { action_type: 'ota_check' },
    },
  );
  assert.deepEqual(
    push.buildAnnouncementPushPayload({
      title: '',
      body: 'Isi',
      actionType: 'url',
      actionUrl: 'https://example.com/x',
    }),
    {
      title: 'ALLMOVA',
      body: 'Isi',
      data: { action_type: 'url', action_url: 'https://example.com/x' },
    },
  );
  assert.deepEqual(
    push.buildAnnouncementPushPayload({
      body: 'Isi',
      actionType: 'tab',
      actionUrl: 'tab:routes',
    }).data,
    { action_type: 'tab', action_url: 'routes' },
  );
  assert.equal(push.buildAnnouncementPushPayload({ body: '   ' }), null);
  assert.deepEqual(push.buildAnnouncementPushPayload({ body: 'Isi', actionType: 'url', actionUrl: 'ftp://x' }).data, {});
});

await test('isUnregisteredTokenError flags FCM UNREGISTERED and 404 only', () => {
  assert.equal(push.isUnregisteredTokenError(404, {}), true);
  assert.equal(
    push.isUnregisteredTokenError(400, {
      error: { details: [{ errorCode: 'UNREGISTERED' }] },
    }),
    true,
  );
  assert.equal(push.isUnregisteredTokenError(500, { error: 'backend' }), false);
});

await test('canRegisterForPush only allows native builds with Firebase configured', () => {
  assert.equal(push.canRegisterForPush(true, true), true);
  assert.equal(push.canRegisterForPush(true, false), false);
  assert.equal(push.canRegisterForPush(true, null), false);
  assert.equal(push.canRegisterForPush(false, true), false);
});

await test('startPushNotifications is a no-op outside a native app', async () => {
  const stop = await push.startPushNotifications({ userId: 'user-1' });
  assert.equal(typeof stop, 'function');
  stop();
});

// ---------------------------------------------------------------------------
// Token storage against a fake Supabase boundary
// ---------------------------------------------------------------------------
function fakeClient() {
  const calls = [];
  const client = {
    calls,
    from(table) {
      return {
        upsert(row, options) {
          calls.push({ op: 'upsert', table, row, options });
          return Promise.resolve({ error: null });
        },
        insert(row) {
          calls.push({ op: 'insert', table, row });
          return Promise.resolve({ error: null });
        },
        delete() {
          const filters = {};
          const builder = {
            eq(column, value) {
              filters[column] = value;
              if (column === 'token') return builder;
              calls.push({ op: 'delete', table, filters: { ...filters } });
              return Promise.resolve({ error: null });
            },
          };
          return builder;
        },
      };
    },
  };
  return client;
}

await test('savePushToken stores the row and releasePushToken removes it', async () => {
  const client = fakeClient();
  supabaseStub.setTestClient(client);
  const token = 'd'.repeat(60);

  assert.equal(await push.savePushToken('user-9', token), true);
  const upsert = client.calls.find((call) => call.op === 'upsert');
  assert.equal(upsert.table, 'user_push_tokens');
  assert.equal(upsert.row.user_id, 'user-9');
  assert.equal(upsert.row.token, token);
  assert.deepEqual(upsert.options, { onConflict: 'token' });
  assert.equal(store.get('allmova_push_token_v1_user-9'), token);

  await push.releasePushToken('user-9');
  const removed = client.calls.find((call) => call.op === 'delete');
  assert.deepEqual(removed.filters, { token, user_id: 'user-9' });
  assert.equal(store.has('allmova_push_token_v1_user-9'), false);

  supabaseStub.setTestClient(null);
});

await test('savePushToken is a no-op without an account or a client', async () => {
  supabaseStub.setTestClient(null);
  assert.equal(await push.savePushToken('user-1', 'e'.repeat(60)), false);
  assert.equal(await push.savePushToken(null, 'e'.repeat(60)), false);
});

// ---------------------------------------------------------------------------
// Edge Function helpers (FCM v1 payload + Database Webhook normalisation)
// ---------------------------------------------------------------------------
await test('normalizeAnnouncement accepts only an active INSERT row', () => {
  const insert = edge.normalizeAnnouncement({
    type: 'INSERT',
    schema: 'public',
    table: 'announcements',
    record: {
      title: 'Baru',
      body: 'Isi pengumuman',
      is_active: true,
      action_type: 'url',
      action_url: 'https://allmova.vercel.app/tutorial',
    },
  });
  assert.deepEqual(insert, {
    title: 'Baru',
    body: 'Isi pengumuman',
    actionType: 'url',
    actionUrl: 'https://allmova.vercel.app/tutorial',
  });

  assert.equal(
    edge.normalizeAnnouncement({ type: 'UPDATE', record: { body: 'Isi', is_active: true } }),
    null,
  );
  assert.equal(
    edge.normalizeAnnouncement({ type: 'INSERT', record: { body: 'Isi', is_active: false } }),
    null,
  );
  assert.equal(edge.normalizeAnnouncement({ type: 'INSERT', record: { body: '   ' } }), null);
  assert.equal(
    edge.normalizeAnnouncement({ type: 'INSERT', table: 'profiles', record: { body: 'Isi' } }),
    null,
  );

  const tab = edge.normalizeAnnouncement({
    record: { body: 'Isi', action_type: 'tab', action_url: 'tab:record' },
  });
  assert.equal(tab.actionType, 'tab');
  assert.equal(tab.actionUrl, 'record');

  const unsafe = edge.normalizeAnnouncement({
    record: { body: 'Isi', action_type: 'url', action_url: 'javascript:alert(1)' },
  });
  assert.equal(unsafe.actionType, null);
  assert.equal(unsafe.body, 'Isi');
});

await test('buildFcmMessage targets the high-priority allmova_general channel', () => {
  const message = edge.buildPushMessage({
    title: 'Pembaruan',
    body: 'Versi baru',
    actionType: 'ota_check',
    actionUrl: null,
  });
  assert.deepEqual(message.data, { action_type: 'ota_check' });

  const fcm = edge.buildFcmMessage('device-token', message);
  assert.equal(fcm.message.token, 'device-token');
  assert.deepEqual(fcm.message.notification, { title: 'Pembaruan', body: 'Versi baru' });
  assert.deepEqual(fcm.message.data, { action_type: 'ota_check' });
  assert.equal(fcm.message.android.priority, 'HIGH');
  assert.equal(fcm.message.android.notification.channel_id, 'allmova_general');
});

const failed = results.filter((entry) => !entry.ok);
for (const entry of results) {
  console.log(`${entry.ok ? 'ok' : 'FAIL'} — ${entry.name}`);
  if (!entry.ok) console.error(entry.error);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);

await rm(tempDir, { recursive: true, force: true });
if (failed.length > 0) process.exit(1);
