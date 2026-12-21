import { Capacitor, CapacitorHttp } from '@capacitor/core';
import type { LngLat } from './polyline';
import {
  formatDistanceMeters,
  haversineMeters,
  isValidLatLng,
  normalizeIndonesianQuery,
  type CoordinateMatch,
} from './placeSearch';

export type PlaceSuggestion = {
  id: string;
  /** Street, place or POI name, shown as the bold first line. */
  name: string;
  /** District/city context, shown underneath. */
  subtitle: string;
  /** `[lng, lat]` so it can be pushed straight into a route. */
  coords: LngLat;
  /** Metres from the map centre/user location, when a bias centre was given. */
  distanceMeters?: number;
  /** `2,4 km` / `450 m`, ready for the result row. */
  distanceLabel?: string;
};

export type BiasCenter = { lat: number; lng: number };

const PHOTON_URL = 'https://photon.komoot.io/api/';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
/** Server-side resolver for `maps.app.goo.gl` / `goo.gl/maps` short links. */
export const SHORT_MAP_LINK_ENDPOINT = 'https://allmova.vercel.app/api/resolve-map-link';
export const SHORT_MAP_LINK_FALLBACK_LABEL = 'Lokasi Google Maps';
const RESULT_LIMIT = 5;
const FETCH_LIMIT = 8;
const REQUEST_TIMEOUT_MS = 6000;
/** The resolver follows redirects and may geocode a place name, so it gets its own budget. */
const RESOLVER_TIMEOUT_MS = 12000;
const OFFLINE_MESSAGE = 'Pencarian alamat butuh koneksi internet';
const RESOLVER_TIMEOUT_MESSAGE = 'Server pembaca link terlalu lama merespons';
const RESOLVER_NETWORK_MESSAGE =
  'Tidak dapat menghubungi server pembaca link—periksa koneksi internet';
// Photon's bbox order is minLon, minLat, maxLon, maxLat.
const INDONESIA_BBOX = '95.0,-11.0,141.0,6.0';
const MIN_QUERY_LENGTH = 3;

type PhotonProperties = {
  osm_id?: number;
  osm_type?: string;
  name?: string;
  street?: string;
  housenumber?: string;
  district?: string;
  locality?: string;
  city?: string;
  town?: string;
  village?: string;
  county?: string;
  state?: string;
  country?: string;
  postcode?: string;
};

type PhotonFeature = {
  properties?: PhotonProperties;
  geometry?: { coordinates?: number[] };
};

type PhotonResponse = { features?: PhotonFeature[] };

type NominatimPlace = {
  place_id?: number;
  display_name?: string;
  lat?: string;
  lon?: string;
  name?: string;
};

function isAbortError(cause: unknown): boolean {
  return cause instanceof DOMException
    ? cause.name === 'AbortError'
    : cause instanceof Error && cause.name === 'AbortError';
}

