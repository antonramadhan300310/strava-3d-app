/** Shared Offline Maps data shapes (storage ↔ download engine ↔ UI). */

export type OfflineRegionMode = 'area' | 'route';

export type OfflineSourceKind = 'vector' | 'raster' | 'raster-dem';

export type OfflineTileSource = {
  id: string;
  kind: OfflineSourceKind;
  /** URL template with `{z}/{x}/{y}` placeholders. */
  template: string;
  maxzoom?: number;
};

export type OfflineAssetKind = 'style' | 'tilejson' | 'glyph' | 'sprite';

export type OfflineAssetRef = {
  /** Original network URL, used as the offline lookup key. */
  url: string;
  /** File name inside the region's `assets/` folder. */
  file: string;
  kind: OfflineAssetKind;
  bytes: number;
};

export type OfflineRegion = {
  id: string;
  name: string;
  provider: string;
  createdAt: string;
  mode: OfflineRegionMode;
  minZoom: number;
  maxZoom: number;
  includeTerrain: boolean;
  tileCount: number;
  requestCount: number;
  /** Actual bytes written, summed as tiles and assets are stored. */
  bytes: number;
  /** `[west, south, east, north]`. */
  bounds: [number, number, number, number] | null;
  sources: OfflineTileSource[];
  /** `${sourceId}|${z}/${x}/${y}` for every stored tile. */
  tileKeys: string[];
  assets: OfflineAssetRef[];
  failedRequests: number;
  version: 1;
};

export type OfflineDownloadProgress = {
  downloaded: number;
  total: number;
  failed: number;
  percent: number;
  bytes: number;
  phase: 'tiles' | 'assets';
};

export type OfflineStorageUsage = {
  bytes: number;
  regionCount: number;
  native: boolean;
};
