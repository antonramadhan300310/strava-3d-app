#!/usr/bin/env node
/**
 * Regression test for the route place-search helpers (`src/lib/placeSearch.ts`).
 *
 * Covers the instant, network-free paths:
 * - raw coordinate parsing (comma/space/parentheses) with range rejection,
 * - Google Maps URL extraction (`!3d!4d`, `/@lat,lng`, `?q/ll/destination`) and
 *   `/maps/place/<name>/` labels,
 * - short-link detection with the friendly clipboard notice,
 * - Indonesian address abbreviation expansion,
 * - distance maths + Indonesian distance labels used next to each result.
 *
 * Only the real source module is exercised; nothing is mocked.
 *
 * Usage: node scripts/place-search.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-place-search-test-'));
const source = await readFile(path.join(root, 'src/lib/placeSearch.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
await writeFile(path.join(tempDir, 'placeSearch.mjs'), outputText);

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
    resolvePlaceInput,
    normalizeIndonesianQuery,
    haversineMeters,
    formatDistanceMeters,
    SHORT_MAPS_LINK_MESSAGE,
  } = await import(pathToFileURL(path.join(tempDir, 'placeSearch.mjs')).href);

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
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(process.exitCode ? 'Place search tests FAILED' : 'Place search tests passed');
