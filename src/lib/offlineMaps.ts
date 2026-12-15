import maplibregl, { type StyleSpecification } from 'maplibre-gl';
import {
  hasMaptilerKey,
  MAPTILER_TERRAIN_TILEJSON,
  OPEN_DATA_TERRAIN_TILE_TEMPLATE,
  resolveMapStyle,
  type BaseMapStyle,
} from './mapStyle';
import type { MapProvider } from './mapProvider';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  base64ToText,
  findOfflineAsset,
  findOfflineTile,
  loadOfflineRegions,
  offlineAssetFileName,
  removeOfflineRegion,
  saveOfflineRegion,
  textToBase64,
  writeOfflineAsset,
  writeOfflineTile,
} from './offlineMapStorage';
import type {
  OfflineAssetKind,
  OfflineAssetRef,
  OfflineDownloadProgress,
  OfflineRegion,
  OfflineRegionMode,
  OfflineSourceKind,
  OfflineTileSource,
} from './offlineMapTypes';
import {
  boundsForCoordinates,
  DEFAULT_OFFLINE_ZOOM,
  MAX_OFFLINE_TILES,
  ROUTE_CORRIDOR_BUFFER_METERS,
  TERRAIN_MAX_ZOOM,
  tileCoordsFromUrl,
  tilesForBounds,
  tilesForRouteCorridor,
  type Bounds,
  type LngLat,
  type TileCoord,
} from './tileMath';

export const OFFLINE_PROTOCOL = 'allmova';
export const OFFLINE_DOWNLOAD_CONCURRENCY = 5;
export const OFFLINE_DOWNLOAD_RETRIES = 2;

const OFFLINE_RESOURCE_TYPES = new Set([
  'Tile',
  'Glyph',
  'SpriteImage',
  'SpriteJSON',
  'Source',
  'Style',
]);

const GLYPH_RANGES = ['0-255', '256-511', '512-767'];
const DEFAULT_FONT_STACKS = ['Noto Sans Regular', 'Noto Sans Bold'];

export class OfflineMapError extends Error {}

export function encodeOfflineToken(value: string): string {
  return textToBase64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeOfflineToken(token: string): string {
  const base64 = token.replace(/-/g, '+').replace(/_/g, '/');
  const padding = base64.length % 4 ? '='.repeat(4 - (base64.length % 4)) : '';
  return base64ToText(base64 + padding);
}

/** Resource types MapLibre asks for that the offline protocol can answer. */
export function offlineRequestTransform(
  url: string,
  resourceType?: string,
): { url: string } {
  if (!resourceType || !OFFLINE_RESOURCE_TYPES.has(resourceType)) return { url };
  if (url.startsWith(`${OFFLINE_PROTOCOL}://`) || url.startsWith('data:') || url.startsWith('blob:')) {
    return { url };
  }
  const kind = resourceType === 'Tile' ? 'tile' : 'asset';
  return { url: `${OFFLINE_PROTOCOL}://${kind}/${encodeOfflineToken(url)}` };
}

async function fetchResource(
  url: string,
  signal: AbortSignal,
  wantsJson: boolean,
): Promise<ArrayBuffer | unknown> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} untuk ${url}`);
  return wantsJson ? response.json() : response.arrayBuffer();
}

async function matchTileCoords(url: string): Promise<{ sourceId: string; tile: TileCoord } | null> {
  const regions = await loadOfflineRegions();
  for (const region of regions) {
    for (const source of region.sources) {
      const tile = tileCoordsFromUrl(source.template, url);
      if (tile) return { sourceId: source.id, tile };
    }
  }
  return null;
}

function decodeStoredResource(base64: string, wantsJson: boolean): ArrayBuffer | unknown {
  if (!wantsJson) return base64ToArrayBuffer(base64);
  return JSON.parse(base64ToText(base64)) as unknown;
}

async function handleOfflineRequest(
  url: string,
  signal: AbortSignal,
  wantsJson: boolean,
): Promise<ArrayBuffer | unknown> {
  const prefix = `${OFFLINE_PROTOCOL}://`;
  if (!url.startsWith(prefix)) return fetchResource(url, signal, wantsJson);

  const rest = url.slice(prefix.length);
  const slash = rest.indexOf('/');
  const kind = slash === -1 ? rest : rest.slice(0, slash);
  const token = slash === -1 ? '' : rest.slice(slash + 1);
  let originalUrl = token;
  try {
    originalUrl = decodeOfflineToken(token);
  } catch {
    throw new Error('Token peta offline tidak valid.');
  }

  if (kind === 'tile') {
    const match = await matchTileCoords(originalUrl);
    if (match) {
      const stored = await findOfflineTile(
        match.sourceId,
        match.tile.z,
        match.tile.x,
        match.tile.y,
      );
      if (stored) return base64ToArrayBuffer(stored.data);
    }
    return fetchResource(originalUrl, signal, false);
  }

  const asset = await findOfflineAsset(originalUrl);
  if (asset) return decodeStoredResource(asset.data, wantsJson);
  return fetchResource(originalUrl, signal, wantsJson);
}

