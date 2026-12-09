import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import type {
  OfflineAssetKind,
  OfflineAssetRef,
  OfflineRegion,
  OfflineStorageUsage,
} from './offlineMapTypes';

/**
 * Offline tile storage.
 *
 * On Android the files live in `Directory.Data` (`offline-maps/…`), which the
 * WebView cache cleaner never touches. On the web — and on old APKs that ship
 * without the Filesystem plugin — the same API falls back to IndexedDB so the
 * preview never crashes.
 */

export const OFFLINE_STORAGE_ROOT = 'offline-maps';
const REGION_INDEX_PATH = `${OFFLINE_STORAGE_ROOT}/regions.json`;
const IDB_NAME = 'allmova-offline-maps';
const IDB_VERSION = 1;

let regionCache: OfflineRegion[] | null = null;
let nativeOverride: boolean | null = null;

export function isOfflineStorageNative(): boolean {
  if (nativeOverride !== null) return nativeOverride;
  try {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('Filesystem');
  } catch {
    return false;
  }
}

/** Test seam: force the native or web branch without a device. */
export function setOfflineStorageNativeForTests(value: boolean | null): void {
  nativeOverride = value;
  regionCache = null;
}

export function invalidateOfflineRegionCache(): void {
  regionCache = null;
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'source';
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function offlineAssetFileName(url: string): string {
  return `${fnv1a(url)}-${url.length.toString(36)}.bin`;
}

export function offlineTilePath(
  regionId: string,
  sourceId: string,
  z: number,
  x: number,
  y: number,
): string {
  return `${OFFLINE_STORAGE_ROOT}/${regionId}/tiles/${sanitizeSegment(sourceId)}/${z}/${x}/${y}.bin`;
}

function offlineAssetPath(regionId: string, file: string): string {
  return `${OFFLINE_STORAGE_ROOT}/${regionId}/assets/${file}`;
}

export function offlineTileKey(sourceId: string, z: number, x: number, y: number): string {
  return `${sourceId}|${z}/${x}/${y}`;
}

export function base64ByteLength(base64: string): number {
  const clean = base64.replace(/=+$/, '');
  return Math.floor((clean.length * 3) / 4);
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function textToBase64(text: string): string {
  return arrayBufferToBase64(new TextEncoder().encode(text).buffer as ArrayBuffer);
}

export function base64ToText(base64: string): string {
  return new TextDecoder().decode(new Uint8Array(base64ToArrayBuffer(base64)));
}

async function ensureNativeDir(path: string): Promise<void> {
  try {
    await Filesystem.mkdir({ path, directory: Directory.Data, recursive: true });
  } catch {
    // Already exists is the normal case; a real failure surfaces on write.
  }
}

async function readNativeIndex(): Promise<OfflineRegion[]> {
  try {
    const result = await Filesystem.readFile({
      path: REGION_INDEX_PATH,
      directory: Directory.Data,
      encoding: Encoding.UTF8,
    });
    const parsed = JSON.parse(String(result.data)) as unknown;
    return Array.isArray(parsed) ? (parsed as OfflineRegion[]) : [];
  } catch {
    return [];
  }
}

async function writeNativeIndex(regions: OfflineRegion[]): Promise<void> {
  await ensureNativeDir(OFFLINE_STORAGE_ROOT);
  await Filesystem.writeFile({
    path: REGION_INDEX_PATH,
    directory: Directory.Data,
    data: JSON.stringify(regions),
    encoding: Encoding.UTF8,
    recursive: true,
  });
}

type IdbTileRecord = {
  key: string;
  lookup: string;
  regionId: string;
  data: string;
  bytes: number;
};

type IdbAssetRecord = {
  key: string;
  url: string;
  regionId: string;
  file: string;
  data: string;
  bytes: number;
};

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB tidak tersedia.'));
      return;
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('regions')) {
        db.createObjectStore('regions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('tiles')) {
        const tiles = db.createObjectStore('tiles', { keyPath: 'key' });
        tiles.createIndex('lookup', 'lookup', { unique: false });
        tiles.createIndex('region', 'regionId', { unique: false });
      }
      if (!db.objectStoreNames.contains('assets')) {
        const assets = db.createObjectStore('assets', { keyPath: 'key' });
        assets.createIndex('url', 'url', { unique: false });
        assets.createIndex('region', 'regionId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB gagal dibuka.'));
  });
  return dbPromise;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request gagal.'));
  });
}

