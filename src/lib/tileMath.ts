/**
 * Web-Mercator tile maths for Offline Maps.
 *
 * Everything here is pure: no DOM, no MapLibre, no Capacitor. The download
 * engine and the UI both use it to turn a screen bounding box or a route
 * polyline into a de-duplicated list of `(z, x, y)` tiles, and to estimate the
 * download size *before* a single request is made.
 */

export type TileCoord = { z: number; x: number; y: number };

export type Bounds = { west: number; south: number; east: number; north: number };

export type LngLat = [number, number];

export type ZoomRange = { minZoom: number; maxZoom: number };

/** Standard Web-Mercator latitude limit (the projection is square). */
export const MAX_MERCATOR_LATITUDE = 85.05112878;

/** Offline basemap zoom range. z15 is already ~5 m/px at the equator. */
export const DEFAULT_OFFLINE_ZOOM: ZoomRange = { minZoom: 8, maxZoom: 15 };

/** Terrain is capped lower on purpose: DEM tiles are heavy and rarely useful at z15. */
export const TERRAIN_MAX_ZOOM = 12;

/** A region larger than this is almost always a mis-tap, not a real download. */
export const MAX_OFFLINE_TILES = 3000;

/** Corridor half-width for route downloads. 1.5 km keeps every detour in view. */
export const ROUTE_CORRIDOR_BUFFER_METERS = 1500;

/** Rough per-request payloads used for the pre-download estimate. */
export const ESTIMATED_TILE_BYTES = 22000;
export const ESTIMATED_TERRAIN_TILE_BYTES = 26000;
export const ESTIMATED_ASSET_BYTES = 320000;

const EARTH_RADIUS_METERS = 6371008.8;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function clampLatitude(latitude: number): number {
  return clamp(latitude, -MAX_MERCATOR_LATITUDE, MAX_MERCATOR_LATITUDE);
}

/** Longitude → tile X at zoom `z`. */
export function lonToTileX(longitude: number, z: number): number {
  const n = 2 ** z;
  const x = Math.floor(((longitude + 180) / 360) * n);
  return clamp(x, 0, n - 1);
}

/** Latitude → tile Y at zoom `z` (XYZ scheme, north = 0). */
export function latToTileY(latitude: number, z: number): number {
  const n = 2 ** z;
  const radians = (clampLatitude(latitude) * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2) * n,
  );
  return clamp(y, 0, n - 1);
}

export function tileXToLon(x: number, z: number): number {
  return (x / 2 ** z) * 360 - 180;
}

