#!/usr/bin/env node
/**
 * Regression test for ALLMOVA Beacon (`src/lib/beaconService.ts`).
 *
 * - tokens are 16–20 URL-safe alphanumerics, generated without modulo bias,
 * - track and planned-route payloads are downsampled to ≤ 150 points with the
 *   first/last point preserved and invalid fixes dropped,
 * - the public link is `<base>?t=<token>` and the WhatsApp message carries it,
 * - every Supabase write is best-effort: an offline start still yields a link,
 *   and the next update recreates the row with the whole accumulated track.
 *
 * Only the Supabase client factory is stubbed (the network boundary); every
 * module under test is the real source, transpiled on the fly.
 *
 * Usage: node scripts/beacon.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-beacon-test-'));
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

await transpile('beaconService');

const { setTestClient } = await import(
  pathToFileURL(path.join(tempDir, 'supabase.mjs')).href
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

/** Supabase query-builder stand-in with per-call outcome control. */
function makeClient({
  insertError = null,
  updateError = null,
  upsertError = null,
  authUser = 'user-t',
  authError = null,
} = {}) {
  const calls = [];
  const client = {
    calls,
    auth: {
      async getUser() {
        calls.push({ op: 'getUser' });
        return { data: { user: authUser ? { id: authUser } : null }, error: authError };
      },
    },
    from(table) {
      return {
        insert(row) {
          calls.push({ op: 'insert', table, row });
          return Promise.resolve({ error: insertError });
        },
        update(row) {
          return {
            eq(column, value) {
              calls.push({ op: 'update', table, row, column, value });
              return Promise.resolve({ error: updateError });
            },
          };
        },
        upsert(row, options) {
          calls.push({ op: 'upsert', table, row, options });
          return Promise.resolve({ error: upsertError });
        },
      };
    },
  };
  return client;
}

