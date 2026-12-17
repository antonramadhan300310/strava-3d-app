#!/usr/bin/env node
/**
 * Regression test for the admin announcement bell (`src/lib/announcements.ts`).
 *
 * The bell reads `public.announcements` written by the admin panel, so the
 * mapper has to survive the column aliases that panel uses (`message`,
 * `published_at`, …), drop inactive/empty rows, sort newest first and count
 * what arrived after the last time the sheet was opened.
 *
 * Only the Supabase client factory is stubbed (the network boundary); every
 * module under test is the real source, transpiled on the fly.
 *
 * Usage: node scripts/announcements.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-announcements-test-'));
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

// The test only reads; an unconfigured project is the offline path. A fake
// client can be injected to exercise the Realtime subscription.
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
};

await transpile('subscription');
await transpile('userStorage');
await transpile('announcements');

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
    ANNOUNCEMENT_LIMIT,
    toAnnouncement,
    toAnnouncements,
    countUnseen,
    newestAnnouncementAt,
    readLastSeenAnnouncementAt,
    writeLastSeenAnnouncementAt,
    formatAnnouncementTime,
    fetchAnnouncements,
    isSafeAnnouncementUrl,
    resolveAnnouncementTab,
    announcementActionLabel,
    applyAnnouncementChange,
    subscribeToAnnouncementChanges,
  } = await import(pathToFileURL(path.join(tempDir, 'announcements.mjs')).href);
  const { setTestClient } = await import(
    pathToFileURL(path.join(tempDir, 'supabase.mjs')).href
  );

  const NEWER = Date.parse('2026-11-27T04:00:00.123Z');
  const OLDER = Date.parse('2026-11-20T09:30:00Z');

  await check('the admin row maps to a notification', () => {
    const entry = toAnnouncement({
      id: 'a1',
      title: 'Selamat datang',
      body: 'Filter GPS baru sudah aktif.',
      created_at: '2026-11-27 04:00:00.123456+00',
      is_active: true,
    });
    assert.equal(entry.id, 'a1');
    assert.equal(entry.title, 'Selamat datang');
    assert.equal(entry.body, 'Filter GPS baru sudah aktif.');
    assert.equal(entry.createdAtMs, NEWER);
    assert.equal(entry.kind, 'info');
  });

  await check('column aliases from the panel are accepted', () => {
    const entry = toAnnouncement({
      id: 7,
      heading: 'Promo Pro',
      message: 'Diskon 30% minggu ini.',
      level: 'promo',
      published_at: '2026-11-20T09:30:00+00:00',
    });
    assert.equal(entry.id, '7');
    assert.equal(entry.title, 'Promo Pro');
    assert.equal(entry.body, 'Diskon 30% minggu ini.');
    assert.equal(entry.createdAtMs, OLDER);
    assert.equal(entry.kind, 'promo');
  });

  await check('an unknown level falls back to info', () => {
    const entry = toAnnouncement({ title: 'Halo', level: 'urgent' });
    assert.equal(entry.kind, 'info');
  });

  await check('inactive and empty rows are dropped', () => {
    assert.equal(toAnnouncement({ title: 'Lama', is_active: false }), null);
    assert.equal(toAnnouncement({ is_active: true }), null);
    assert.equal(toAnnouncement({ title: '   ', body: '  ' }), null);
  });

  await check('a row without a title borrows the start of the body', () => {
    const entry = toAnnouncement({ body: 'Pesan penting dari admin.' });
    assert.equal(entry.title, 'Pesan penting dari admin.');
  });

  await check('the list is newest first and capped', () => {
    const rows = Array.from({ length: ANNOUNCEMENT_LIMIT + 5 }, (_, index) => ({
      id: `row-${index}`,
      title: `Pengumuman ${index}`,
      created_at: new Date(Date.parse('2026-11-01T00:00:00Z') + index * 3600_000).toISOString(),
    }));
    const list = toAnnouncements(rows);
    assert.equal(list.length, ANNOUNCEMENT_LIMIT);
    assert.equal(list[0].id, `row-${ANNOUNCEMENT_LIMIT + 4}`);
    for (let index = 1; index < list.length; index += 1) {
      assert.ok(list[index - 1].createdAtMs >= list[index].createdAtMs);
    }
  });

  await check('unseen counts only what arrived after the last visit', () => {
    const list = [
      { id: 'new', title: 'Baru', body: '', createdAtMs: NEWER, kind: 'info' },
      { id: 'old', title: 'Lama', body: '', createdAtMs: OLDER, kind: 'info' },
      { id: 'undated', title: 'Tanpa tanggal', body: '', createdAtMs: null, kind: 'info' },
    ];
    assert.equal(countUnseen(list, null), 3);
    assert.equal(countUnseen(list, OLDER), 1);
    assert.equal(countUnseen(list, NEWER), 0);
    assert.equal(newestAnnouncementAt(list), NEWER);
    assert.equal(newestAnnouncementAt([{ createdAtMs: null }]), null);
  });

  await check('the last seen timestamp is stored per account', () => {
    writeLastSeenAnnouncementAt('user-a', NEWER);
    assert.equal(readLastSeenAnnouncementAt('user-a'), NEWER);
    assert.equal(readLastSeenAnnouncementAt('user-b'), null);

    // A value that is not a timestamp must not hide the badge forever.
    writeLastSeenAnnouncementAt('user-c', Number.NaN);
    assert.equal(readLastSeenAnnouncementAt('user-c'), null);
    assert.equal(readLastSeenAnnouncementAt(null), null);
  });

  await check('the relative time reads naturally in Indonesian', () => {
    const now = NEWER;
    assert.equal(formatAnnouncementTime(now - 10_000, now), 'Baru saja');
    assert.equal(formatAnnouncementTime(now - 5 * 60_000, now), '5 menit lalu');
    assert.equal(formatAnnouncementTime(now - 3 * 3600_000, now), '3 jam lalu');
    assert.equal(formatAnnouncementTime(now - 30 * 3600_000, now), 'Kemarin');
    assert.match(formatAnnouncementTime(now - 90 * 24 * 3600_000, now), /2026/);
    assert.equal(formatAnnouncementTime(null, now), '');
  });

  await check('action columns map to a CTA', () => {
    const entry = toAnnouncement({
      id: 'ota-1',
      title: 'Pembaruan ALLMOVA',
      body: 'Versi baru tersedia.',
      kind: 'ota',
      action_type: 'ota_check',
      action_label: 'Cek Pembaruan',
      created_at: '2026-11-27T04:00:00Z',
    });
    assert.equal(entry.kind, 'ota');
    assert.equal(entry.actionType, 'ota_check');
    assert.equal(entry.actionUrl, null);
    assert.equal(entry.actionLabel, 'Cek Pembaruan');
    assert.equal(announcementActionLabel(entry), 'Cek Pembaruan');
  });

  await check('a URL-only row still becomes a link card', () => {
    const entry = toAnnouncement({
      title: 'Panduan',
      action_url: 'https://allmova.vercel.app/tutorial',
    });
    assert.equal(entry.actionType, 'url');
    assert.equal(entry.actionUrl, 'https://allmova.vercel.app/tutorial');
    assert.equal(entry.actionLabel, null);
    assert.equal(announcementActionLabel(entry), 'Buka Tautan');
  });

  await check('tab targets are normalised and validated', () => {
    for (const [raw, expected] of [
      ['routes', 'routes'],
      ['/routes', 'routes'],
      ['#/record', 'record'],
      ['tab:activities', 'activities'],
      ['TAB:ROUTES', 'routes'],
    ]) {
      assert.equal(resolveAnnouncementTab(raw), expected);
    }
    assert.equal(resolveAnnouncementTab('settings'), null);
    assert.equal(resolveAnnouncementTab(null), null);

    const entry = toAnnouncement({ title: 'Lihat rute', action_type: 'tab', action_url: '/routes' });
    assert.equal(entry.actionType, 'tab');
    assert.equal(entry.actionUrl, 'routes');
    assert.equal(announcementActionLabel(entry), 'Buka');

    const broken = toAnnouncement({ title: 'Rusak', action_type: 'tab', action_url: 'nope' });
    assert.equal(broken.actionType, null);
    assert.equal(broken.actionUrl, null);
  });

  await check('unsafe or unusable CTAs are dropped', () => {
    assert.equal(isSafeAnnouncementUrl('https://example.com'), true);
    assert.equal(isSafeAnnouncementUrl('http://example.com'), true);
    assert.equal(isSafeAnnouncementUrl('javascript:alert(1)'), false);
    assert.equal(isSafeAnnouncementUrl('  '), false);
    assert.equal(isSafeAnnouncementUrl(null), false);

    const unsafe = toAnnouncement({
      title: 'X',
      action_type: 'url',
      action_url: 'javascript:alert(1)',
    });
    assert.equal(unsafe.actionType, null);
    assert.equal(unsafe.actionUrl, null);
    assert.equal(unsafe.actionLabel, null);

    const unknown = toAnnouncement({ title: 'X', action_type: 'download' });
    assert.equal(unknown.actionType, null);
    assert.equal(announcementActionLabel(unknown), null);
  });

  await check('rows without action columns keep working', () => {
    const entry = toAnnouncement({ id: 'old', title: 'Lama', body: 'Tanpa aksi' });
    assert.equal(entry.actionType, null);
    assert.equal(entry.actionUrl, null);
    assert.equal(entry.actionLabel, null);
    assert.equal(announcementActionLabel(entry), null);
  });

  const card = (id, createdAtMs) => ({
    id,
    title: id,
    body: '',
    createdAtMs,
    kind: 'info',
    actionType: null,
    actionUrl: null,
    actionLabel: null,
  });

  await check('a realtime INSERT/UPDATE keeps the list sorted', () => {
    const base = [card('a', OLDER)];
    const inserted = applyAnnouncementChange(base, {
      eventType: 'INSERT',
      newRow: { id: 'b', title: 'Baru', created_at: new Date(NEWER).toISOString() },
      oldRow: {},
    });
    assert.deepEqual(inserted.map((entry) => entry.id), ['b', 'a']);

    const updated = applyAnnouncementChange(inserted, {
      eventType: 'UPDATE',
      newRow: { id: 'a', title: 'Diperbarui', created_at: new Date(NEWER + 1000).toISOString() },
      oldRow: { id: 'a' },
    });
    assert.deepEqual(updated.map((entry) => entry.id), ['a', 'b']);
    assert.equal(updated[0].title, 'Diperbarui');
  });

  await check('deactivating or deleting a row removes it from the badge', () => {
    const base = [card('a', OLDER), card('b', NEWER)];
    const deactivated = applyAnnouncementChange(base, {
      eventType: 'UPDATE',
      newRow: { id: 'a', is_active: false, title: 'Lama' },
      oldRow: { id: 'a' },
    });
    assert.deepEqual(deactivated.map((entry) => entry.id), ['b']);

    const deleted = applyAnnouncementChange(base, {
      eventType: 'DELETE',
      newRow: null,
      oldRow: { id: 'b' },
    });
    assert.deepEqual(deleted.map((entry) => entry.id), ['a']);

    assert.strictEqual(
      applyAnnouncementChange(base, { eventType: 'DELETE', newRow: null, oldRow: {} }),
      base,
    );
  });

  await check('realtime events respect the list cap', () => {
    const base = [card('a', OLDER)];
    const next = applyAnnouncementChange(
      base,
      {
        eventType: 'INSERT',
        newRow: { id: 'b', title: 'Baru', created_at: new Date(NEWER).toISOString() },
        oldRow: {},
      },
      1,
    );
    assert.deepEqual(next.map((entry) => entry.id), ['b']);
  });

  await check('the realtime channel is subscribed and cleaned up', () => {
    const events = [];
    let removed = null;
    const fakeClient = {
      channel(name) {
        const channel = {
          name,
          handlers: [],
          on(event, filter, callback) {
            this.handlers.push({ event, filter, callback });
            return this;
          },
          subscribe() {
            return this;
          },
        };
        fakeClient.lastChannel = channel;
        return channel;
      },
      removeChannel(channel) {
        removed = channel;
        return Promise.resolve('ok');
      },
    };

    setTestClient(fakeClient);
    const unsubscribe = subscribeToAnnouncementChanges((change) => events.push(change));
    const channel = fakeClient.lastChannel;
    assert.equal(channel.name, 'announcements-realtime');
    assert.equal(channel.handlers.length, 1);
    assert.equal(channel.handlers[0].event, 'postgres_changes');
    assert.deepEqual(channel.handlers[0].filter, {
      event: '*',
      schema: 'public',
      table: 'announcements',
    });

    channel.handlers[0].callback({
      eventType: 'INSERT',
      new: { id: 'rt', title: 'Realtime' },
      old: {},
    });
    channel.handlers[0].callback({ eventType: 'DELETE', new: {}, old: { id: 'rt' } });
    channel.handlers[0].callback({ eventType: 'PING' });
    assert.deepEqual(events.map((entry) => entry.eventType), ['INSERT', 'DELETE']);
    assert.equal(events[0].newRow.id, 'rt');
    assert.equal(events[1].oldRow.id, 'rt');

    unsubscribe();
    assert.equal(removed, channel);

    // Unconfigured project: subscribing is a no-op, never a throw.
    setTestClient(null);
    assert.equal(typeof subscribeToAnnouncementChanges(() => {}), 'function');
  });

  await check('an unconfigured project shows an empty inbox, not an error', async () => {
    assert.deepEqual(await fetchAnnouncements(), []);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Announcement tests FAILED' : 'Announcement tests passed');