async function idbGetAll<T>(store: string, index?: string, query?: IDBValidKey): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const source = index ? tx.objectStore(store).index(index) : tx.objectStore(store);
    const request = query === undefined ? source.getAll() : source.getAll(query);
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB baca gagal.'));
  });
}

async function idbPut(store: string, value: unknown): Promise<void> {
  const db = await openDb();
  await idbRequest(db.transaction(store, 'readwrite').objectStore(store).put(value));
}

async function idbDelete(store: string, key: IDBValidKey): Promise<void> {
  const db = await openDb();
  await idbRequest(db.transaction(store, 'readwrite').objectStore(store).delete(key));
}

async function idbDeleteByRegion(store: string, regionId: string): Promise<void> {
  const db = await openDb();
  const records = await new Promise<{ key: string }[]>((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const request = tx.objectStore(store).index('region').getAll(regionId);
    request.onsuccess = () => resolve(request.result as { key: string }[]);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB baca gagal.'));
  });
  if (records.length === 0) return;
  const tx = db.transaction(store, 'readwrite');
  const objectStore = tx.objectStore(store);
  for (const record of records) objectStore.delete(record.key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB hapus gagal.'));
  });
}

export async function loadOfflineRegions(force = false): Promise<OfflineRegion[]> {
  if (!force && regionCache) return regionCache;
  let regions: OfflineRegion[];
  if (isOfflineStorageNative()) {
    regions = await readNativeIndex();
  } else {
    try {
      regions = await idbGetAll<OfflineRegion>('regions');
    } catch {
      regions = [];
    }
  }
  regions.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  regionCache = regions;
  return regions;
}

export async function saveOfflineRegion(region: OfflineRegion): Promise<void> {
  if (isOfflineStorageNative()) {
    const regions = (await loadOfflineRegions(true)).filter((entry) => entry.id !== region.id);
    await writeNativeIndex([region, ...regions]);
  } else {
    await idbPut('regions', region);
  }
  regionCache = null;
}

export async function removeOfflineRegion(regionId: string): Promise<void> {
  if (isOfflineStorageNative()) {
    try {
      await Filesystem.rmdir({
        path: `${OFFLINE_STORAGE_ROOT}/${regionId}`,
        directory: Directory.Data,
        recursive: true,
      });
    } catch {
      // A missing folder is already the desired state.
    }
    const regions = (await loadOfflineRegions(true)).filter((entry) => entry.id !== regionId);
    await writeNativeIndex(regions);
  } else {
    await idbDelete('regions', regionId);
    await idbDeleteByRegion('tiles', regionId);
    await idbDeleteByRegion('assets', regionId);
  }
  regionCache = null;
}

export async function writeOfflineTile(
  regionId: string,
  sourceId: string,
  z: number,
  x: number,
  y: number,
  base64: string,
): Promise<number> {
  const bytes = base64ByteLength(base64);
  if (isOfflineStorageNative()) {
    await Filesystem.writeFile({
      path: offlineTilePath(regionId, sourceId, z, x, y),
      directory: Directory.Data,
      data: base64,
      recursive: true,
    });
  } else {
    await idbPut('tiles', {
      key: `${regionId}|${offlineTileKey(sourceId, z, x, y)}`,
      lookup: offlineTileKey(sourceId, z, x, y),
      regionId,
      data: base64,
      bytes,
    } satisfies IdbTileRecord);
  }
  return bytes;
}