function uniqueParts(parts: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const value = part?.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function parsePhoton(data: PhotonResponse): PlaceSuggestion[] {
  const features = data.features ?? [];
  const suggestions: PlaceSuggestion[] = [];

  features.forEach((feature, index) => {
    const coords = feature.geometry?.coordinates;
    if (!coords || coords.length < 2) return;
    const [lng, lat] = coords;
    if (!isValidLatLng(lat, lng)) return;

    const p = feature.properties ?? {};
    const street = [p.street, p.housenumber].filter(Boolean).join(' ').trim();
    const name =
      p.name?.trim() ||
      street ||
      p.city ||
      p.town ||
      p.village ||
      p.locality ||
      p.county ||
      'Lokasi';

    const subtitle = uniqueParts([
      p.district,
      p.city,
      p.town,
      p.village,
      p.county,
      p.state,
      p.country,
    ])
      .filter((part) => part !== name)
      .slice(0, 3)
      .join(', ');

    suggestions.push({
      id: `${p.osm_type ?? 'photon'}-${p.osm_id ?? index}`,
      name,
      subtitle,
      coords: [lng, lat],
    });
  });

  return suggestions;
}

function parseNominatim(rows: NominatimPlace[]): PlaceSuggestion[] {
  const suggestions: PlaceSuggestion[] = [];

  rows.forEach((row, index) => {
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    if (!isValidLatLng(lat, lon)) return;

    const parts = (row.display_name ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    const name = row.name?.trim() || parts[0] || 'Lokasi';
    const subtitle = parts.filter((part) => part !== name).slice(0, 3).join(', ');

    suggestions.push({
      id: `nominatim-${row.place_id ?? index}`,
      name,
      subtitle,
      coords: [lon, lat],
    });
  });

  return suggestions;
}

/**
 * `fetch` with a hard timeout, linked to the caller's AbortSignal. A timeout is
 * reported as an ordinary error so the caller can fall back to the next
 * provider; only a caller-initiated abort propagates as `AbortError`.
 */
async function requestJson<T>(url: string, signal: AbortSignal | undefined): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;

  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as T;
  } catch (cause) {
    if (timedOut) throw new Error('timeout');
    throw cause;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

async function fetchPhoton(
  query: string,
  biasCenter: BiasCenter | undefined,
  signal: AbortSignal | undefined,
): Promise<PlaceSuggestion[]> {
  const params = new URLSearchParams({
    q: query,
    limit: String(FETCH_LIMIT),
    bbox: INDONESIA_BBOX,
  });
  if (biasCenter) {
    params.set('lat', String(biasCenter.lat));
    params.set('lon', String(biasCenter.lng));
  }

  const data = await requestJson<PhotonResponse>(`${PHOTON_URL}?${params.toString()}`, signal);
  return parsePhoton(data);
}

function biasViewbox(center: BiasCenter, spanDegrees = 1.5): string {
  const minLng = Math.max(-180, center.lng - spanDegrees);
  const maxLng = Math.min(180, center.lng + spanDegrees);
  const minLat = Math.max(-90, center.lat - spanDegrees);
  const maxLat = Math.min(90, center.lat + spanDegrees);
  return `${minLng},${minLat},${maxLng},${maxLat}`;
}

async function fetchNominatim(
  query: string,
  biasCenter: BiasCenter | undefined,
  signal: AbortSignal | undefined,
): Promise<PlaceSuggestion[]> {
  const params = new URLSearchParams({
    format: 'json',
    q: query,
    limit: String(FETCH_LIMIT),
    countrycodes: 'id',
    'accept-language': 'id',
  });
  // `bounded=0` keeps a nearby result from hiding a better exact match elsewhere.
  if (biasCenter) {
    params.set('viewbox', biasViewbox(biasCenter));
    params.set('bounded', '0');
  }

  const data = await requestJson<NominatimPlace[]>(
    `${NOMINATIM_URL}?${params.toString()}`,
    signal,
  );
  return parseNominatim(data);
}

function nameRelevance(name: string, query: string): number {
  const normalizedName = name.trim().toLowerCase();
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedName || !normalizedQuery) return 0;
  if (normalizedName === normalizedQuery) return 3;
  if (normalizedName.startsWith(normalizedQuery)) return 2;
  if (normalizedName.includes(normalizedQuery)) return 1;
  return 0;
}

function finalizeResults(
  items: PlaceSuggestion[],
  query: string,
  origin: BiasCenter | undefined,
): PlaceSuggestion[] {
  const seen = new Set<string>();
  const unique: PlaceSuggestion[] = [];

  for (const item of items) {
    const [lng, lat] = item.coords;
    if (!isValidLatLng(lat, lng)) continue;
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const distance = origin ? haversineMeters(origin, { lat, lng }) : null;
    unique.push({
      ...item,
      distanceMeters: distance ?? undefined,
      distanceLabel: distance === null ? undefined : formatDistanceMeters(distance),
    });
  }

  const ranked = unique.map((item, index) => ({
    item,
    index,
    relevance: nameRelevance(item.name, query),
  }));

  ranked.sort((a, b) => {
    if (b.relevance !== a.relevance) return b.relevance - a.relevance;
    const distanceA = a.item.distanceMeters ?? Number.POSITIVE_INFINITY;
    const distanceB = b.item.distanceMeters ?? Number.POSITIVE_INFINITY;
    if (distanceA !== distanceB) return distanceA - distanceB;
    return a.index - b.index;
  });

  return ranked.slice(0, RESULT_LIMIT).map((entry) => entry.item);
}

/**
 * Free address/POI search with no API key: Photon (Komoot) first with an
 * Indonesia bbox and location bias, Nominatim as the fallback. Results are
 * de-duplicated, ranked by name relevance then distance from the map centre,
 * and each one carries a formatted distance label.
 *
 * Never throws for network problems — the caller gets a short offline message
 * instead, so a failed search cannot break the route screen.
 */
export async function searchPlaces(
  query: string,
  biasCenter?: BiasCenter,
  signal?: AbortSignal,
): Promise<PlaceSuggestion[]> {
  const normalized = normalizeIndonesianQuery(query);
  if (normalized.length < MIN_QUERY_LENGTH) return [];

  try {
    const photon = await fetchPhoton(normalized, biasCenter, signal);
    if (photon.length > 0) return finalizeResults(photon, normalized, biasCenter);
  } catch (cause) {
    if (isAbortError(cause) && signal?.aborted) throw cause;
  }

  try {
    const nominatim = await fetchNominatim(normalized, biasCenter, signal);
    return finalizeResults(nominatim, normalized, biasCenter);
  } catch (cause) {
    if (isAbortError(cause) && signal?.aborted) throw cause;
  }

  throw new Error(OFFLINE_MESSAGE);
}

export type ShortMapLinkFailure = 'aborted' | 'unavailable';

export type ShortMapLinkSuccess = {
  ok: true;
  place: CoordinateMatch;
  /** The point came from geocoding the place name, not a coordinate in the link. */
  approximate: boolean;
  cached: boolean;
};

export type ShortMapLinkError = {
  ok: false;
  reason: ShortMapLinkFailure;
  /** Honest server or network message, ready to show in the UI. */
  message: string;
  retryable: boolean;
  status?: number;
};

export type ShortMapLinkResult = ShortMapLinkSuccess | ShortMapLinkError;

type ResolverAttempt =
  | { kind: 'response'; status: number; ok: boolean; data: unknown }
  | { kind: 'timeout' }
  | { kind: 'network' };

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' });
}