export function tileYToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function tileKey(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/** Normalises a caller-supplied zoom pair into a usable, ordered range. */
export function normalizeZoomRange(
  range: Partial<ZoomRange> | undefined,
  fallback: ZoomRange = DEFAULT_OFFLINE_ZOOM,
): ZoomRange {
  const rawMin = Number.isFinite(range?.minZoom) ? (range?.minZoom as number) : fallback.minZoom;
  const rawMax = Number.isFinite(range?.maxZoom) ? (range?.maxZoom as number) : fallback.maxZoom;
  const minZoom = clamp(Math.round(rawMin), 0, 22);
  const maxZoom = clamp(Math.round(rawMax), 0, 22);
  return minZoom <= maxZoom
    ? { minZoom, maxZoom }
    : { minZoom: maxZoom, maxZoom: minZoom };
}

/** Number of tiles a bounding box needs, without materialising the list. */
export function countTilesForBounds(bounds: Bounds, minZoom: number, maxZoom: number): number {
  const range = normalizeZoomRange({ minZoom, maxZoom });
  const west = Math.min(bounds.west, bounds.east);
  const east = Math.max(bounds.west, bounds.east);
  const south = clampLatitude(Math.min(bounds.south, bounds.north));
  const north = clampLatitude(Math.max(bounds.south, bounds.north));

  let total = 0;
  for (let z = range.minZoom; z <= range.maxZoom; z += 1) {
    const xMin = lonToTileX(west, z);
    const xMax = lonToTileX(east, z);
    const yMin = latToTileY(north, z);
    const yMax = latToTileY(south, z);
    total += (xMax - xMin + 1) * (yMax - yMin + 1);
  }
  return total;
}

/**
 * Tiles covering a bounding box for every zoom in the range.
 *
 * The list stops at `limit` so a huge bbox cannot allocate millions of
 * objects; `truncated` tells the caller the real count is larger.
 */
export function tilesForBounds(
  bounds: Bounds,
  minZoom: number,
  maxZoom: number,
  limit: number = MAX_OFFLINE_TILES,
): { tiles: TileCoord[]; total: number; truncated: boolean } {
  const range = normalizeZoomRange({ minZoom, maxZoom });
  const west = Math.min(bounds.west, bounds.east);
  const east = Math.max(bounds.west, bounds.east);
  const south = clampLatitude(Math.min(bounds.south, bounds.north));
  const north = clampLatitude(Math.max(bounds.south, bounds.north));
  const total = countTilesForBounds({ west, south, east, north }, range.minZoom, range.maxZoom);

  const tiles: TileCoord[] = [];
  for (let z = range.minZoom; z <= range.maxZoom; z += 1) {
    const xMin = lonToTileX(west, z);
    const xMax = lonToTileX(east, z);
    const yMin = latToTileY(north, z);
    const yMax = latToTileY(south, z);
    for (let x = xMin; x <= xMax; x += 1) {
      for (let y = yMin; y <= yMax; y += 1) {
        if (tiles.length >= limit) {
          return { tiles, total, truncated: true };
        }
        tiles.push({ z, x, y });
      }
    }
  }
  return { tiles, total, truncated: total > tiles.length };
}

export function distanceMeters(a: LngLat, b: LngLat): number {
  const [aLng, aLat] = a;
  const [bLng, bLat] = b;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const lat1 = (aLat * Math.PI) / 180;
  const lat2 = (bLat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Axis-aligned bbox around a polyline, optionally padded by a metre buffer. */
export function boundsForCoordinates(
  coordinates: LngLat[],
  bufferMeters = 0,
): Bounds | null {
  const valid = coordinates.filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
  if (valid.length === 0) return null;

  let west = valid[0][0];
  let east = valid[0][0];
  let south = valid[0][1];
  let north = valid[0][1];
  for (const [lng, lat] of valid) {
    if (lng < west) west = lng;
    if (lng > east) east = lng;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }

  if (bufferMeters > 0) {
    const midLat = (south + north) / 2;
    const latPad = bufferMeters / 111320;
    const lngPad = bufferMeters / (111320 * Math.max(Math.cos((midLat * Math.PI) / 180), 1e-6));
    west = Math.max(-180, west - lngPad);
    east = Math.min(180, east + lngPad);
    south = clampLatitude(south - latPad);
    north = clampLatitude(north + latPad);
  }

  return { west, south, east, north };
}

function sampleRoute(coordinates: LngLat[], stepMeters: number): LngLat[] {
  const valid = coordinates.filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat));
  if (valid.length === 0) return [];
  const samples: LngLat[] = [valid[0]];
  const step = Math.max(stepMeters, 50);

  for (let i = 1; i < valid.length; i += 1) {
    const from = valid[i - 1];
    const to = valid[i];
    const segment = distanceMeters(from, to);
    const steps = Math.max(1, Math.ceil(segment / step));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      samples.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
    }
  }
  return samples;
}

/**
 * Tiles around a route polyline.
 *
 * The line is sampled every half buffer, and every sample contributes the
 * tiles of a buffered square. Duplicates are removed with a Set, which is what
 * makes a corridor far cheaper than the bbox of the same route.
 */
export function tilesForRouteCorridor(
  coordinates: LngLat[],
  bufferMeters: number = ROUTE_CORRIDOR_BUFFER_METERS,
  minZoom: number,
  maxZoom: number,
  limit: number = MAX_OFFLINE_TILES,
): { tiles: TileCoord[]; total: number; truncated: boolean } {
  const range = normalizeZoomRange({ minZoom, maxZoom });
  const buffer = Math.max(bufferMeters, 0);
  const samples = sampleRoute(coordinates, buffer > 0 ? buffer / 2 : 250);
  const seen = new Set<string>();
  const tiles: TileCoord[] = [];
  let truncated = false;

  outer: for (let z = range.minZoom; z <= range.maxZoom; z += 1) {
    for (const [lng, lat] of samples) {
      const bounds = boundsForCoordinates([[lng, lat]], buffer);
      if (!bounds) continue;
      const xMin = lonToTileX(bounds.west, z);
      const xMax = lonToTileX(bounds.east, z);
      const yMin = latToTileY(bounds.north, z);
      const yMax = latToTileY(bounds.south, z);
      for (let x = xMin; x <= xMax; x += 1) {
        for (let y = yMin; y <= yMax; y += 1) {
          const key = tileKey(z, x, y);
          if (seen.has(key)) continue;
          seen.add(key);
          if (tiles.length >= limit) {
            truncated = true;
            break outer;
          }
          tiles.push({ z, x, y });
        }
      }
    }
  }

  return { tiles, total: seen.size, truncated };
}

