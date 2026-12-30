import type { LngLatEle } from './polyline';
import {
  calculateElevationGain,
  normalizeActivityType,
  type ActivityType,
  type ElevationSource,
} from './valhalla';
import { isActivityWeather, type ActivityWeather } from './weatherService';
import { parseHikeWaypoints, type HikeWaypoint } from './hikeWaypoints';

/** Row shape returned by the `activities` table (PostgREST snake_case). */
export type ActivityRow = {
  id: string | number;
  user_id?: string | null;
  title: string | null;
  activity_type: string | null;
  is_planned_route: boolean | null;
  distance_meters: number | null;
  elevation_gain: number | null;
  duration_seconds: number | null;
  geojson: unknown;
  created_at: string | null;
  /** JSON array of hike waypoints; absent on databases without the column. */
  waypoints?: unknown;
};

export type ActivityGeoJson = {
  properties?: Record<string, unknown> | null;
};

export type ActivityRecord = {
  id: string | number;
  /** Owner id from `activities.user_id`; absent on legacy rows. */
  userId?: string | null;
  title: string;
  activityType: ActivityType;
  isPlannedRoute: boolean;
  distanceMeters: number;
  elevationGain: number;
  /** Where the profile came from; `null` on rows saved before the marker. */
  elevationSource: ElevationSource | null;
  durationSeconds: number;
  coordinates: LngLatEle[];
  createdAt: string;
  /** Only the GeoJSON properties are retained; geometry lives in `coordinates`. */
  geojson?: ActivityGeoJson | null;
  weather?: ActivityWeather | null;
  /** Hike "Tandai Pos" pins; always an array, empty for legacy rows. */
  waypoints?: HikeWaypoint[];
};

function toActivityType(value: string | null): ActivityType {
  return normalizeActivityType(value);
}

/**
 * Reads an EWKB/ISO WKB hex string into coordinates.
 *
 * PostgREST serialises a PostGIS `geometry` column as hex WKB rather than
 * GeoJSON, so a plain `select` hands back something like
 * `010200008001000000...` instead of `{ type: 'LineString', ... }`.
 */
function parseWkbHex(hex: string): LngLatEle[] | null {
  if (hex.length < 18 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;

  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  const view = new DataView(bytes.buffer);
  const little = view.getUint8(0) === 1;
  let offset = 1;
  if (offset + 4 > bytes.length) return null;

  const typeWord = view.getUint32(offset, little);
  offset += 4;

  const ewkbHasZ = (typeWord & 0x80000000) !== 0;
  const ewkbHasM = (typeWord & 0x40000000) !== 0;
  const hasSrid = (typeWord & 0x20000000) !== 0;
  const isoType = typeWord & 0x0fffffff;
  let baseType = isoType;
  let hasZ = ewkbHasZ;
  let hasM = ewkbHasM;

  // ISO WKB encodes the dimension in the type itself (1002 = LineString Z,
  // 2002 = LineString M, 3002 = LineString ZM).
  if (!ewkbHasZ && !ewkbHasM && isoType >= 1000) {
    baseType = isoType % 1000;
    const dimension = Math.floor(isoType / 1000);
    hasZ = dimension === 1 || dimension === 3;
    hasM = dimension === 2 || dimension === 3;
  }

  if (baseType !== 2) return null;
  if (hasSrid) offset += 4;
  if (offset + 4 > bytes.length) return null;

  const count = view.getUint32(offset, little);
  offset += 4;

  const stride = 2 + (hasZ ? 1 : 0) + (hasM ? 1 : 0);
  if (count === 0 || offset + count * stride * 8 > bytes.length) return null;

  const coordinates: LngLatEle[] = [];
  for (let i = 0; i < count; i += 1) {
    const lng = view.getFloat64(offset, little);
    const lat = view.getFloat64(offset + 8, little);
    const ele = hasZ ? view.getFloat64(offset + 16, little) : 0;
    const time = hasM ? view.getFloat64(offset + (hasZ ? 24 : 16), little) : null;
    offset += stride * 8;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
    const point: LngLatEle = [lng, lat, Number.isFinite(ele) ? ele : 0];
    if (time !== null && Number.isFinite(time)) point.push(time);
    coordinates.push(point);
  }

  return coordinates;
}

function toCoordinate(value: unknown): LngLatEle | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  const lng = Number(value[0]);
  const lat = Number(value[1]);
  const ele = Number(value[2]);
  const time = value.length > 3 ? Number(value[3]) : null;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  const point: LngLatEle = [lng, lat, Number.isFinite(ele) ? ele : 0];
  if (time !== null && Number.isFinite(time)) point.push(time);
  return point;
}