function readFiniteNumber(value: unknown): number | null {
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  return Number.isFinite(numeric) ? numeric : null;
}

function readLatLngPair(value: unknown): { lat: number; lng: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const lat = readFiniteNumber(source.lat ?? source.latitude);
  const lng = readFiniteNumber(source.lng ?? source.lon ?? source.longitude);
  if (lat === null || lng === null) return null;
  return isValidLatLng(lat, lng) ? { lat, lng } : null;
}

function readLabel(source: Record<string, unknown>): string | null {
  for (const key of ['label', 'name', 'title', 'place', 'query']) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function readBoolean(source: Record<string, unknown>, key: string): boolean | null {
  const value = source[key];
  return typeof value === 'boolean' ? value : null;
}

function collectCandidateObjects(
  value: unknown,
  depth: number,
  out: Record<string, unknown>[],
): void {
  if (depth < 0 || !value || typeof value !== 'object' || Array.isArray(value)) return;
  const source = value as Record<string, unknown>;
  out.push(source);
  for (const key of ['location', 'coordinates', 'result', 'data', 'point']) {
    collectCandidateObjects(source[key], depth - 1, out);
  }
}

/**
 * Reads the resolver payload without trusting one exact shape: coordinates may
 * sit at the top level or nest inside `location`/`coordinates`/`result`/`data`.
 * Returns `null` when no valid pair can be found.
 */
export function parseShortMapLinkResponse(
  data: unknown,
): { lat: number; lng: number; label: string; approximate: boolean } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const root = data as Record<string, unknown>;

  const candidates: Record<string, unknown>[] = [];
  collectCandidateObjects(root, 2, candidates);

  for (const candidate of candidates) {
    const pair = readLatLngPair(candidate);
    if (!pair) continue;
    // The label may live beside the coordinates or on an ancestor object.
    const label =
      readLabel(candidate) ??
      candidates.map(readLabel).find((value): value is string => Boolean(value)) ??
      SHORT_MAP_LINK_FALLBACK_LABEL;
    const approximate = candidates.some((entry) => readBoolean(entry, 'approximate') === true);
    return { ...pair, label, approximate };
  }

  return null;
}

function readFailure(
  data: unknown,
): { message: string | null; retryable: boolean | null } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { message: null, retryable: null };
  }
  const source = data as Record<string, unknown>;
  const error = typeof source.error === 'string' ? source.error.trim() : '';
  const code = typeof source.code === 'string' ? source.code.trim() : '';
  const message = error || (code ? `Kode: ${code}` : '');
  return { message: message || null, retryable: readBoolean(source, 'retryable') };
}

function readCached(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return readBoolean(data as Record<string, unknown>, 'cached') === true;
}

function statusMessage(status: number): string {
  if (status === 422) return 'Link Google Maps tidak dapat dibaca oleh server (422)';
  if (status === 404) return 'Link Google Maps tidak ditemukan (404)';
  if (status >= 500) return `Server pembaca link sedang bermasalah (${status})`;
  return `Gagal membaca link Google Maps (HTTP ${status})`;
}