let protocolRegistered = false;

/**
 * Registers `allmova://` with MapLibre. Every request first checks the offline
 * store and only falls through to the network when the tile is not cached, so
 * the same map works online, offline and partially downloaded.
 */
export function registerOfflineMapProtocol(): void {
  if (protocolRegistered || typeof window === 'undefined') return;
  try {
    maplibregl.addProtocol(OFFLINE_PROTOCOL, async (params, abortController) => {
      const wantsJson = params.type === 'json';
      const data = await handleOfflineRequest(
        params.url,
        abortController.signal,
        wantsJson,
      );
      return { data };
    });
    protocolRegistered = true;
  } catch {
    // A duplicate registration (hot reload) already provides the protocol.
    protocolRegistered = true;
  }
}

export function isOfflineProtocolRegistered(): boolean {
  return protocolRegistered;
}

export type OfflineSourcePlan = {
  style: StyleSpecification;
  styleUrl: string | null;
  sources: OfflineTileSource[];
  assets: { url: string; kind: OfflineAssetKind }[];
};

type StyleSource = {
  type?: string;
  tiles?: string[];
  url?: string;
  maxzoom?: number;
};

function sourceEntries(style: StyleSpecification): [string, StyleSource][] {
  return Object.entries(style.sources ?? {}) as [string, StyleSource][];
}

async function loadStyleSpec(
  provider: MapProvider,
  baseStyle: BaseMapStyle,
): Promise<{ style: StyleSpecification; styleUrl: string | null }> {
  const resolved = await resolveMapStyle(provider, baseStyle);
  if (typeof resolved !== 'string') return { style: resolved, styleUrl: null };
  const response = await fetch(resolved);
  if (!response.ok) throw new OfflineMapError(`Gaya peta gagal dimuat (HTTP ${response.status}).`);
  return { style: (await response.json()) as StyleSpecification, styleUrl: resolved };
}

async function resolveTemplates(source: StyleSource): Promise<{
  templates: string[];
  tilejsonUrl: string | null;
}> {
  if (Array.isArray(source.tiles) && source.tiles.length > 0) {
    return { templates: source.tiles, tilejsonUrl: null };
  }
  if (typeof source.url === 'string') {
    const response = await fetch(source.url);
    if (!response.ok) throw new OfflineMapError(`Sumber tile gagal dimuat (HTTP ${response.status}).`);
    const json = (await response.json()) as { tiles?: string[] };
    return { templates: json.tiles ?? [], tilejsonUrl: source.url };
  }
  return { templates: [], tilejsonUrl: null };
}

function collectFontStacks(style: StyleSpecification): string[] {
  const stacks = new Set<string>();
  for (const layer of style.layers ?? []) {
    if (layer.type !== 'symbol') continue;
    const font = (layer.layout as { 'text-font'?: unknown } | undefined)?.['text-font'];
    if (Array.isArray(font) && font.every((entry) => typeof entry === 'string')) {
      stacks.add((font as string[]).join(','));
    }
  }
  for (const fallback of DEFAULT_FONT_STACKS) stacks.add(fallback);
  return Array.from(stacks);
}

function collectAssetUrls(style: StyleSpecification, tilejsonUrls: string[]): {
  url: string;
  kind: OfflineAssetKind;
}[] {
  const assets: { url: string; kind: OfflineAssetKind }[] = [];
  const seen = new Set<string>();
  const add = (url: string, kind: OfflineAssetKind) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    assets.push({ url, kind });
  };

  for (const url of tilejsonUrls) add(url, 'tilejson');

  const glyphs = typeof style.glyphs === 'string' ? style.glyphs : null;
  if (glyphs) {
    for (const stack of collectFontStacks(style)) {
      for (const range of GLYPH_RANGES) {
        add(glyphs.replace('{fontstack}', stack).replace('{range}', range), 'glyph');
      }
    }
  }

  const sprite = typeof style.sprite === 'string' ? style.sprite : null;
  if (sprite) {
    for (const suffix of ['.json', '.png', '@2x.json', '@2x.png']) {
      add(`${sprite}${suffix}`, 'sprite');
    }
  }

  return assets;
}