export type OfflineSizeEstimate = {
  baseTileCount: number;
  terrainTileCount: number;
  tileSourceCount: number;
  totalRequests: number;
  estimatedBytes: number;
  estimatedMegabytes: number;
  exceedsLimit: boolean;
  limit: number;
};

/**
 * Pre-download estimate. The UI shows this before anything is fetched, so it
 * has to be pessimistic enough that a user is not surprised by a 2× download.
 */
export function estimateOfflineRegionSize(input: {
  baseTileCount: number;
  tileSourceCount?: number;
  terrainTileCount?: number;
  includeTerrain?: boolean;
  perTileBytes?: number;
  assetBytes?: number;
  limit?: number;
}): OfflineSizeEstimate {
  const limit = input.limit ?? MAX_OFFLINE_TILES;
  const tileSourceCount = Math.max(1, input.tileSourceCount ?? 1);
  const terrainTileCount = input.includeTerrain ? Math.max(0, input.terrainTileCount ?? 0) : 0;
  const perTileBytes = Math.max(1, input.perTileBytes ?? ESTIMATED_TILE_BYTES);
  const assetBytes = Math.max(0, input.assetBytes ?? ESTIMATED_ASSET_BYTES);

  const totalRequests =
    input.baseTileCount * tileSourceCount + (terrainTileCount > 0 ? terrainTileCount : 0);
  const estimatedBytes =
    input.baseTileCount * tileSourceCount * perTileBytes +
    terrainTileCount * ESTIMATED_TERRAIN_TILE_BYTES +
    assetBytes;

  return {
    baseTileCount: input.baseTileCount,
    terrainTileCount,
    tileSourceCount,
    totalRequests,
    estimatedBytes,
    estimatedMegabytes: estimatedBytes / (1024 * 1024),
    exceedsLimit: input.baseTileCount > limit,
    limit,
  };
}

export function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  if (mb >= 100) return `${Math.round(mb)} MB`;
  if (mb >= 10) return `${mb.toFixed(1)} MB`;
  return `${mb.toFixed(2)} MB`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reads `(z, x, y)` out of a concrete tile URL using its template.
 *
 * Offline serving sees a URL that MapLibre already expanded; this is how the
 * protocol recovers the cache key. Returns `null` when the template has no
 * tile placeholders or the URL does not match it.
 */
export function tileCoordsFromUrl(template: string, url: string): TileCoord | null {
  if (!template || !url) return null;
  const parts = template.split(/(\{[a-z-]+\})/gi);
  if (!parts.some((part) => /^\{[a-z-]+\}$/i.test(part))) return null;

  const names: string[] = [];
  let pattern = '^';
  for (const part of parts) {
    const placeholder = /^\{([a-z-]+)\}$/i.exec(part);
    if (placeholder) {
      names.push(placeholder[1].toLowerCase());
      pattern += '([^/]+)';
    } else {
      pattern += escapeRegExp(part);
    }
  }
  pattern += '$';

  const match = new RegExp(pattern).exec(url);
  if (!match) return null;

  const values: Record<string, string> = {};
  names.forEach((name, index) => {
    values[name] = match[index + 1];
  });

  const z = Number(values.z);
  if (!Number.isInteger(z) || z < 0) return null;
  const rawYValue = values['-y'] ?? values.y;
  if (values.x === undefined || rawYValue === undefined) return null;

  const x = Number(values.x);
  const rawY = Number(rawYValue);
  if (!Number.isInteger(x) || !Number.isInteger(rawY)) return null;

  const y = values['-y'] !== undefined ? 2 ** z - 1 - rawY : rawY;
  return { z, x, y };
}