export async function readOfflineTile(
  regionId: string,
  sourceId: string,
  z: number,
  x: number,
  y: number,
): Promise<string | null> {
  if (isOfflineStorageNative()) {
    try {
      const result = await Filesystem.readFile({
        path: offlineTilePath(regionId, sourceId, z, x, y),
        directory: Directory.Data,
      });
      return String(result.data);
    } catch {
      return null;
    }
  }
  const db = await openDb();
  const record = await idbRequest<IdbTileRecord | undefined>(
    db
      .transaction('tiles', 'readonly')
      .objectStore('tiles')
      .get(`${regionId}|${offlineTileKey(sourceId, z, x, y)}`),
  );
  return record?.data ?? null;
}

/**
 * Finds a stored tile across every region. The region index is cached, so this
 * is one file read per tile rather than one index read per tile.
 */
export async function findOfflineTile(
  sourceId: string,
  z: number,
  x: number,
  y: number,
): Promise<{ regionId: string; data: string } | null> {
  const lookup = offlineTileKey(sourceId, z, x, y);
  const regions = await loadOfflineRegions();
  const owner = regions.find((region) => tileKeysOf(region).has(lookup));
  if (!owner) return null;
  const data = await readOfflineTile(owner.id, sourceId, z, x, y);
  return data ? { regionId: owner.id, data } : null;
}

const tileKeySetCache = new WeakMap<OfflineRegion, Set<string>>();

function tileKeysOf(region: OfflineRegion): Set<string> {
  let keys = tileKeySetCache.get(region);
  if (!keys) {
    keys = new Set(region.tileKeys);
    tileKeySetCache.set(region, keys);
  }
  return keys;
}

export async function writeOfflineAsset(
  regionId: string,
  asset: { url: string; file: string; kind: OfflineAssetKind },
  base64: string,
): Promise<OfflineAssetRef> {
  const bytes = base64ByteLength(base64);
  if (isOfflineStorageNative()) {
    await Filesystem.writeFile({
      path: offlineAssetPath(regionId, asset.file),
      directory: Directory.Data,
      data: base64,
      recursive: true,
    });
  } else {
    await idbPut('assets', {
      key: `${regionId}|${asset.url}`,
      url: asset.url,
      regionId,
      file: asset.file,
      data: base64,
      bytes,
    } satisfies IdbAssetRecord);
  }
  return { ...asset, bytes };
}

export async function findOfflineAsset(
  url: string,
): Promise<{ regionId: string; data: string; kind: OfflineAssetKind } | null> {
  const regions = await loadOfflineRegions();
  const owner = regions.find((region) => region.assets.some((asset) => asset.url === url));
  const asset = owner?.assets.find((entry) => entry.url === url);
  if (!owner || !asset) return null;

  if (isOfflineStorageNative()) {
    try {
      const result = await Filesystem.readFile({
        path: offlineAssetPath(owner.id, asset.file),
        directory: Directory.Data,
      });
      return { regionId: owner.id, data: String(result.data), kind: asset.kind };
    } catch {
      return null;
    }
  }

  try {
    const db = await openDb();
    const record = await idbRequest<IdbAssetRecord | undefined>(
      db
        .transaction('assets', 'readonly')
        .objectStore('assets')
        .get(`${owner.id}|${url}`),
    );
    return record ? { regionId: owner.id, data: record.data, kind: asset.kind } : null;
  } catch {
    return null;
  }
}

export async function getOfflineStorageUsage(): Promise<OfflineStorageUsage> {
  const regions = await loadOfflineRegions(true);
  return {
    bytes: regions.reduce((total, region) => total + (region.bytes || 0), 0),
    regionCount: regions.length,
    native: isOfflineStorageNative(),
  };
}

export async function hasOfflineRegions(): Promise<boolean> {
  return (await loadOfflineRegions()).length > 0;
}