function terrainSource(provider: MapProvider): { id: string; kind: OfflineSourceKind; template?: string; url?: string } | null {
  if (provider === 'maptiler') {
    return hasMaptilerKey
      ? { id: 'terrain-source', kind: 'raster-dem', url: MAPTILER_TERRAIN_TILEJSON }
      : null;
  }
  return {
    id: 'terrain-source',
    kind: 'raster-dem',
    template: OPEN_DATA_TERRAIN_TILE_TEMPLATE,
  };
}

/**
 * Resolves the actual tile/glyph/sprite URLs the active style will request.
 * `url`-based sources (TileJSON) are resolved once, here, and remembered as an
 * asset so the same JSON can be served offline.
 */
export async function collectOfflinePlan(
  provider: MapProvider,
  baseStyle: BaseMapStyle,
  includeTerrain: boolean,
): Promise<OfflineSourcePlan> {
  const { style, styleUrl } = await loadStyleSpec(provider, baseStyle);
  const sources: OfflineTileSource[] = [];
  const tilejsonUrls: string[] = [];

  for (const [id, source] of sourceEntries(style)) {
    if (id === 'terrain-source') continue;
    if (!source.type || !['vector', 'raster', 'raster-dem'].includes(source.type)) continue;
    const { templates, tilejsonUrl } = await resolveTemplates(source);
    if (tilejsonUrl) tilejsonUrls.push(tilejsonUrl);
    for (const template of templates) {
      sources.push({
        id,
        kind: source.type as OfflineSourceKind,
        template,
        maxzoom: source.maxzoom,
      });
    }
  }

  if (includeTerrain) {
    const terrain = terrainSource(provider);
    if (terrain) {
      if (terrain.template) {
        sources.push({
          id: terrain.id,
          kind: terrain.kind,
          template: terrain.template,
          maxzoom: 15,
        });
      } else if (terrain.url) {
        const resolved = await resolveTemplates({ url: terrain.url, type: 'raster-dem' });
        if (resolved.tilejsonUrl) tilejsonUrls.push(resolved.tilejsonUrl);
        for (const template of resolved.templates) {
          sources.push({
            id: terrain.id,
            kind: terrain.kind,
            template,
            maxzoom: 15,
          });
        }
      }
    }
  }

  const assets = collectAssetUrls(style, tilejsonUrls);
  if (styleUrl) assets.unshift({ url: styleUrl, kind: 'style' });
  return { style, styleUrl, sources, assets };
}

export type OfflineDownloadRequest = {
  name: string;
  provider: MapProvider;
  baseStyle?: BaseMapStyle;
  mode: OfflineRegionMode;
  bounds?: Bounds | null;
  coordinates?: LngLat[] | null;
  minZoom?: number;
  maxZoom?: number;
  includeTerrain?: boolean;
  bufferMeters?: number;
  onProgress?: (progress: OfflineDownloadProgress) => void;
  signal?: AbortSignal;
};

type TileTask = {
  kind: 'tile';
  sourceId: string;
  z: number;
  x: number;
  y: number;
  url: string;
};

type AssetTask = {
  kind: 'asset';
  url: string;
  assetKind: OfflineAssetKind;
  file: string;
};

type DownloadTask = TileTask | AssetTask;

