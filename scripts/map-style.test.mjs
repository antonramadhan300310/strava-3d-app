#!/usr/bin/env node
/**
 * Regression test for the MapLibre base styles (`src/lib/mapStyle.ts`) and the
 * satellite label treatment (`src/lib/mapStyleSanitizer.ts`).
 *
 * - Satelit HD is Esri World Imagery at z19 with the required attribution,
 * - the imagery is the bottom layer and the vector roads/labels sit above it,
 * - no vector fill layer covers the photo,
 * - a failed style fetch is not cached (retry after regaining signal works),
 * - the layer choice round-trips through localStorage and notifies subscribers,
 * - satellite labels become white with a dark halo and restore on switch-back.
 *
 * Only the real source modules are exercised; `fetch` and the DOM storage
 * boundary are stubbed.
 *
 * Usage: node scripts/map-style.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-map-style-test-'));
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

await transpile('mapStyle');
await transpile('mapStyleSanitizer');

const LIBERTY_URL = 'https://tiles.openfreemap.org/styles/liberty';

const LIBERTY = {
  version: 8,
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sprite: 'https://tiles.openfreemap.org/sprites/liberty',
  sources: {
    openmaptiles: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } },
    { id: 'landuse', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse' },
    { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water' },
    { id: 'roads', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation' },
    {
      id: 'place-labels',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'place',
      layout: { 'text-field': '{name}' },
    },
    {
      id: 'orphan-labels',
      type: 'symbol',
      source: 'missing-source',
      layout: { 'text-field': '{name}' },
    },
  ],
};

// Minimal DOM storage so the module's browser-only helpers can run in Node.
const storage = new Map();
const listeners = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
  },
  addEventListener: (type, handler) => {
    const set = listeners.get(type) ?? new Set();
    set.add(handler);
    listeners.set(type, set);
  },
  removeEventListener: (type, handler) => {
    listeners.get(type)?.delete(handler);
  },
  dispatchEvent: (event) => {
    for (const handler of listeners.get(event.type) ?? []) handler(event);
    return true;
  },
};

let fetchCalls = [];
let fetchMode = 'fail';
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  if (fetchMode === 'fail') throw new Error('offline');
  return { ok: true, json: async () => LIBERTY };
};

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
  const mapStyle = await import(pathToFileURL(path.join(tempDir, 'mapStyle.mjs')).href);
  const sanitizer = await import(pathToFileURL(path.join(tempDir, 'mapStyleSanitizer.mjs')).href);

  const {
    BASE_MAP_STYLE_LABELS,
    ESRI_ATTRIBUTION,
    ESRI_WORLD_IMAGERY_TILES,
    FALLBACK_STYLE,
    SATELLITE_MAX_ZOOM,
    initialMapStyle,
    readBaseMapStyle,
    resolveMapStyle,
    subscribeBaseMapStyle,
    writeBaseMapStyle,
  } = mapStyle;
  const { applyCleanAllmovaMapStyle } = sanitizer;

  await check('a failed style fetch falls back instead of throwing', async () => {
    const style = await resolveMapStyle('opendata', 'satellite');
    assert.equal(style, FALLBACK_STYLE);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0], LIBERTY_URL);
  });

  await check('Satelit HD uses Esri World Imagery at z19 with attribution', async () => {
    fetchMode = 'ok';
    const style = await resolveMapStyle('opendata', 'satellite');
    assert.equal(typeof style, 'object');

    const source = style.sources['esri-satellite'];
    assert.equal(source.type, 'raster');
    assert.deepEqual(source.tiles, [ESRI_WORLD_IMAGERY_TILES]);
    assert.equal(source.tileSize, 256);
    assert.equal(source.maxzoom, SATELLITE_MAX_ZOOM);
    assert.equal(SATELLITE_MAX_ZOOM, 19);
    assert.equal(source.attribution, ESRI_ATTRIBUTION);
    assert.match(ESRI_ATTRIBUTION, /Esri, Maxar, Earthstar Geographics/);
  });

  await check('imagery sits at the bottom and roads/labels stack above it', async () => {
    const style = await resolveMapStyle('opendata', 'satellite');
    const ids = style.layers.map((layer) => layer.id);
    assert.equal(ids[0], 'satellite-background');
    assert.equal(ids[1], 'satellite-imagery');
    assert.ok(ids.indexOf('roads') > ids.indexOf('satellite-imagery'));
    assert.ok(ids.indexOf('place-labels') > ids.indexOf('satellite-imagery'));
    assert.ok(ids.indexOf('place-labels') > ids.indexOf('roads'));
  });

  await check('no vector fill covers the satellite photo', async () => {
    const style = await resolveMapStyle('opendata', 'satellite');
    assert.equal(style.layers.some((layer) => layer.type === 'fill'), false);
    assert.equal(style.layers.some((layer) => layer.type === 'raster'), true);
  });

  await check('layers with a missing source are dropped', async () => {
    const style = await resolveMapStyle('opendata', 'satellite');
    assert.equal(style.layers.some((layer) => layer.id === 'orphan-labels'), false);
  });

  await check('a built style is cached (no extra fetch)', async () => {
    const before = fetchCalls.length;
    await resolveMapStyle('opendata', 'satellite');
    assert.equal(fetchCalls.length, before);
  });

  await check('Outdoor stays the synchronous vector style', async () => {
    assert.equal(initialMapStyle('opendata', 'outdoor'), LIBERTY_URL);
    assert.equal(await resolveMapStyle('opendata', 'outdoor'), LIBERTY_URL);
  });

  await check('the layer labels match the UI copy', () => {
    assert.equal(BASE_MAP_STYLE_LABELS.satellite, 'Satelit HD');
    assert.equal(BASE_MAP_STYLE_LABELS.outdoor, 'Outdoor');
  });

  await check('the layer choice round-trips through localStorage', () => {
    assert.equal(readBaseMapStyle(), 'outdoor');
    writeBaseMapStyle('satellite');
    assert.equal(readBaseMapStyle(), 'satellite');
    assert.equal(window.localStorage.getItem('tracker3d_base_map_style'), 'satellite');
    writeBaseMapStyle('outdoor');
    assert.equal(readBaseMapStyle(), 'outdoor');
  });

  await check('subscribers hear a layer change once', () => {
    const seen = [];
    const unsubscribe = subscribeBaseMapStyle((style) => seen.push(style));
    writeBaseMapStyle('satellite');
    unsubscribe();
    writeBaseMapStyle('outdoor');
    assert.deepEqual(seen, ['satellite']);
  });

  await check('an unknown stored value is ignored', () => {
    window.localStorage.setItem('tracker3d_base_map_style', 'streets');
    assert.equal(readBaseMapStyle(), 'outdoor');
  });

  await check('satellite labels turn white with a dark halo', () => {
    const layers = [
      {
        id: 'place-labels',
        type: 'symbol',
        source: 'openmaptiles',
        layout: { 'text-field': '{name}' },
        paint: { 'text-color': '#333333' },
      },
      {
        id: 'poi-shops',
        type: 'symbol',
        source: 'openmaptiles',
        layout: { 'text-field': '{name}' },
        paint: { 'text-color': '#333333' },
      },
      {
        id: 'route-line-layer',
        type: 'line',
        source: 'route-line',
        paint: { 'line-color': '#B9F51E' },
      },
    ];
    const map = fakeMap(layers);

    applyCleanAllmovaMapStyle(map, { isSatellite: true });

    assert.equal(map.paintOf('place-labels', 'text-color'), '#FFFFFF');
    assert.equal(map.paintOf('place-labels', 'text-halo-color'), 'rgba(13, 17, 18, 0.88)');
    assert.equal(map.paintOf('place-labels', 'text-halo-width'), 1.5);
    assert.equal(map.paintOf('poi-shops', 'text-color'), '#FFFFFF');
    assert.equal(map.layoutOf('poi-shops', 'visibility'), 'visible');
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');
  });

  await check('switching back to Outdoor restores the label colour', () => {
    const layers = [
      {
        id: 'place-labels',
        type: 'symbol',
        source: 'openmaptiles',
        layout: { 'text-field': '{name}' },
        paint: { 'text-color': '#333333' },
      },
      {
        id: 'bare-labels',
        type: 'symbol',
        source: 'openmaptiles',
        layout: { 'text-field': '{name}' },
      },
    ];
    const map = fakeMap(layers);

    applyCleanAllmovaMapStyle(map, { isSatellite: true });
    assert.equal(map.paintOf('place-labels', 'text-color'), '#FFFFFF');
    applyCleanAllmovaMapStyle(map, { isSatellite: false });

    assert.equal(map.paintOf('place-labels', 'text-color'), '#333333');
    // The style never defined text-color here, so the override is removed.
    assert.equal(map.paintOf('bare-labels', 'text-color'), null);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
if (process.exitCode) {
  console.error(`\n${results.filter((line) => line.startsWith('FAIL')).length} failing check(s).`);
}

function fakeMap(layers) {
  const paint = new Map();
  const layout = new Map();
  const layerOf = (id) => layers.find((layer) => layer.id === id);
  const keyOf = (id, key) => `${id}:${key}`;

  return {
    getStyle: () => ({ layers }),
    getPaintProperty: (id, key) =>
      paint.has(keyOf(id, key)) ? paint.get(keyOf(id, key)) : layerOf(id)?.paint?.[key],
    setPaintProperty: (id, key, value) => paint.set(keyOf(id, key), value),
    getLayoutProperty: (id, key) =>
      layout.has(keyOf(id, key)) ? layout.get(keyOf(id, key)) : layerOf(id)?.layout?.[key],
    setLayoutProperty: (id, key, value) => layout.set(keyOf(id, key), value),
    paintOf: (id, key) =>
      paint.has(keyOf(id, key)) ? paint.get(keyOf(id, key)) : layerOf(id)?.paint?.[key],
    layoutOf: (id, key) =>
      layout.has(keyOf(id, key)) ? layout.get(keyOf(id, key)) : layerOf(id)?.layout?.[key],
  };
}