function isRetryableStatus(status: number): boolean {
  return status === 422 || status >= 500;
}

function failure(
  reason: ShortMapLinkFailure,
  message: string,
  retryable: boolean,
  status?: number,
): ShortMapLinkError {
  return status === undefined
    ? { ok: false, reason, message, retryable }
    : { ok: false, reason, message, retryable, status };
}

function normalizeNativeData(data: unknown): unknown {
  if (typeof data !== 'string') return data ?? null;
  const trimmed = data.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return data;
  }
}

async function readWebBody(response: Response): Promise<unknown> {
  if (typeof response.text === 'function') {
    let text = '';
    try {
      text = await response.text();
    } catch {
      return null;
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestResolverWeb(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ResolverAttempt> {
  const controller = new AbortController();
  let timedOut = false;

  const forwardAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, RESOLVER_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    const data = await readWebBody(response);
    return { kind: 'response', status: response.status, ok: response.ok, data };
  } catch (cause) {
    if (signal?.aborted) throw abortError();
    if (timedOut) return { kind: 'timeout' };
    throw cause;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

/** `CapacitorHttp` ignores an AbortSignal, so the caller's abort races the request. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function requestResolverNative(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ResolverAttempt> {
  try {
    const response = await abortable(
      CapacitorHttp.get({
        url,
        responseType: 'json',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        connectTimeout: RESOLVER_TIMEOUT_MS,
        readTimeout: RESOLVER_TIMEOUT_MS,
      }),
      signal,
    );
    return {
      kind: 'response',
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      data: normalizeNativeData(response.data),
    };
  } catch (cause) {
    if (isAbortError(cause)) throw cause;
    return { kind: 'network' };
  }
}

function requestResolverOnce(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ResolverAttempt> {
  return Capacitor.isNativePlatform()
    ? requestResolverNative(url, signal)
    : requestResolverWeb(url, signal);
}

async function attemptResolver(
  url: string,
  signal: AbortSignal | undefined,
): Promise<ResolverAttempt | { kind: 'aborted' }> {
  try {
    return await requestResolverOnce(url, signal);
  } catch (cause) {
    if (isAbortError(cause) && signal?.aborted) return { kind: 'aborted' };
    return { kind: 'network' };
  }
}

function evaluateAttempt(attempt: ResolverAttempt): ShortMapLinkResult {
  if (attempt.kind === 'timeout') {
    return failure('unavailable', RESOLVER_TIMEOUT_MESSAGE, true);
  }
  if (attempt.kind === 'network') {
    return failure('unavailable', RESOLVER_NETWORK_MESSAGE, true);
  }

  const parsed = parseShortMapLinkResponse(attempt.data);
  if (parsed) {
    return {
      ok: true,
      approximate: parsed.approximate,
      cached: readCached(attempt.data),
      place: {
        lat: parsed.lat,
        lng: parsed.lng,
        coords: [parsed.lng, parsed.lat],
        label: parsed.label,
        source: 'google-maps',
        approximate: parsed.approximate,
      },
    };
  }

  const server = readFailure(attempt.data);
  const retryable = server.retryable ?? isRetryableStatus(attempt.status);
  return failure(
    'unavailable',
    server.message ?? statusMessage(attempt.status),
    retryable,
    attempt.status,
  );
}

/**
 * Resolves a Google Maps short link through the server endpoint, which follows
 * the redirect and extracts the coordinates (a WebView cannot do that itself).
 *
 * A transient failure (422, 5xx, timeout, or `retryable: true` from the server)
 * is retried once with a cache-buster. Never throws: offline, a timeout, a
 * non-2xx answer or an unparseable body resolve to `ok: false` with an honest
 * message, and a caller abort is reported as `reason: 'aborted'`.
 */
export async function resolveShortMapLink(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<ShortMapLinkResult> {
  const target = rawUrl.trim();
  if (!target) return failure('unavailable', 'Link Google Maps kosong', false);

  const baseUrl = `${SHORT_MAP_LINK_ENDPOINT}?url=${encodeURIComponent(target)}`;

  const first = await attemptResolver(baseUrl, signal);
  if (first.kind === 'aborted') return failure('aborted', '', false);

  const firstResult = evaluateAttempt(first);
  if (firstResult.ok || !firstResult.retryable) return firstResult;

  const retry = await attemptResolver(`${baseUrl}&_=${Date.now()}`, signal);
  if (retry.kind === 'aborted') return failure('aborted', '', false);

  return evaluateAttempt(retry);
}