function tileUrl(template: string, tile: TileCoord): string {
  return template
    .replace('{z}', String(tile.z))
    .replace('{x}', String(tile.x))
    .replace('{y}', String(tile.y))
    .replace('{s}', 'a')
    .replace('{r}', '');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runPool(
  tasks: DownloadTask[],
  worker: (task: DownloadTask) => Promise<void>,
  options: {
    concurrency: number;
    retries: number;
    signal?: AbortSignal;
    onDone: (failed: boolean) => void;
  },
): Promise<number> {
  let cursor = 0;
  let failed = 0;
  const runners = Array.from({ length: Math.min(options.concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      if (options.signal?.aborted) return;
      const task = tasks[cursor];
      cursor += 1;
      let attempt = 0;
      for (;;) {
        try {
          await worker(task);
          options.onDone(false);
          break;
        } catch (error) {
          if (options.signal?.aborted) return;
          if (attempt >= options.retries) {
            failed += 1;
            options.onDone(true);
            break;
          }
          attempt += 1;
          await delay(200 * attempt);
        }
      }
    }
  });
  await Promise.all(runners);
  return failed;
}

async function fetchAssetBase64(url: string, kind: OfflineAssetKind, signal?: AbortSignal): Promise<string> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status} untuk ${url}`);
  if (kind === 'style' || kind === 'tilejson') {
    return textToBase64(await response.text());
  }
  return arrayBufferToBase64(await response.arrayBuffer());
}

function makeRegionId(): string {
  return `offline-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function abortError(): Error {
  try {
    return new DOMException('Unduhan dibatalkan.', 'AbortError');
  } catch {
    return new OfflineMapError('Unduhan dibatalkan.');
  }
}

function tileListForRequest(request: OfflineDownloadRequest): {
  tiles: TileCoord[];
  total: number;
  truncated: boolean;
  bounds: Bounds | null;
} {
  const minZoom = request.minZoom ?? DEFAULT_OFFLINE_ZOOM.minZoom;
  const maxZoom = request.maxZoom ?? DEFAULT_OFFLINE_ZOOM.maxZoom;

  if (request.mode === 'route') {
    const coordinates = request.coordinates ?? [];
    if (coordinates.length < 2) {
      throw new OfflineMapError('Rute belum punya cukup titik untuk diunduh.');
    }
    const buffer = request.bufferMeters ?? ROUTE_CORRIDOR_BUFFER_METERS;
    const result = tilesForRouteCorridor(coordinates, buffer, minZoom, maxZoom);
    return {
      ...result,
      bounds: boundsForCoordinates(coordinates, buffer),
    };
  }

  if (!request.bounds) {
    throw new OfflineMapError('Area peta belum siap. Geser peta lalu coba lagi.');
  }
  const result = tilesForBounds(request.bounds, minZoom, maxZoom);
  return { ...result, bounds: request.bounds };
}

/**
 * Downloads a region and returns the saved manifest.
 *
 * Tiles are written one by one; the region only enters `regions.json` after
 * the queue finishes, so a cancelled or crashed download never shows up as a
 * usable offline map.
 */
