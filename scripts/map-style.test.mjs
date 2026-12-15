#!/usr/bin/env node
/**
 * Regression test for the base map style (`src/lib/mapStyle.ts`) and the
 * basemap treatment (`src/lib/mapStyleSanitizer.ts`).
 *
 * The satellite option predates the short-lived "Satelit HD" rework, so this
 * test pins that original configuration:
 *
 * - Outdoor stays on the OpenFreeMap Liberty vector style,
 * - the Open Data satellite base is Esri World Imagery with the Liberty
 *   roads/labels stacked on top (fetch, cache, fallback),
 * - MapTiler keeps outdoor-v2 and hybrid style URLs,
 * - the sanitizer draws thin translucent roads over imagery and never applies
 *   the Hike treatment or fill overrides on satellite,
 * - the standard basemap is still neutralised and Hike still paints trails.
 *
 * Only the real source modules are exercised; the network boundary is stubbed
 * with a Liberty fixture and `fetch` calls are counted.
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
const ESRI_TILES =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const ESRI_ATTRIBUTION = 'Esri, Maxar, Earthstar Geographics';
const MAPTILER_KEY = 'test-key';
process.env.NEXT_PUBLIC_MAPTILER_KEY = MAPTILER_KEY;

const LIBERTY_FIXTURE = {
  version: 8,
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sprite: 'https://tiles.openfreemap.org/sprites/liberty',
  sources: {
    openmaptiles: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#eef3f5' } },
    {
      id: 'landuse',
      type: 'fill',
      source: 'openmaptiles',
      'source-layer': 'landuse',
      paint: { 'fill-color': '#dde7dc' },
    },
    {
      id: 'road-primary',
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'transportation',
      paint: { 'line-color': '#888888', 'line-width': 4 },
    },
    {
      id: 'road-label',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'transportation_name',
      layout: { 'text-field': '{name}' },
    },
    {
      id: 'orphan-line',
      type: 'line',
      source: 'missing-source',
      paint: { 'line-color': '#000000' },
    },
  ],
};

let fetchCalls = [];
let libertyPayload = LIBERTY_FIXTURE;
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  if (libertyPayload === 'error') throw new Error('offline');
  return { ok: true, json: async () => libertyPayload };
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

  const { FALLBACK_STYLE, initialMapStyle, resolveMapStyle } = mapStyle;
  const { applyCleanAllmovaMapStyle } = sanitizer;

  await check('Outdoor starts on the synchronous Liberty vector style', () => {
    assert.equal(initialMapStyle('opendata'), LIBERTY_URL);
    assert.equal(initialMapStyle('opendata', 'satellite'), LIBERTY_URL);
  });

  await check('Outdoor never touches the network', async () => {
    assert.equal(await resolveMapStyle('opendata', 'outdoor'), LIBERTY_URL);
    assert.deepEqual(fetchCalls, []);
  });

  await check('MapTiler keeps outdoor-v2 and hybrid style URLs', () => {
    assert.equal(
      initialMapStyle('maptiler', 'outdoor'),
      `https://api.maptiler.com/maps/outdoor-v2/style.json?key=${MAPTILER_KEY}`,
    );
    assert.equal(
      initialMapStyle('maptiler', 'satellite'),
      `https://api.maptiler.com/maps/hybrid/style.json?key=${MAPTILER_KEY}`,
    );
  });

  await check('satellite builds the Esri World Imagery hybrid', async () => {
    const style = await resolveMapStyle('opendata', 'satellite');

    assert.deepEqual(fetchCalls, [LIBERTY_URL]);
    assert.equal(style.version, 8);
    assert.equal(style.glyphs, LIBERTY_FIXTURE.glyphs);
    assert.equal(style.sprite, LIBERTY_FIXTURE.sprite);

    assert.deepEqual(style.sources['esri-satellite'], {
      type: 'raster',
      tiles: [ESRI_TILES],
      tileSize: 256,
      maxzoom: 18,
      attribution: ESRI_ATTRIBUTION,
    });
    assert.equal(style.sources.openmaptiles.type, 'vector');

    assert.deepEqual(
      style.layers.map((layer) => layer.id),
      ['satellite-background', 'satellite-imagery', 'road-primary', 'road-label'],
    );
    assert.equal(style.layers[0].type, 'background');
    assert.equal(style.layers[1].type, 'raster');
    assert.equal(style.layers[1].source, 'esri-satellite');
    assert.deepEqual(style.layers[1].paint, { 'raster-opacity': 1 });
  });

  await check('the satellite hybrid is cached after the first fetch', async () => {
    const before = fetchCalls.length;
    const style = await resolveMapStyle('opendata', 'satellite');
    assert.equal(fetchCalls.length, before);
    assert.equal(style.layers[1].source, 'esri-satellite');
  });

  await check('satellite roads become thin translucent traces', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { isSatellite: true, sportMode: 'cycling' });

    assert.equal(map.paintOf('road-motorway', 'line-color'), 'rgba(255, 255, 255, 0.28)');
    assert.equal(map.paintOf('road-motorway', 'line-opacity'), 1);
    assert.equal(map.paintOf('road-motorway', 'line-width'), 1.8);
    assert.equal(map.paintOf('road-motorway-casing', 'line-color'), 'rgba(13, 17, 18, 0.35)');
    // The vector fill must not cover the imagery.
    assert.equal(map.paintOf('road-fill', 'fill-color'), '#888888');
    // App layers are never restyled, including the imagery itself.
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');
    assert.equal(map.paintOf('satellite-imagery', 'raster-opacity'), 1);
  });

  await check('Hike never repaints the satellite base', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { isSatellite: true, sportMode: 'hike' });

    assert.equal(map.paintOf('path-trail', 'line-color'), '#94a3b8');
    assert.equal(map.layoutOf('poi-peak', 'visibility'), 'none');
  });

  await check('roads are neutralised and the route keeps its lime', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { isSatellite: false, sportMode: 'cycling' });

    assert.equal(map.paintOf('road-motorway', 'line-color'), '#FFFFFF');
    assert.equal(map.paintOf('road-motorway', 'line-width'), 3);
    assert.equal(map.paintOf('road-residential', 'line-color'), '#F1F5F9');
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');
    assert.equal(map.layoutOf('poi-shops', 'visibility'), 'none');
    assert.equal(map.paintOf('path-trail', 'line-color'), '#94a3b8');
  });

  await check('hike paints trails amber, keeps peaks and restores on switch back', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { isSatellite: false, sportMode: 'hike' });

    assert.equal(map.paintOf('path-trail', 'line-color'), '#D97706');
    assert.equal(map.paintOf('path-trail', 'line-width'), 2.6);
    assert.deepEqual(map.paintOf('path-trail', 'line-dasharray'), [2.5, 1.5]);
    assert.equal(map.layoutOf('poi-peak', 'visibility'), 'visible');
    assert.equal(map.layoutOf('poi-shops', 'visibility'), 'none');
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');

    applyCleanAllmovaMapStyle(map, { isSatellite: false, sportMode: 'cycling' });

    assert.equal(map.paintOf('path-trail', 'line-color'), '#94a3b8');
    assert.equal(map.paintOf('path-trail', 'line-width'), 1.2);
    // The style never defined line-dasharray, so the override is removed.
    assert.equal(map.paintOf('path-trail', 'line-dasharray'), null);
    assert.equal(map.layoutOf('poi-peak', 'visibility'), 'none');
  });

  await check('an offline Liberty fetch falls back to the flat dark style', async () => {
    libertyPayload = 'error';
    // A fresh module instance, so the failed request is not served from cache.
    const offline = await import(`${pathToFileURL(path.join(tempDir, 'mapStyle.mjs')).href}?offline`);
    const style = await offline.resolveMapStyle('opendata', 'satellite');
    assert.equal(style, offline.FALLBACK_STYLE);
    assert.equal(Object.keys(style.sources).length, 0);
  });

  await check('the source keeps the Esri tile template and attribution', async () => {
    const source = await readFile(path.join(root, 'src/lib/mapStyle.ts'), 'utf8');
    assert.match(source, /arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery/);
    assert.match(source, /Esri, Maxar, Earthstar Geographics/);
    assert.match(source, /maxzoom: 18/);
  });

  await check('the sanitizer keeps the satellite branch', async () => {
    const source = await readFile(path.join(root, 'src/lib/mapStyleSanitizer.ts'), 'utf8');
    assert.match(source, /isSatellite/);
    assert.match(source, /SATELLITE_CORE/);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
if (process.exitCode) {
  console.error(`\n${results.filter((line) => line.startsWith('FAIL')).length} failing check(s).`);
}

function baseLayers() {
  return [
    { id: 'background', type: 'background', paint: { 'background-color': '#ffffff' } },
    {
      id: 'road-motorway',
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'transportation',
      paint: { 'line-color': '#888888', 'line-width': 4 },
    },
    {
      id: 'road-motorway-casing',
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'transportation',
      paint: { 'line-color': '#888888', 'line-width': 6 },
    },
    {
      id: 'road-fill',
      type: 'fill',
      source: 'openmaptiles',
      'source-layer': 'transportation',
      paint: { 'fill-color': '#888888' },
    },
    {
      id: 'road-residential',
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'transportation',
      paint: { 'line-color': '#888888', 'line-width': 1 },
    },
    {
      id: 'path-trail',
      type: 'line',
      source: 'openmaptiles',
      'source-layer': 'path',
      paint: { 'line-color': '#94a3b8', 'line-width': 1.2 },
    },
    {
      id: 'poi-shops',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'poi',
      layout: { 'text-field': '{name}' },
    },
    {
      id: 'poi-peak',
      type: 'symbol',
      source: 'openmaptiles',
      'source-layer': 'poi',
      layout: { 'text-field': '{name}' },
    },
    {
      id: 'route-line-layer',
      type: 'line',
      source: 'route-line',
      paint: { 'line-color': '#B9F51E' },
    },
    {
      id: 'satellite-imagery',
      type: 'raster',
      source: 'esri-satellite',
      paint: { 'raster-opacity': 1 },
    },
  ];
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
