#!/usr/bin/env node
/**
 * Regression test for the base map style (`src/lib/mapStyle.ts`) and the
 * basemap treatment (`src/lib/mapStyleSanitizer.ts`).
 *
 * The app ships a single Outdoor base. The Esri World Imagery layer ("Satelit
 * HD") was removed, so this test pins that:
 *
 * - no satellite style is built or exported and no style fetch happens,
 * - the Open Data provider stays on the OpenFreeMap Liberty vector style,
 * - MapTiler without a key falls back to the flat dark style,
 * - a `satellite` value stored by an older build is dropped (Outdoor wins),
 * - the sanitizer keeps neutralising roads and keeps the Hike treatment.
 *
 * Only the real source modules are exercised; the DOM storage boundary is
 * stubbed and `fetch` is watched to prove it is never called.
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

// Minimal DOM storage so the module's browser-only helpers can run in Node.
const storage = new Map();
globalThis.window = {
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  },
};

let fetchCalls = [];
globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  throw new Error('the base map style must never be fetched');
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

  const { FALLBACK_STYLE, clearLegacyBaseMapStyle, initialMapStyle } = mapStyle;
  const { applyCleanAllmovaMapStyle } = sanitizer;

  await check('the Open Data base stays the synchronous Liberty vector style', () => {
    assert.equal(initialMapStyle('opendata'), LIBERTY_URL);
  });

  await check('MapTiler without a key falls back to the flat dark style', () => {
    assert.equal(initialMapStyle('maptiler'), FALLBACK_STYLE);
    assert.equal(FALLBACK_STYLE.sources && Object.keys(FALLBACK_STYLE.sources).length, 0);
  });

  await check('resolving a base style never touches the network', () => {
    assert.deepEqual(fetchCalls, []);
  });

  await check('no satellite style is exported anymore', () => {
    for (const name of [
      'ESRI_WORLD_IMAGERY_TILES',
      'ESRI_ATTRIBUTION',
      'ESRI_SATELLITE_SOURCE_ID',
      'SATELLITE_MAX_ZOOM',
      'BASE_MAP_STYLE_LABELS',
      'resolveMapStyle',
      'readBaseMapStyle',
      'writeBaseMapStyle',
      'subscribeBaseMapStyle',
    ]) {
      assert.equal(name in mapStyle, false, `${name} should be gone`);
    }
  });

  await check('the style module no longer references Esri World Imagery', async () => {
    const source = await readFile(path.join(root, 'src/lib/mapStyle.ts'), 'utf8');
    assert.equal(/arcgisonline|World_Imagery|World Imagery/.test(source), false);
  });

  await check('the basemap sanitizer has no satellite branch left', async () => {
    const source = await readFile(path.join(root, 'src/lib/mapStyleSanitizer.ts'), 'utf8');
    assert.equal(/isSatellite|SATELLITE_/.test(source), false);
  });

  await check('a stored satellite choice is dropped so Outdoor wins', () => {
    storage.set('tracker3d_base_map_style', 'satellite');
    clearLegacyBaseMapStyle();
    assert.equal(storage.has('tracker3d_base_map_style'), false);
    assert.equal(initialMapStyle('opendata'), LIBERTY_URL);
  });

  await check('blocked storage cannot break the map', () => {
    const original = globalThis.window.localStorage;
    globalThis.window.localStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
      removeItem() {
        throw new Error('blocked');
      },
    };
    try {
      assert.doesNotThrow(() => clearLegacyBaseMapStyle());
    } finally {
      globalThis.window.localStorage = original;
    }
  });

  await check('roads are neutralised and the route keeps its lime', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { sportMode: 'cycling' });

    assert.equal(map.paintOf('road-motorway', 'line-color'), '#FFFFFF');
    assert.equal(map.paintOf('road-motorway', 'line-width'), 3);
    assert.equal(map.paintOf('road-residential', 'line-color'), '#F1F5F9');
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');
    assert.equal(map.layoutOf('poi-shops', 'visibility'), 'none');
    assert.equal(map.paintOf('path-trail', 'line-color'), '#94a3b8');
  });

  await check('hike paints trails amber, keeps peaks and restores on switch back', () => {
    const map = fakeMap(baseLayers());

    applyCleanAllmovaMapStyle(map, { sportMode: 'hike' });

    assert.equal(map.paintOf('path-trail', 'line-color'), '#D97706');
    assert.equal(map.paintOf('path-trail', 'line-width'), 2.6);
    assert.deepEqual(map.paintOf('path-trail', 'line-dasharray'), [2.5, 1.5]);
    assert.equal(map.layoutOf('poi-peak', 'visibility'), 'visible');
    assert.equal(map.layoutOf('poi-shops', 'visibility'), 'none');
    assert.equal(map.paintOf('route-line-layer', 'line-color'), '#B9F51E');

    applyCleanAllmovaMapStyle(map, { sportMode: 'cycling' });

    assert.equal(map.paintOf('path-trail', 'line-color'), '#94a3b8');
    assert.equal(map.paintOf('path-trail', 'line-width'), 1.2);
    // The style never defined line-dasharray, so the override is removed.
    assert.equal(map.paintOf('path-trail', 'line-dasharray'), null);
    assert.equal(map.layoutOf('poi-peak', 'visibility'), 'none');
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