export async function downloadOfflineRegion(
  request: OfflineDownloadRequest,
): Promise<OfflineRegion> {
  registerOfflineMapProtocol();

  const list = tileListForRequest(request);
  if (list.truncated || list.total > MAX_OFFLINE_TILES) {
    throw new OfflineMapError(
      `Area ini butuh ${list.total.toLocaleString('id-ID')} tile, melebihi batas ${MAX_OFFLINE_TILES.toLocaleString('id-ID')}. Perkecil area atau turunkan zoom maksimum.`,
    );
  }
  if (list.tiles.length === 0) {
    throw new OfflineMapError('Tidak ada tile pada area ini.');
  }

  const baseStyle = request.baseStyle ?? 'outdoor';
  const includeTerrain = request.includeTerrain === true;
  const plan = await collectOfflinePlan(request.provider, baseStyle, includeTerrain);
  const baseSources = plan.sources.filter((source) => source.kind !== 'raster-dem');
  if (baseSources.length === 0) {
    throw new OfflineMapError('Sumber tile peta tidak ditemukan.');
  }

  const tasks: DownloadTask[] = [];
  for (const source of baseSources) {
    for (const tile of list.tiles) {
      if (source.maxzoom !== undefined && tile.z > source.maxzoom) continue;
      tasks.push({
        kind: 'tile',
        sourceId: source.id,
        z: tile.z,
        x: tile.x,
        y: tile.y,
        url: tileUrl(source.template, tile),
      });
    }
  }

  if (includeTerrain) {
    const terrainSources = plan.sources.filter((source) => source.kind === 'raster-dem');
    for (const source of terrainSources) {
      for (const tile of list.tiles) {
        if (tile.z > TERRAIN_MAX_ZOOM) continue;
        tasks.push({
          kind: 'tile',
          sourceId: source.id,
          z: tile.z,
          x: tile.x,
          y: tile.y,
          url: tileUrl(source.template, tile),
        });
      }
    }
  }

  const assetTasks: AssetTask[] = plan.assets.map((asset) => ({
    kind: 'asset',
    url: asset.url,
    assetKind: asset.kind,
    file: offlineAssetFileName(asset.url),
  }));

  if (tasks.length > MAX_OFFLINE_TILES * Math.max(1, baseSources.length)) {
    throw new OfflineMapError('Area ini terlalu besar untuk diunduh sekaligus.');
  }

  const regionId = makeRegionId();
  const region: OfflineRegion = {
    id: regionId,
    name: request.name.trim().slice(0, 80) || 'Area Offline',
    provider: request.provider,
    createdAt: new Date().toISOString(),
    mode: request.mode,
    minZoom: request.minZoom ?? DEFAULT_OFFLINE_ZOOM.minZoom,
    maxZoom: request.maxZoom ?? DEFAULT_OFFLINE_ZOOM.maxZoom,
    includeTerrain,
    tileCount: 0,
    requestCount: tasks.length,
    bytes: 0,
    bounds: list.bounds
      ? [list.bounds.west, list.bounds.south, list.bounds.east, list.bounds.north]
      : null,
    sources: plan.sources,
    tileKeys: [],
    assets: [],
    failedRequests: 0,
    version: 1,
  };

  const total = tasks.length + assetTasks.length;
  let done = 0;
  let failed = 0;
  let bytes = 0;

  const report = (phase: 'tiles' | 'assets') => {
    request.onProgress?.({
      downloaded: done,
      total,
      failed,
      percent: total > 0 ? Math.round((done / total) * 100) : 0,
      bytes,
      phase,
    });
  };

  try {
    await runPool(
      tasks,
      async (task) => {
        if (task.kind !== 'tile') return;
        const response = await fetch(task.url, { signal: request.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const base64 = arrayBufferToBase64(await response.arrayBuffer());
        const written = await writeOfflineTile(
          regionId,
          task.sourceId,
          task.z,
          task.x,
          task.y,
          base64,
        );
        region.tileKeys.push(`${task.sourceId}|${task.z}/${task.x}/${task.y}`);
        region.tileCount += 1;
        bytes += written;
      },
      {
        concurrency: OFFLINE_DOWNLOAD_CONCURRENCY,
        retries: OFFLINE_DOWNLOAD_RETRIES,
        signal: request.signal,
        onDone: (didFail) => {
          if (didFail) failed += 1;
          done += 1;
          report('tiles');
        },
      },
    );

    if (request.signal?.aborted) throw abortError();

    // Glyphs/sprites are best effort: a missing label atlas must not discard a
    // region whose tiles downloaded fine.
    await runPool(
      assetTasks,
      async (task) => {
        if (task.kind !== 'asset') return;
        const base64 = await fetchAssetBase64(task.url, task.assetKind, request.signal);
        const ref: OfflineAssetRef = await writeOfflineAsset(
          regionId,
          { url: task.url, file: task.file, kind: task.assetKind },
          base64,
        );
        region.assets.push(ref);
        bytes += ref.bytes;
      },
      {
        concurrency: OFFLINE_DOWNLOAD_CONCURRENCY,
        retries: 1,
        signal: request.signal,
        onDone: (didFail) => {
          if (didFail) failed += 1;
          done += 1;
          report('assets');
        },
      },
    );

    if (request.signal?.aborted) throw abortError();
    if (region.tileCount === 0) {
      throw new OfflineMapError('Semua tile gagal diunduh. Periksa koneksi internet.');
    }

    region.bytes = bytes;
    region.failedRequests = failed;
    region.requestCount = tasks.length;
    await saveOfflineRegion(region);
    return region;
  } catch (error) {
    await removeOfflineRegion(regionId).catch(() => undefined);
    if (request.signal?.aborted) throw abortError();
    throw error;
  }
}

/** Synchronous estimate used by the UI before the network plan is resolved. */
export function estimateAreaTiles(
  bounds: Bounds | null,
  minZoom: number,
  maxZoom: number,
): { tiles: TileCoord[]; total: number; truncated: boolean } {
  if (!bounds) return { tiles: [], total: 0, truncated: false };
  return tilesForBounds(bounds, minZoom, maxZoom);
}

export function estimateRouteTiles(
  coordinates: LngLat[] | null,
  bufferMeters: number,
  minZoom: number,
  maxZoom: number,
): { tiles: TileCoord[]; total: number; truncated: boolean } {
  if (!coordinates || coordinates.length < 2) {
    return { tiles: [], total: 0, truncated: false };
  }
  return tilesForRouteCorridor(coordinates, bufferMeters, minZoom, maxZoom);
}
