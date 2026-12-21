#!/usr/bin/env node
/**
 * Regression test for the route place-search helpers (`src/lib/placeSearch.ts`)
 * and the short-link resolver (`src/lib/geocoding.ts`).
 *
 * Covers the instant, network-free paths:
 * - raw coordinate parsing (comma/space/parentheses) with range rejection,
 * - Google Maps URL extraction (`!3d!4d`, `/@lat,lng`, `?q/ll/destination`) and
 *   `/maps/place/<name>/` labels,
 * - short-link detection with the friendly clipboard notice,
 * - Google Maps URL extraction from free share text (WhatsApp/Google Maps share),
 * - Indonesian address abbreviation expansion,
 * - distance maths + Indonesian distance labels used next to each result.
 *
 * And the server resolver for `maps.app.goo.gl` / `goo.gl/maps` links:
 * - a successful payload becomes a ready waypoint (label from the server or the
 *   `Lokasi Google Maps` fallback), whatever nesting the payload uses,
 * - `approximate`/`cached` flags are carried to the UI,
 * - a 422/5xx/timeout/`retryable` failure is retried once with a cache-buster,
 * - server error messages and the `retryable` flag are propagated honestly,
 * - a caller abort is reported as `aborted` and never throws.
 *
 * The real source modules run; only the HTTP boundary (`fetch`) is faked.
 *
 * Usage: node scripts/place-search.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(root, 'scripts', '.place-test-'));

/** Transpiles `src/lib/<name>.ts` into the temp dir, rewriting local imports. */
const transpile = async (name) => {
  const source = await readFile(path.join(root, `src/lib/${name}.ts`), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  await writeFile(
    path.join(tempDir, `${name}.mjs`),
    outputText.replace(/from '\.\/([a-zA-Z]+)'/g, "from './$1.mjs'"),
  );
};

await transpile('placeSearch');
await transpile('geocoding');

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** Runs `fn` with `fetch` faked; restores the real one afterwards. */
async function withFetch(handler, fn) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.signal?.aborted) throw abortError();
    return handler(url, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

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
    parseCoordinates,
    parseGoogleMapsUrl,
    isShortMapsLink,
    isGoogleMapsUrl,
    extractGoogleMapsUrl,
    resolvePlaceInput,
    normalizeIndonesianQuery,
    haversineMeters,
    formatDistanceMeters,
    SHORT_MAPS_LINK_MESSAGE,
  } = await import(pathToFileURL(path.join(tempDir, 'placeSearch.mjs')).href);

  const {
    resolveShortMapLink,
    parseShortMapLinkResponse,
    SHORT_MAP_LINK_ENDPOINT,
    SHORT_MAP_LINK_FALLBACK_LABEL,
  } = await import(pathToFileURL(path.join(tempDir, 'geocoding.mjs')).href);

  await check('raw coordinates accept comma, space and parentheses', () => {
    assert.deepEqual(parseCoordinates('-6.8915, 107.6107'), { lat: -6.8915, lng: 107.6107 });
    assert.deepEqual(parseCoordinates('-6.8915 107.6107'), { lat: -6.8915, lng: 107.6107 });
    assert.deepEqual(parseCoordinates('(-6.8915, 107.6107)'), { lat: -6.8915, lng: 107.6107 });
    assert.deepEqual(parseCoordinates('  +1.5 ; -2.5  '), { lat: 1.5, lng: -2.5 });
  });

  await check('coordinate boundaries are accepted, out-of-range values rejected', () => {
    assert.deepEqual(parseCoordinates('90, 180'), { lat: 90, lng: 180 });
    assert.deepEqual(parseCoordinates('-90, -180'), { lat: -90, lng: -180 });
    assert.equal(parseCoordinates('90.1, 110'), null);
    assert.equal(parseCoordinates('-6.8915, 181'), null);
    assert.equal(parseCoordinates('-91, 107'), null);
  });

  await check('free text is never mistaken for coordinates', () => {
    assert.equal(parseCoordinates('RSU Kasih Bunda'), null);
    assert.equal(parseCoordinates('2026-12-09'), null);
    assert.equal(parseCoordinates('-6.8915'), null);
    assert.equal(parseCoordinates('Cari -6.8915, 107.6107 sekarang'), null);
  });

  await check('Google Maps /@lat,lng links expose the map centre', () => {
    const match = parseGoogleMapsUrl('https://www.google.com/maps/@-6.8915,107.6107,15z');
    assert.equal(match.lat, -6.8915);
    assert.equal(match.lng, 107.6107);
    assert.equal(match.label, null);
  });

  await check('a dropped pin !3d!4d wins over the @ viewport centre', () => {
    const match = parseGoogleMapsUrl(
      'https://www.google.com/maps/@-6.8000,107.5000,17z/data=!3m1!4b1!4m6!3d-6.8915!4d107.6107',
    );
    assert.equal(match.lat, -6.8915);
    assert.equal(match.lng, 107.6107);
  });

  await check('query parameters q, ll and destination are read as lat,lng', () => {
    assert.deepEqual(
      (({ lat, lng }) => ({ lat, lng }))(
        parseGoogleMapsUrl('https://www.google.com/maps?q=-6.8915,107.6107'),
      ),
      { lat: -6.8915, lng: 107.6107 },
    );
    assert.deepEqual(
      (({ lat, lng }) => ({ lat, lng }))(
        parseGoogleMapsUrl('https://maps.google.com/?ll=-6.9,107.6'),
      ),
      { lat: -6.9, lng: 107.6 },
    );
    assert.deepEqual(
      (({ lat, lng }) => ({ lat, lng }))(
        parseGoogleMapsUrl('https://www.google.com/maps/dir/?destination=-6.8915,107.6107'),
      ),
      { lat: -6.8915, lng: 107.6107 },
    );
    assert.deepEqual(
      (({ lat, lng }) => ({ lat, lng }))(
        parseGoogleMapsUrl('https://www.google.co.id/maps?q=-6.8915%2C107.6107'),
      ),
      { lat: -6.8915, lng: 107.6107 },
    );
  });

  await check('the /maps/place/<name>/ segment becomes the label', () => {
    const match = parseGoogleMapsUrl(
      'https://www.google.com/maps/place/RSU+Kasih+Bunda/@-6.8915,107.6107,17z/data=!3m1!4b1',
    );
    assert.equal(match.lat, -6.8915);
    assert.equal(match.lng, 107.6107);
    assert.equal(match.label, 'RSU Kasih Bunda (Google Maps)');
  });

  await check('non-Google map URLs are ignored', () => {
    assert.equal(isGoogleMapsUrl('https://example.com/maps/@-6.89,107.61,15z'), false);
    assert.equal(parseGoogleMapsUrl('https://example.com/maps/@-6.89,107.61,15z'), null);
    assert.equal(isGoogleMapsUrl('https://www.google.com/search?q=jakarta'), false);
  });

  await check('short goo.gl links are detected and explained', () => {
    assert.equal(isShortMapsLink('https://maps.app.goo.gl/abc123'), true);
    assert.equal(isShortMapsLink('https://goo.gl/maps/xyz789'), true);
    assert.equal(isShortMapsLink('https://goo.gl/forms/abc123'), false);
    assert.equal(isShortMapsLink('https://www.google.com/maps/place/RSU'), false);

    const resolved = resolvePlaceInput('https://maps.app.goo.gl/abc123');
    assert.equal(resolved.kind, 'notice');
    assert.equal(resolved.message, SHORT_MAPS_LINK_MESSAGE);
  });

  await check('Google Maps links are extracted from free share text', () => {
    assert.equal(
      extractGoogleMapsUrl('Basecamp Gunung Putri https://maps.app.goo.gl/abc123'),
      'https://maps.app.goo.gl/abc123',
    );
    assert.equal(
      extractGoogleMapsUrl('Titik kopi: maps.app.goo.gl/xyz789'),
      'https://maps.app.goo.gl/xyz789',
    );
    assert.equal(
      extractGoogleMapsUrl(
        'Cek ini https://www.google.com/maps/place/RSU/@-6.8915,107.6107,17z (pin)',
      ),
      'https://www.google.com/maps/place/RSU/@-6.8915,107.6107,17z',
    );
    assert.equal(
      extractGoogleMapsUrl('(https://www.google.com/maps/@-6.89,107.61,15z).'),
      'https://www.google.com/maps/@-6.89,107.61,15z',
    );
    assert.equal(extractGoogleMapsUrl('Jl. Merdeka no 1'), null);
    assert.equal(extractGoogleMapsUrl('https://example.com/maps/@-6.89,107.61,15z'), null);
  });

  await check('resolvePlaceInput reads a Maps link inside WhatsApp share text', () => {
    const short = resolvePlaceInput('Basecamp Gunung Putri https://maps.app.goo.gl/abc123');
    assert.equal(short.kind, 'notice');
    assert.equal(short.message, SHORT_MAPS_LINK_MESSAGE);

    const long = resolvePlaceInput('Titik kopi https://www.google.com/maps/@-6.8915,107.6107,15z');
    assert.equal(long.kind, 'coordinates');
    assert.deepEqual(long.coords, [107.6107, -6.8915]);
    assert.equal(long.source, 'google-maps');

    const plain = resolvePlaceInput('Basecamp Gunung Putri');
    assert.deepEqual(plain, { kind: 'query', query: 'Basecamp Gunung Putri' });
  });

  await check('resolvePlaceInput returns a ready waypoint for coordinate pastes', () => {
    const resolved = resolvePlaceInput('(-6.8915, 107.6107)');
    assert.equal(resolved.kind, 'coordinates');
    assert.deepEqual(resolved.coords, [107.6107, -6.8915]);
    assert.equal(resolved.source, 'coordinates');
    assert.equal(resolved.label, '-6.89150, 107.61070');
  });

  await check('resolvePlaceInput keeps the place label from a Maps link', () => {
    const resolved = resolvePlaceInput(
      'https://www.google.com/maps/place/RSU+Kasih+Bunda/@-6.8915,107.6107,17z',
    );
    assert.equal(resolved.kind, 'coordinates');
    assert.deepEqual(resolved.coords, [107.6107, -6.8915]);
    assert.equal(resolved.label, 'RSU Kasih Bunda (Google Maps)');
    assert.equal(resolved.source, 'google-maps');
  });

  await check('a text query is normalised before it reaches the geocoder', () => {
    const resolved = resolvePlaceInput('jl. merdeka');
    assert.equal(resolved.kind, 'query');
    assert.equal(resolved.query, 'Jalan merdeka');
    assert.deepEqual(resolvePlaceInput('   '), { kind: 'query', query: '' });
  });

  await check('Indonesian address abbreviations are expanded', () => {
    assert.equal(normalizeIndonesianQuery('Jl. Merdeka No. 1'), 'Jalan Merdeka No. 1');
    assert.equal(normalizeIndonesianQuery('JLN. Sudirman'), 'Jalan Sudirman');
    assert.equal(normalizeIndonesianQuery('Komp. Griya Asri'), 'Komplek Griya Asri');
    assert.equal(normalizeIndonesianQuery('Gg. Melati'), 'Gang Melati');
    assert.equal(normalizeIndonesianQuery('Gn. Merapi'), 'Gunung Merapi');
    assert.equal(normalizeIndonesianQuery('Kec. Coblong'), 'Kecamatan Coblong');
    assert.equal(normalizeIndonesianQuery('Kab. Bandung'), 'Kabupaten Bandung');
    assert.equal(normalizeIndonesianQuery('RSU Kasih Bunda'), 'Rumah Sakit Kasih Bunda');
    assert.equal(normalizeIndonesianQuery('RSUD Kota Bandung'), 'Rumah Sakit Kota Bandung');
    assert.equal(normalizeIndonesianQuery('  Jalan   Merdeka  '), 'Jalan Merdeka');
  });

  await check('distance is measured from the map/user reference point', () => {
    const origin = { lat: -6.2, lng: 106.816666 };
    const bandung = { lat: -6.917464, lng: 107.619123 };
    const km = haversineMeters(origin, bandung) / 1000;
    assert.ok(km > 110 && km < 130, `Jakarta→Bandung should be ~120 km, got ${km}`);
    assert.equal(haversineMeters(origin, origin), 0);
  });

  await check('distance labels use metres and Indonesian decimal commas', () => {
    assert.equal(formatDistanceMeters(450), '450 m');
    assert.equal(formatDistanceMeters(1000), '1,0 km');
    assert.equal(formatDistanceMeters(2400), '2,4 km');
    assert.equal(formatDistanceMeters(12400), '12 km');
    assert.equal(formatDistanceMeters(Number.NaN), '');
  });

  const shortLink = 'https://maps.app.goo.gl/abc123';
  const jsonResponse = (data, ok = true, status = 200) => ({
    ok,
    status,
    json: async () => data,
  });

  await check('short link resolves through the endpoint into a waypoint', async () => {
    const calls = [];
    const result = await withFetch(
      (url) => {
        calls.push(url);
        return jsonResponse({ lat: -6.8915, lng: 107.6107, label: 'RSU Kasih Bunda' });
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith(`${SHORT_MAP_LINK_ENDPOINT}?url=`));
    assert.ok(calls[0].endsWith(encodeURIComponent(shortLink)));

    assert.equal(result.ok, true);
    assert.deepEqual(result.place.coords, [107.6107, -6.8915]);
    assert.equal(result.place.source, 'google-maps');
    assert.equal(result.place.label, 'RSU Kasih Bunda');
  });

  await check('a payload without a label falls back to Lokasi Google Maps', async () => {
    const result = await withFetch(
      () => jsonResponse({ latitude: '-6.2', longitude: '106.816666' }),
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(result.ok, true);
    assert.equal(result.place.label, SHORT_MAP_LINK_FALLBACK_LABEL);
    assert.equal(result.place.lat, -6.2);
    assert.equal(result.place.lng, 106.816666);
  });

  await check('nested resolver payloads are read too', () => {
    const nested = parseShortMapLinkResponse({
      result: { location: { lat: -6.8915, lng: 107.6107 }, name: 'Gedung Sate' },
    });
    assert.deepEqual(nested, {
      lat: -6.8915,
      lng: 107.6107,
      label: 'Gedung Sate',
      approximate: false,
    });

    assert.equal(parseShortMapLinkResponse({ lat: 120, lng: 107 }), null);
    assert.equal(parseShortMapLinkResponse({ lat: -6.89 }), null);
    assert.equal(parseShortMapLinkResponse('<html>404</html>'), null);
    assert.equal(parseShortMapLinkResponse(null), null);
  });

  await check('server error messages and flags are propagated', async () => {
    const calls = [];
    const result = await withFetch(
      (url) => {
        calls.push(url);
        return jsonResponse(
          { ok: false, code: 'NO_COORDS', error: 'Link tidak memuat koordinat', retryable: false },
          false,
          404,
        );
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 1, 'a non-retryable 404 must not be retried');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.message, 'Link tidak memuat koordinat');
    assert.equal(result.retryable, false);
    assert.equal(result.status, 404);
  });

  await check('a code without an error message still reaches the UI', async () => {
    const result = await withFetch(
      () => jsonResponse({ ok: false, code: 'BAD_INPUT' }, false, 400),
      () => resolveShortMapLink(shortLink),
    );
    assert.equal(result.ok, false);
    assert.equal(result.message, 'Kode: BAD_INPUT');
    assert.equal(result.retryable, false);
  });

  await check('422 responses are retried once with a cache-buster', async () => {
    const calls = [];
    const result = await withFetch(
      (url) => {
        calls.push(url);
        return calls.length === 1
          ? jsonResponse({ ok: false, code: 'UPSTREAM_TIMEOUT' }, false, 422)
          : jsonResponse({ ok: true, lat: -6.8915, lng: 107.6107, label: 'Basecamp' });
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 2);
    assert.ok(!calls[0].includes('&_='));
    assert.match(calls[1], /&_=\d+$/);
    assert.equal(result.ok, true);
    assert.deepEqual(result.place.coords, [107.6107, -6.8915]);
  });

  await check('5xx and retryable:true responses are retried once', async () => {
    const calls = [];
    const result = await withFetch(
      (url) => {
        calls.push(url);
        if (calls.length === 1) {
          return jsonResponse({ ok: false, error: 'Server sibuk', retryable: true }, false, 503);
        }
        return jsonResponse({ ok: true, lat: -6.2, lng: 106.816666, label: 'Jakarta' });
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 2);
    assert.match(calls[1], /&_=\d+$/);
    assert.equal(result.ok, true);
    assert.equal(result.place.label, 'Jakarta');

    const twoHundred = [];
    const retried = await withFetch(
      (url) => {
        twoHundred.push(url);
        return twoHundred.length === 1
          ? jsonResponse({ ok: false, error: 'Coba lagi', retryable: true }, true, 200)
          : jsonResponse({ ok: true, lat: 1.5, lng: 2.5 });
      },
      () => resolveShortMapLink(shortLink),
    );
    assert.equal(twoHundred.length, 2);
    assert.equal(retried.ok, true);
  });

  await check('a failure that stays failing reports the last server message', async () => {
    const calls = [];
    const result = await withFetch(
      (url) => {
        calls.push(url);
        return jsonResponse({ ok: false, error: 'Masih gagal', retryable: true }, false, 500);
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 2);
    assert.equal(result.ok, false);
    assert.equal(result.message, 'Masih gagal');
    assert.equal(result.retryable, true);
    assert.equal(result.status, 500);
  });

  await check('approximate geocoded payloads are flagged', async () => {
    const result = await withFetch(
      () =>
        jsonResponse({
          ok: true,
          lat: -6.8915,
          lng: 107.6107,
          label: 'Basecamp Gunung Putri',
          approximate: true,
          cached: true,
        }),
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(result.ok, true);
    assert.equal(result.approximate, true);
    assert.equal(result.place.approximate, true);
    assert.equal(result.cached, true);
    assert.equal(result.place.label, 'Basecamp Gunung Putri');
  });

  await check('network failures retry once and report the network honestly', async () => {
    const calls = [];
    const offline = await withFetch(
      (url) => {
        calls.push(url);
        throw new TypeError('Failed to fetch');
      },
      () => resolveShortMapLink(shortLink),
    );

    assert.equal(calls.length, 2);
    assert.equal(offline.ok, false);
    assert.equal(offline.retryable, true);
    assert.match(offline.message, /Tidak dapat menghubungi server/);

    const garbage = await withFetch(
      () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
      () => resolveShortMapLink(shortLink),
    );
    assert.equal(garbage.ok, false);
    assert.match(garbage.message, /HTTP 200/);
  });

  await check('a caller abort is reported as aborted, never thrown', async () => {
    const controller = new AbortController();
    const pending = withFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
        }),
      () => resolveShortMapLink(shortLink, controller.signal),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();

    const aborted = await pending;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.reason, 'aborted');

    const preAborted = new AbortController();
    preAborted.abort();
    const result = await withFetch(
      () => jsonResponse({ lat: -6.8915, lng: 107.6107 }),
      () => resolveShortMapLink(shortLink, preAborted.signal),
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'aborted');
  });

  await check('an empty short link is rejected without a request', async () => {
    const result = await withFetch(
      () => {
        throw new Error('fetch should not be called');
      },
      () => resolveShortMapLink('   '),
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.retryable, false);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Place search tests FAILED' : 'Place search tests passed');