function fromGeoJson(value: unknown): LngLatEle[] | null {
  if (!value || typeof value !== 'object') return null;
  const geometry = value as { type?: string; coordinates?: unknown; geometry?: unknown };

  if (geometry.type === 'Feature' && geometry.geometry) return fromGeoJson(geometry.geometry);
  if (geometry.type !== 'LineString' || !Array.isArray(geometry.coordinates)) return null;

  const coordinates = geometry.coordinates
    .map(toCoordinate)
    .filter((point): point is LngLatEle => point !== null);
  return coordinates.length >= 2 ? coordinates : null;
}

/** Accepts a GeoJSON object, a GeoJSON string, or hex WKB from PostGIS. */
export function parseActivityGeometry(value: unknown): LngLatEle[] {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        return fromGeoJson(JSON.parse(trimmed)) ?? [];
      } catch {
        return [];
      }
    }
    return parseWkbHex(trimmed) ?? [];
  }
  return fromGeoJson(value) ?? [];
}

function toFiniteNumber(value: number | null, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readElevationSource(value: unknown): ElevationSource | null {
  return value === 'dem' || value === 'gps' || value === 'unavailable' ? value : null;
}

/**
 * Repairs a `0 m` gain from the geometry itself.
 *
 * A recording saved while the DEM was unreachable used to store `0` even
 * though the polyline still carried its Z profile. When the row says `0` and
 * the geometry has a real climb, the geometry wins; an explicit
 * `elevation_source: 'unavailable'` is trusted instead, because its Z column
 * was filled rather than measured.
 */
function resolveElevationGain(
  stored: number | null,
  coordinates: LngLatEle[],
  elevationSource: ElevationSource | null,
): number {
  const gain = toFiniteNumber(stored);
  if (gain !== 0 || elevationSource === 'unavailable') return gain;
  return Math.max(gain, calculateElevationGain(coordinates));
}

function readGeoJsonProperties(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!candidate || typeof candidate !== 'object') return null;
  const properties = (candidate as { properties?: unknown }).properties;
  return properties && typeof properties === 'object' && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : null;
}

/**
 * Re-attaches the per-fix times stored in the GeoJSON properties.
 *
 * A `geometry(LineStringZ, …)` column drops the fourth ordinate, so the pace
 * signal would disappear on reload and the HUD would show one constant speed.
 * `track_times` mirrors the timestamps and is only used when the geometry itself
 * carries none; a mismatched length or a non-monotonic array is ignored rather
 * than inventing a speed curve.
 */
function applyTrackTimes(
  coordinates: LngLatEle[],
  properties: Record<string, unknown> | null,
): LngLatEle[] {
  if (!properties || coordinates.length === 0) return coordinates;
  const raw = properties.track_times;
  if (!Array.isArray(raw) || raw.length !== coordinates.length) return coordinates;
  if (coordinates.every((point) => typeof point[3] === 'number' && Number.isFinite(point[3]))) {
    return coordinates;
  }

  const times: number[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const time = Number(raw[index]);
    if (!Number.isFinite(time) || time <= 0) return coordinates;
    if (index > 0 && time < times[index - 1]) return coordinates;
    times.push(time);
  }

  return coordinates.map((point, index) => [point[0], point[1], point[2], times[index]]);
}

export function toActivityRecord(row: ActivityRow): ActivityRecord | null {
  const parsedCoordinates = parseActivityGeometry(row.geojson);
  if (parsedCoordinates.length < 2) return null;

  const properties = readGeoJsonProperties(row.geojson);
  const coordinates = applyTrackTimes(parsedCoordinates, properties);
  const weather = properties && isActivityWeather(properties.weather) ? properties.weather : null;
  const elevationSource = readElevationSource(properties?.elevation_source);
  // The dedicated column wins; the GeoJSON copy keeps waypoints readable on a
  // database that predates the migration.
  const waypoints = parseHikeWaypoints(row.waypoints ?? properties?.waypoints);

  return {
    id: row.id,
    userId: typeof row.user_id === 'string' ? row.user_id : null,
    title: row.title?.trim() || 'Aktivitas tanpa judul',
    activityType: toActivityType(row.activity_type),
    isPlannedRoute: row.is_planned_route === true,
    distanceMeters: toFiniteNumber(row.distance_meters),
    elevationGain: resolveElevationGain(row.elevation_gain, coordinates, elevationSource),
    elevationSource,
    durationSeconds: toFiniteNumber(row.duration_seconds),
    coordinates,
    createdAt: row.created_at ?? '',
    geojson: properties ? { properties } : null,
    weather,
    waypoints,
  };
}

export function formatActivityDate(iso: string): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return 'Tanggal tidak tersedia';
  return date.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
