#!/usr/bin/env node
/**
 * Regression test for Offline Maps maths (`src/lib/tileMath.ts`) and the PRO
 * gate (`src/lib/offlineAccess.ts`).
 *
 * - a bbox becomes exactly the tiles covering it, per zoom,
 * - a route corridor is de-duplicated and cheaper than its bbox,
 * - the tile cap stops a runaway download,
 * - the pre-download estimate grows with terrain and flags oversized areas,
 * - a concrete tile URL can be mapped back to `(z, x, y)` (offline cache key),
 * - FREE is locked while PRO and PRO Trial are allowed.
 *
 * Only the real source modules are exercised; nothing is mocked.
 *
 * Usage: node scripts/offline-maps.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const tempDir = await mkdtemp(path.join(tmpdir(), 'allmova-offline-test-'));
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

await transpile('tileMath');
await transpile('offlineAccess');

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
    MAX_OFFLINE_TILES,
    TERRAIN_MAX_ZOOM,
    DEFAULT_OFFLINE_ZOOM,
    ROUTE_CORRIDOR_BUFFER_METERS,
    latToTileY,
    lonToTileX,
    tileKey,
    normalizeZoomRange,
    tilesForBounds,
    countTilesForBounds,
    tilesForRouteCorridor,
    boundsForCoordinates,
    estimateOfflineRegionSize,
    tileCoordsFromUrl,
    formatMegabytes,
  } = await import(pathToFileURL(path.join(tempDir, 'tileMath.mjs')).href);

  const {
    canUseOfflineMaps,
    offlineMapGateReason,
    offlineMapBadge,
    OFFLINE_MAP_PRO_REASON,
  } = await import(pathToFileURL(path.join(tempDir, 'offlineAccess.mjs')).href);

  await check('lon/lat project to the expected Web-Mercator tile', () => {
    assert.equal(lonToTileX(0, 0), 0);
    assert.equal(latToTileY(0, 0), 0);

    assert.equal(lonToTileX(-170, 1), 0);
    assert.equal(lonToTileX(170, 1), 1);
    assert.equal(latToTileY(80, 1), 0);
    assert.equal(latToTileY(-80, 1), 1);
    assert.equal(lonToTileX(0, 1), 1);
    assert.equal(latToTileY(0, 1), 1);

    // Jakarta at z10 lands in a stable tile; out-of-range values clamp.
    const x = lonToTileX(106.8272, 10);
    const y = latToTileY(-6.1754, 10);
    assert.ok(Number.isInteger(x) && x >= 0 && x < 1024);
    assert.ok(Number.isInteger(y) && y >= 0 && y < 1024);
    assert.equal(lonToTileX(-400, 4), 0);
    assert.equal(lonToTileX(400, 4), 15);
  });

  await check('a bbox yields exactly the covering tiles and no duplicates', () => {
    const bounds = { west: 106.7, south: -6.4, east: 106.9, north: -6.2 };
    const result = tilesForBounds(bounds, 10, 10);
    const expected = countTilesForBounds(bounds, 10, 10);

    assert.equal(result.truncated, false);
    assert.equal(result.tiles.length, expected);
    assert.equal(result.total, expected);
    assert.equal(new Set(result.tiles.map((tile) => tileKey(tile.z, tile.x, tile.y))).size, expected);
    assert.ok(result.tiles.every((tile) => tile.z === 10));
  });

  await check('every zoom in the requested range contributes tiles', () => {
    const bounds = { west: 106.8, south: -6.3, east: 106.85, north: -6.25 };
    const result = tilesForBounds(bounds, 8, 15);
    const zooms = new Set(result.tiles.map((tile) => tile.z));
    for (let z = 8; z <= 15; z += 1) assert.ok(zooms.has(z), `zoom ${z} missing`);
    assert.equal(result.total, countTilesForBounds(bounds, 8, 15));
  });

  await check('the tile cap truncates a runaway bbox', () => {
    const world = { west: -180, south: -85, east: 180, north: 85 };
    const result = tilesForBounds(world, 0, 15, 100);
    assert.equal(result.truncated, true);
    assert.equal(result.tiles.length, 100);
    assert.ok(result.total > 100);

    assert.equal(MAX_OFFLINE_TILES, 3000);
    const capped = tilesForBounds(world, 0, 15);
    assert.equal(capped.truncated, true);
    assert.equal(capped.tiles.length, MAX_OFFLINE_TILES);
  });

  await check('route corridor is de-duplicated and cheaper than its bbox', () => {
    // ~10 km L-shaped route: its bbox covers a large empty quadrant, so the
    // corridor must be much cheaper.
    const route = [
      [107.6, -6.92],
      [107.7, -6.92],
      [107.7, -6.82],
    ];
    const corridor = tilesForRouteCorridor(route, ROUTE_CORRIDOR_BUFFER_METERS, 12, 15);
    const keys = corridor.tiles.map((tile) => tileKey(tile.z, tile.x, tile.y));
    assert.equal(new Set(keys).size, keys.length, 'corridor contains duplicate tiles');
    assert.equal(corridor.total, corridor.tiles.length);
    assert.ok(corridor.tiles.length > 0);

    const bbox = boundsForCoordinates(route, ROUTE_CORRIDOR_BUFFER_METERS);
    const bboxTiles = tilesForBounds(bbox, 12, 15);
    assert.ok(
      corridor.tiles.length < bboxTiles.tiles.length,
      `corridor ${corridor.tiles.length} should be < bbox ${bboxTiles.tiles.length}`,
    );

    // The midpoint tile is part of the corridor at the highest zoom.
    const midX = lonToTileX(107.65, 15);
    const midY = latToTileY(-6.92, 15);
    assert.ok(keys.includes(tileKey(15, midX, midY)));
  });

  await check('repeated route points do not inflate the corridor', () => {
    const route = [
      [107.60, -6.92],
      [107.65, -6.88],
    ];
    const once = tilesForRouteCorridor(route, 1500, 13, 14);
    const twice = tilesForRouteCorridor([...route, ...route], 1500, 13, 14);
    assert.equal(twice.tiles.length, once.tiles.length);
  });

  await check('route corridor honours the tile cap', () => {
    const route = [
      [100, -40],
      [110, -35],
      [120, -30],
      [130, -25],
    ];
    const capped = tilesForRouteCorridor(route, 5000, 5, 15, 50);
    assert.equal(capped.truncated, true);
    assert.equal(capped.tiles.length, 50);
  });

  await check('bounds padding grows the box on both axes', () => {
    const base = boundsForCoordinates([
      [107.6, -6.9],
      [107.7, -6.8],
    ]);
    const padded = boundsForCoordinates(
      [
        [107.6, -6.9],
        [107.7, -6.8],
      ],
      1500,
    );
    assert.ok(padded.west < base.west);
    assert.ok(padded.east > base.east);
    assert.ok(padded.south < base.south);
    assert.ok(padded.north > base.north);
    assert.equal(boundsForCoordinates([]), null);
  });

  await check('estimate grows with terrain and flags oversized areas', () => {
    const plain = estimateOfflineRegionSize({ baseTileCount: 100 });
    const withTerrain = estimateOfflineRegionSize({
      baseTileCount: 100,
      includeTerrain: true,
      terrainTileCount: 50,
    });
    assert.equal(plain.totalRequests, 100);
    assert.equal(withTerrain.totalRequests, 150);
    assert.ok(withTerrain.estimatedBytes > plain.estimatedBytes);
    assert.ok(plain.estimatedMegabytes > 0);
    assert.equal(plain.exceedsLimit, false);

    const tooBig = estimateOfflineRegionSize({ baseTileCount: MAX_OFFLINE_TILES + 1 });
    assert.equal(tooBig.exceedsLimit, true);
    assert.equal(tooBig.limit, MAX_OFFLINE_TILES);

    // Terrain is ignored when the toggle is off, even if a count is passed.
    const ignored = estimateOfflineRegionSize({
      baseTileCount: 10,
      includeTerrain: false,
      terrainTileCount: 99,
    });
    assert.equal(ignored.terrainTileCount, 0);
    assert.equal(ignored.totalRequests, 10);
  });

  await check('zoom range is clamped and ordered', () => {
    assert.deepEqual(normalizeZoomRange({ minZoom: 15, maxZoom: 8 }), {
      minZoom: 8,
      maxZoom: 15,
    });
    assert.deepEqual(normalizeZoomRange({ minZoom: -5, maxZoom: 99 }), {
      minZoom: 0,
      maxZoom: 22,
    });
    assert.deepEqual(normalizeZoomRange(undefined), DEFAULT_OFFLINE_ZOOM);
    assert.equal(TERRAIN_MAX_ZOOM, 12);
  });

  await check('a concrete tile URL maps back to (z, x, y)', () => {
    assert.deepEqual(tileCoordsFromUrl('https://a/{z}/{x}/{y}.png', 'https://a/10/1/2.png'), {
      z: 10,
      x: 1,
      y: 2,
    });
    // Esri puts y before x.
    assert.deepEqual(
      tileCoordsFromUrl(
        'https://server/tile/{z}/{y}/{x}',
        'https://server/tile/12/345/678',
      ),
      { z: 12, x: 678, y: 345 },
    );
    // TMS flips the Y axis.
    assert.deepEqual(
      tileCoordsFromUrl('https://a/{z}/{x}/{-y}.png', 'https://a/2/1/1.png'),
      { z: 2, x: 1, y: 2 },
    );
    // Subdomain templates still match.
    assert.deepEqual(
      tileCoordsFromUrl('https://{s}.tiles/{z}/{x}/{y}.png', 'https://c.tiles/5/3/4.png'),
      { z: 5, x: 3, y: 4 },
    );
    assert.equal(tileCoordsFromUrl('https://a/static.png', 'https://a/static.png'), null);
    assert.equal(tileCoordsFromUrl('https://a/{z}/{x}/{y}.png', 'https://b/1/2/3.png'), null);
  });

  await check('size formatter is stable', () => {
    assert.equal(formatMegabytes(0), '0.00 MB');
    assert.equal(formatMegabytes(5 * 1024 * 1024), '5.00 MB');
    assert.equal(formatMegabytes(12.5 * 1024 * 1024), '12.5 MB');
    assert.equal(formatMegabytes(120 * 1024 * 1024), '120 MB');
  });

  await check('PRO gate allows PRO and PRO Trial, locks FREE', () => {
    assert.equal(canUseOfflineMaps({ isPro: true }), true);
    assert.equal(canUseOfflineMaps({ isPro: false }), false);
    assert.equal(canUseOfflineMaps(null), false);
    assert.equal(canUseOfflineMaps(undefined), false);

    // A trial is a Pro plan while it is active.
    assert.equal(
      canUseOfflineMaps({ tier: 'pro', isPro: true, isTrial: true }),
      true,
    );
    assert.equal(
      canUseOfflineMaps({ tier: 'free', isPro: false, isTrial: false }),
      false,
    );

    assert.equal(offlineMapGateReason({ isPro: true }), null);
    assert.equal(offlineMapGateReason({ isPro: false }), OFFLINE_MAP_PRO_REASON);
    assert.equal(offlineMapBadge({ isPro: false }), 'PRO');
    assert.equal(offlineMapBadge({ isPro: true }), null);
  });
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

console.log(results.join('\n'));
if (process.exitCode) {
  console.error('\nOffline Maps tests failed.');
} else {
  console.log('\nAll Offline Maps tests passed.');
}