try {
  const {
    BEACON_DEFAULT_BASE_URL,
    BEACON_LOGIN_REQUIRED_MESSAGE,
    BEACON_MAX_POINTS,
    BEACON_UNCONFIGURED_MESSAGE,
    BEACON_UPDATE_INTERVAL_MS,
    beaconPayloadSizeBytes,
    buildBeaconShareUrl,
    buildBeaconWhatsAppUrl,
    clampBeaconTokenLength,
    createBeaconToken,
    downsampleLatLngPoints,
    downsamplePlannedRoute,
    downsampleTrackPoints,
    finishBeaconSession,
    formatBeaconShareMessage,
    readBatteryPercent,
    resetBeaconSessions,
    resolveBeaconBaseUrl,
    startBeaconSession,
    updateBeaconSession,
  } = await import(pathToFileURL(path.join(tempDir, 'beaconService.mjs')).href);

  await check('token: default is 16–20 URL-safe alphanumerics', () => {
    const token = createBeaconToken();
    assert.match(token, /^[A-Za-z0-9]{16,20}$/);
    assert.equal(token.length, 18);
  });

  await check('token: length is clamped to 16–20', () => {
    assert.equal(clampBeaconTokenLength(4), 16);
    assert.equal(clampBeaconTokenLength(99), 20);
    assert.equal(createBeaconToken(4).length, 16);
    assert.equal(createBeaconToken(99).length, 20);
    assert.equal(createBeaconToken(Number.NaN).length, 18);
  });

  await check('token: injected random bytes are mapped deterministically', () => {
    const zeros = () => new Uint8Array(64);
    assert.equal(createBeaconToken(16, zeros), 'A'.repeat(16));
    // 0..31 -> A..Z then a..f (62-char alphabet).
    const ascending = () => Uint8Array.from({ length: 64 }, (_, index) => index % 62);
    assert.equal(
      createBeaconToken(16, ascending),
      'ABCDEFGHIJKLMNOP',
    );
  });

  await check('token: rejected bytes are skipped without modulo bias', () => {
    // The first four bytes are >= 248 (rejected), then 0, 1, 2 … are used.
    const tricky = () => {
      const bytes = new Uint8Array(64);
      bytes[0] = 248;
      bytes[1] = 255;
      bytes[2] = 250;
      bytes[3] = 249;
      for (let index = 4; index < 64; index += 1) bytes[index] = index - 4;
      return bytes;
    };
    assert.equal(createBeaconToken(16, tricky), 'ABCDEFGHIJKLMNOP');
  });

  await check('token: a hostile random source still yields a usable token', () => {
    const allRejected = () => new Uint8Array(64).fill(255);
    const token = createBeaconToken(16, allRejected);
    assert.match(token, /^[A-Za-z0-9]{16}$/);
  });

  await check('token: 500 generated tokens are unique', () => {
    const seen = new Set();
    for (let index = 0; index < 500; index += 1) seen.add(createBeaconToken());
    assert.equal(seen.size, 500);
  });

  const straightLine = (count) =>
    Array.from({ length: count }, (_, index) => [
      -6.9 + index * 0.0001,
      107.6 + index * 0.0001,
      index,
    ]);

  await check('downsample: empty and invalid input becomes an empty list', () => {
    assert.deepEqual(downsampleTrackPoints(null), []);
    assert.deepEqual(downsampleTrackPoints(undefined), []);
    assert.deepEqual(downsampleTrackPoints([]), []);
    assert.deepEqual(
      downsampleTrackPoints([
        [Number.NaN, 1],
        [200, 107],
        [-6.9],
        [-6.9, 107.6],
      ]),
      [[-6.9, 107.6]],
    );
  });

  await check('downsample: a short track is untouched except rounding', () => {
    const points = [
      [-6.917512345, 107.619154321],
      [-6.918, 107.62],
    ];
    assert.deepEqual(downsampleTrackPoints(points), [
      [-6.91751, 107.61915],
      [-6.918, 107.62],
    ]);
  });

  await check('downsample: caps at 150 points and keeps first + last', () => {
    const input = straightLine(5000);
    const output = downsampleTrackPoints(input);
    assert.equal(output.length, BEACON_MAX_POINTS);
    assert.equal(BEACON_MAX_POINTS, 150);
    assert.deepEqual(output[0], [Number(input[0][0].toFixed(5)), Number(input[0][1].toFixed(5))]);
    const last = input[input.length - 1];
    assert.deepEqual(output[output.length - 1], [
      Number(last[0].toFixed(5)),
      Number(last[1].toFixed(5)),
    ]);
    assert.ok(Math.abs(output[0][0] - output[1][0]) > 0);
  });

  await check('downsample: consecutive duplicate points are collapsed', () => {
    assert.deepEqual(
      downsampleTrackPoints([
        [-6.9, 107.6],
        [-6.9, 107.6],
        [-6.90002, 107.6],
      ]),
      [
        [-6.9, 107.6],
        [-6.90002, 107.6],
      ],
    );
  });

  await check('downsample: planned route shares the same cap', () => {
    const output = downsamplePlannedRoute(straightLine(400));
    assert.equal(output.length, BEACON_MAX_POINTS);
    assert.deepEqual(downsamplePlannedRoute([]), []);
    assert.deepEqual(downsampleLatLngPoints(straightLine(3), 2).length, 2);
  });

  await check('payload stays a few KB with a full track and planned route', () => {
    const payload = {
      lat: -6.9,
      lng: 107.6,
      speedKmh: 12.4,
      distanceM: 18234,
      durationSec: 4321,
      batteryPct: 87,
      status: 'active',
      track_points: downsampleTrackPoints(straightLine(2000)),
      planned_route: downsamplePlannedRoute(straightLine(2000)),
    };
    const size = beaconPayloadSizeBytes(payload);
    assert.ok(size < 8000, `payload was ${size} bytes`);
    const trackOnly = beaconPayloadSizeBytes({ track_points: payload.track_points });
    assert.ok(trackOnly < 5000, `track was ${trackOnly} bytes`);
  });

  await check('share URL: default base is the ALLMOVA beacon page', () => {
    assert.equal(BEACON_DEFAULT_BASE_URL, 'https://allmova.vercel.app/beacon');
    assert.equal(resolveBeaconBaseUrl(), BEACON_DEFAULT_BASE_URL);
    assert.equal(buildBeaconShareUrl('abc123'), 'https://allmova.vercel.app/beacon?t=abc123');
    assert.equal(
      buildBeaconShareUrl('abc123', 'https://example.test/beacon/'),
      'https://example.test/beacon?t=abc123',
    );
  });

  await check('WhatsApp message carries the friendly copy and the link', () => {
    const shareUrl = buildBeaconShareUrl('tok123');
    const message = formatBeaconShareMessage({
      shareUrl,
      displayName: 'Anton',
      activityType: 'hike',
    });
    assert.match(message, /Anton/);
    assert.match(message, /mendaki/);
    assert.ok(message.includes(shareUrl));

    const wa = buildBeaconWhatsAppUrl(message);
    assert.ok(wa.startsWith('https://wa.me/?text='));
    assert.equal(decodeURIComponent(wa.split('text=')[1]), message);

    const fallback = formatBeaconShareMessage({ shareUrl, displayName: '', activityType: 'run' });
    assert.match(fallback, /Saya sedang berlari/);
  });

  await check('update interval is 15–20 s (GPS-callback throttle)', () => {
    assert.ok(BEACON_UPDATE_INTERVAL_MS >= 15000);
    assert.ok(BEACON_UPDATE_INTERVAL_MS <= 20000);
  });

  await check('battery: missing API and a throwing API both resolve to null', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const setNavigator = (value) =>
      Object.defineProperty(globalThis, 'navigator', {
        value,
        configurable: true,
        writable: true,
      });
    try {
      assert.equal(await readBatteryPercent(), null);
      setNavigator({ getBattery: async () => ({ level: 0.87 }) });
      assert.equal(await readBatteryPercent(), 87);
      setNavigator({
        getBattery: async () => {
          throw new Error('not supported');
        },
      });
      assert.equal(await readBatteryPercent(), null);
      setNavigator({});
      assert.equal(await readBatteryPercent(), null);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
      else delete globalThis.navigator;
    }
  });

  await check('start reuses a caller token and ignores a malformed one', async () => {
    resetBeaconSessions();
    setTestClient(makeClient());
    const token = 'A1b2C3d4E5f6G7h8';
    const session = await startBeaconSession({ userId: 'user-t', activityType: 'run', token });
    assert.equal(session.token, token);
    assert.equal(session.shareUrl, buildBeaconShareUrl(token));
    assert.equal(session.created, true);
    assert.equal(session.error, undefined);

    const fallback = await startBeaconSession({
      userId: 'user-t',
      activityType: 'run',
      token: 'bad token!',
    });
    assert.match(fallback.token, /^[A-Za-z0-9]{16,20}$/);
    assert.notEqual(fallback.token, 'bad token!');
  });

  await check('the INSERT uses the auth user id and the live_beacons columns', async () => {
    resetBeaconSessions();
    const client = makeClient({ authUser: 'auth-uid' });
    setTestClient(client);
    const session = await startBeaconSession({
      userId: 'stale-profile-id',
      displayName: '  Anton  ',
      activityType: 'cycling',
      plannedRoute: straightLine(400),
      position: {
        lat: -6.9,
        lng: 107.6,
        speedKmh: 12.4,
        distanceM: 0,
        durationSec: 0,
        batteryPct: 87,
        trackPoints: straightLine(20),
      },
    });
    assert.equal(session.created, true);

    const insert = client.calls.find((call) => call.op === 'insert');
    assert.ok(insert);
    assert.equal(insert.table, 'live_beacons');
    // `user_id` must equal `auth.uid()`, never the caller's stale profile id.
    assert.equal(insert.row.user_id, 'auth-uid');
    assert.equal(insert.row.display_name, 'Anton');
    assert.equal(insert.row.activity_type, 'cycling');
    assert.equal(insert.row.status, 'active');
    assert.equal(insert.row.lat, -6.9);
    assert.equal(insert.row.lng, 107.6);
    assert.equal(insert.row.speed_kmh, 12.4);
    assert.equal(insert.row.distance_m, 0);
    assert.equal(insert.row.duration_sec, 0);
    assert.equal(insert.row.battery_pct, 87);
    assert.equal(insert.row.track_points.length, 20);
    assert.equal(insert.row.planned_route.length, BEACON_MAX_POINTS);
    assert.ok(insert.row.updated_at);
    assert.ok(insert.row.expires_at);
    assert.deepEqual(
      Object.keys(insert.row).sort(),
      [
        'activity_type',
        'battery_pct',
        'display_name',
        'distance_m',
        'duration_sec',
        'expires_at',
        'lat',
        'lng',
        'planned_route',
        'speed_kmh',
        'status',
        'token',
        'track_points',
        'updated_at',
        'user_id',
      ].sort(),
    );
  });

  await check('no signed-in account refuses the start before any INSERT', async () => {
    resetBeaconSessions();
    const client = makeClient({ authUser: null });
    setTestClient(client);
    const session = await startBeaconSession({ userId: 'user-x', activityType: 'run' });
    assert.equal(session.created, false);
    assert.equal(session.error, BEACON_LOGIN_REQUIRED_MESSAGE);
    assert.match(session.shareUrl, /\?t=/);
    assert.equal(client.calls.filter((call) => call.op === 'insert').length, 0);
  });

  await check('a failed INSERT returns the error instead of a fake link', async () => {
    resetBeaconSessions();
    const client = makeClient({ insertError: { message: 'Failed to fetch' } });
    setTestClient(client);
    const session = await startBeaconSession({
      userId: 'user-1',
      displayName: 'Anton',
      activityType: 'cycling',
      plannedRoute: straightLine(400),
    });
    assert.match(session.token, /^[A-Za-z0-9]{16,20}$/);
    assert.equal(session.shareUrl, buildBeaconShareUrl(session.token));
    assert.equal(session.created, false);
    assert.equal(session.error, 'Failed to fetch');
    const insert = client.calls.find((call) => call.op === 'insert');
    assert.ok(insert);
    assert.equal(insert.row.status, 'active');
    assert.ok(insert.row.expires_at);
    assert.equal(insert.row.planned_route.length, BEACON_MAX_POINTS);
  });

  await check('auto catch-up: a failed UPDATE recreates the row with the track', async () => {
    resetBeaconSessions();
    setTestClient(makeClient({ authUser: 'user-1' }));
    const session = await startBeaconSession({
      userId: 'user-1',
      displayName: 'Anton',
      activityType: 'hike',
    });
    assert.equal(session.created, true);

    const client = makeClient({ authUser: 'user-1', updateError: { message: 'transient' } });
    setTestClient(client);
    const result = await updateBeaconSession(session.token, {
      lat: -6.9,
      lng: 107.6,
      speedKmh: 4.2,
      distanceM: 1200,
      durationSec: 900,
      batteryPct: 64,
      trackPoints: straightLine(900),
      status: 'paused',
    });

    assert.deepEqual(result, { ok: true, created: true });
    const upsert = client.calls.find((call) => call.op === 'upsert');
    assert.ok(upsert);
    assert.equal(upsert.options.onConflict, 'token');
    assert.equal(upsert.row.token, session.token);
    assert.equal(upsert.row.user_id, 'user-1');
    assert.equal(upsert.row.status, 'paused');
    assert.equal(upsert.row.track_points.length, BEACON_MAX_POINTS);
    assert.equal(upsert.row.distance_m, 1200);
    assert.equal(upsert.row.battery_pct, 64);
    assert.ok(upsert.row.expires_at);
  });

  await check('a created session updates in place, no duplicate row', async () => {
    resetBeaconSessions();
    const client = makeClient();
    setTestClient(client);
    const session = await startBeaconSession({ userId: 'user-2', activityType: 'run' });
    assert.equal(session.created, true);

    const result = await updateBeaconSession(session.token, {
      lat: -6.8,
      lng: 107.5,
      trackPoints: straightLine(10),
      status: 'active',
    });
    assert.equal(result.ok, true);
    const update = client.calls.find((call) => call.op === 'update');
    assert.ok(update);
    assert.equal(update.column, 'token');
    assert.equal(update.value, session.token);
    assert.equal(update.row.track_points.length, 10);
    assert.equal(client.calls.filter((call) => call.op === 'upsert').length, 0);
  });

  await check('a throwing client never escapes into the recorder', async () => {
    resetBeaconSessions();
    const client = makeClient();
    client.from = () => {
      throw new Error('WebView offline');
    };
    setTestClient(client);
    const session = await startBeaconSession({ userId: 'user-3', activityType: 'walking' });
    assert.match(session.shareUrl, /\?t=/);
    assert.equal(session.created, false);
    assert.equal(session.error, 'WebView offline');
    const update = await updateBeaconSession(session.token, { lat: 1, lng: 2 });
    assert.deepEqual(update, { ok: false, reason: 'offline' });
    const finish = await finishBeaconSession(session.token, { lat: 1, lng: 2 });
    assert.deepEqual(finish, { ok: false, reason: 'offline' });
  });

  await check('an unconfigured project refuses the start with a clear message', async () => {
    resetBeaconSessions();
    setTestClient(null);
    const session = await startBeaconSession({ userId: 'user-4', activityType: 'cycling' });
    assert.equal(session.created, false);
    assert.equal(session.error, BEACON_UNCONFIGURED_MESSAGE);
    assert.match(session.shareUrl, /\?t=/);
    assert.deepEqual(await updateBeaconSession(session.token, { lat: 1, lng: 2 }), {
      ok: false,
      reason: 'unconfigured',
    });
  });

  await check('finish marks the row finished and extends the link by 24 h', async () => {
    resetBeaconSessions();
    const client = makeClient();
    setTestClient(client);
    const session = await startBeaconSession({ userId: 'user-5', activityType: 'cycling' });
    client.calls.length = 0;

    const before = Date.now();
    const result = await finishBeaconSession(session.token, {
      lat: -6.9,
      lng: 107.6,
      distanceM: 5000,
      durationSec: 1200,
      trackPoints: straightLine(40),
    });
    assert.equal(result.ok, true);
    const update = client.calls.find((call) => call.op === 'update');
    assert.ok(update);
    assert.equal(update.row.status, 'finished');
    const expiresAt = Date.parse(update.row.expires_at);
    assert.ok(expiresAt >= before + 23 * 60 * 60 * 1000);
    assert.equal(update.row.track_points.length, 40);
  });
} finally {
  setTestClient(null);
}

console.log(results.join('\n'));
await rm(tempDir, { recursive: true, force: true });
