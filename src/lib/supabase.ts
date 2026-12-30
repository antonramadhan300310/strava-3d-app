import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { ActivityType, ElevationSource } from './valhalla';
import { timestampOf, trackTimesOf, type LngLatEle } from './polyline';
import { toActivityRecord, type ActivityRecord, type ActivityRow } from './activity';
import {
  toCuratedRoute,
  type CuratedRoute,
  type CuratedRouteRow,
} from './curatedRoutes';
import { serializeHikeWaypoints, type HikeWaypoint } from './hikeWaypoints';
import type { ActivityWeather } from './weatherService';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';

export const isSupabaseConfigured = SUPABASE_URL.length > 0 && SUPABASE_ANON_KEY.length > 0;

let client: SupabaseClient | null = null;

function getClient(): SupabaseClient {
  if (!isSupabaseConfigured) {
    throw new Error('Server ALLMOVA belum dikonfigurasi. Hubungi admin aplikasi.');
  }
  if (!client) {
    client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
  return client;
}

/** Read-only helpers degrade gracefully instead of throwing when unconfigured. */
export function getSupabaseClientOrNull(): SupabaseClient | null {
  return isSupabaseConfigured ? getClient() : null;
}

export type PlannedRoute = {
  userId: string;
  title: string;
  activityType: ActivityType;
  distanceMeters: number;
  elevationGain: number;
  durationSeconds: number;
  coordinates: LngLatEle[];
  routingMode?: 'snap' | 'offtrail' | 'hybrid';
  elevationProfile?: { distanceMeters: number; elevationMeters: number }[];
  /** Set when the route was copied from a curated recommendation. */
  curatedRouteId?: string;
};

/**
 * Builds a GeoJSON *Geometry* (not a Feature) so it can be fed straight into
 * the PostGIS trigger's `st_geomfromgeojson` for a `geometry(LineStringZ, 4326)`
 * column. Every coordinate carries a third elevation value, defaulting to 0.
 *
 * Recorded tracks also carry the epoch millisecond of each fix as a fourth
 * element. It is only emitted when every point has one, because mixing 3D and
 * 4D positions is not valid for the spatial column.
 */
export function toLineStringZGeometry(coordinates: LngLatEle[], includeTimestamps = true) {
  const withTime =
    includeTimestamps && coordinates.every((coordinate) => timestampOf(coordinate) !== null);

  return {
    type: 'LineString' as const,
    coordinates: coordinates.map(([lng, lat, ele, time]) =>
      withTime
        ? [lng, lat, Number.isFinite(ele) ? ele : 0, time as number]
        : [lng, lat, Number.isFinite(ele) ? ele : 0],
    ),
  };
}

function hasTimestamps(coordinates: LngLatEle[]): boolean {
  return coordinates.length > 0 && coordinates.every((coordinate) => timestampOf(coordinate) !== null);
}

type GeoJsonGeometry = ReturnType<typeof toLineStringZGeometry>;

type GeoJsonWrite = GeoJsonGeometry | {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry: GeoJsonGeometry;
};

type GeometryWriteResult = { error: { message: string; code?: string } | null; data?: unknown };

function toFeature(geometry: GeoJsonGeometry, properties: Record<string, unknown>): GeoJsonWrite {
  return { type: 'Feature', properties, geometry };
}

/** A row written with the optional `waypoints` column, retried without it. */
type WriteOptions = { dropExtension: boolean };

type WriteExtension = {
  /** True when the payload carries an optional column that may not exist yet. */
  hasExtension: boolean;
  /** True when the error says the optional column is missing from the schema. */
  isMissingColumn: (error: { message: string; code?: string }) => boolean;
};

/**
 * Tries the richest representation first: a GeoJSON Feature carrying weather
 * properties, then a plain geometry, then the same geometry without timestamps.
 * The last two attempts keep the original behaviour when the column is a strict
 * PostGIS `geometry`.
 *
 * When `extension` is present, an error that names the optional column drops
 * that column and retries the same geometry, so an app update never fails on a
 * database that has not run the migration yet.
 */
async function writeGeometryWithFallback(
  write: (geometry: GeoJsonWrite, options: WriteOptions) => Promise<GeometryWriteResult>,
  coordinates: LngLatEle[],
  properties?: Record<string, unknown>,
  extension?: WriteExtension,
): Promise<void> {
  // The 4D ordinate is the primary timestamp store, but a strict
  // `LineStringZ` column drops it. The Feature properties carry a copy so a
  // JSONB-backed column still feeds the HUD its real pace after a reload.
  const trackTimes = trackTimesOf(coordinates);
  const mergedProperties = trackTimes
    ? { ...(properties ?? {}), track_times: trackTimes }
    : properties;

  const attempts: GeoJsonWrite[] = [];
  if (mergedProperties) {
    attempts.push(toFeature(toLineStringZGeometry(coordinates), mergedProperties));
  }
  attempts.push(toLineStringZGeometry(coordinates));
  if (hasTimestamps(coordinates)) attempts.push(toLineStringZGeometry(coordinates, false));

  let dropExtension = false;
  let lastError: { message: string } | null = null;
  for (const geometry of attempts) {
    let result = await write(geometry, { dropExtension });
    if (
      result.error &&
      extension &&
      extension.hasExtension &&
      !dropExtension &&
      extension.isMissingColumn(result.error)
    ) {
      dropExtension = true;
      result = await write(geometry, { dropExtension });
    }
    if (!result.error) return;
    lastError = result.error;
  }

  throw new Error(lastError?.message ?? 'Gagal menyimpan geometri aktivitas.');
}

export async function savePlannedRoute(route: PlannedRoute): Promise<void> {
  if (!route.userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
  const supabase = getClient();
  // Rich properties ride inside the GeoJSON Feature so the sport profile,
  // climb and Naismith-style estimate survive the round-trip even when the
  // `activities` table has no dedicated columns for them.
  const properties = {
    sport_type: route.activityType,
    routing_mode: route.routingMode ?? null,
    elevation_gain_meters: route.elevationGain,
    estimated_duration_seconds: route.durationSeconds,
    elevation_profile: route.elevationProfile ?? null,
    ...(route.curatedRouteId ? { curated_route_id: route.curatedRouteId } : {}),
  };

  await writeGeometryWithFallback(
    async (geometry) =>
      supabase.from('activities').insert({
        user_id: route.userId,
        title: route.title,
        activity_type: route.activityType,
        is_planned_route: true,
        distance_meters: route.distanceMeters,
        elevation_gain: route.elevationGain,
        duration_seconds: route.durationSeconds,
        geojson: geometry,
      }),
    route.coordinates,
    properties,
  );
}

export type RecordedActivity = {
  userId: string;
  title: string;
  activityType: ActivityType;
  distanceMeters: number;
  elevationGain: number;
  durationSeconds: number;
  coordinates: LngLatEle[];
  /** Where the elevation profile came from; stored as `elevation_source`. */
  elevationSource?: ElevationSource | null;
  /** Optional weather snapshot embedded into the GeoJSON properties. */
  weather?: ActivityWeather | null;
  /** Optional perceived exertion (1–10) embedded into the GeoJSON properties. */
  rpe?: number | null;
  /** Hike "Tandai Pos" pins, stored in the `waypoints` column. */
  waypoints?: HikeWaypoint[];
  /** Gear garage id, stored in the GeoJSON properties as `gear_id`. */
  gearId?: string | null;
};

/**
 * A database that has not run the `activities.waypoints` migration answers
 * with `42703` (select) or `PGRST204` (insert/update schema cache) and names
 * the column in the message.
 */
function isMissingWaypointsColumn(error: { message: string; code?: string }): boolean {
  if (error.code === '42703' || error.code === 'PGRST204') return true;
  return /waypoints/i.test(error.message);
}

export async function saveRecordedActivity(activity: RecordedActivity): Promise<void> {
  if (!activity.userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
  const supabase = getClient();
  const waypoints = serializeHikeWaypoints(activity.waypoints ?? []);
  const properties: Record<string, unknown> = {};
  if (activity.weather) properties.weather = activity.weather;
  if (typeof activity.rpe === 'number') properties.rpe = activity.rpe;
  if (activity.elevationSource) properties.elevation_source = activity.elevationSource;
  // The GeoJSON copy keeps the pins readable on a database without the column.
  if (waypoints.length > 0) properties.waypoints = waypoints;
  const gearId = typeof activity.gearId === 'string' ? activity.gearId.trim() : '';
  if (gearId) properties.gear_id = gearId;

  const row = {
    user_id: activity.userId,
    title: activity.title,
    activity_type: activity.activityType,
    is_planned_route: false,
    distance_meters: activity.distanceMeters,
    elevation_gain: activity.elevationGain,
    duration_seconds: activity.durationSeconds,
  };

  await writeGeometryWithFallback(
    async (geometry, options) =>
      supabase.from('activities').insert({
        ...row,
        geojson: geometry,
        ...(waypoints.length > 0 && !options.dropExtension ? { waypoints } : {}),
      }),
    activity.coordinates,
    Object.keys(properties).length > 0 ? properties : undefined,
    {
      hasExtension: waypoints.length > 0,
      isMissingColumn: isMissingWaypointsColumn,
    },
  );
}

const ACTIVITY_COLUMNS =
  'id,user_id,title,activity_type,is_planned_route,distance_meters,elevation_gain,duration_seconds,geojson,created_at';
const ACTIVITY_COLUMNS_WITH_WAYPOINTS = `${ACTIVITY_COLUMNS},waypoints`;

/**
 * Loads the signed-in account's saved activities, newest first.
 *
 * Without an account id the function returns an empty list instead of running
 * an unscoped query. Rows whose geometry cannot be decoded are dropped instead
 * of breaking the whole feed, because a single malformed row should not hide
 * the rest.
 */
export async function fetchActivities(userId: string): Promise<ActivityRecord[]> {
  if (!userId) return [];

  const supabase = getClient();
  const query = async (columns: string) => {
    const response = await supabase
      .from('activities')
      .select(columns)
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    return { data: response.data as unknown, error: response.error };
  };

  let result = await query(ACTIVITY_COLUMNS_WITH_WAYPOINTS);
  // A database without the column still lists every activity, just without pins.
  if (result.error && isMissingWaypointsColumn(result.error)) {
    result = await query(ACTIVITY_COLUMNS);
  }

  const { data, error } = result;
  if (error) throw new Error(error.message);
  if (!Array.isArray(data)) return [];

  return (data as ActivityRow[])
    .map(toActivityRecord)
    .filter((record): record is ActivityRecord => record !== null)
    .filter((record) => !record.userId || record.userId === userId);
}

export async function deleteActivity(id: string | number, userId: string): Promise<void> {
  if (!userId) return;
  const supabase = getClient();
  const { error } = await supabase
    .from('activities')
    .delete()
    .eq('id', id)
    .eq('user_id', userId);
  if (error) throw new Error(error.message);
}

/**
 * Rewrites an existing activity's geometry and the metrics derived from it.
 *
 * `properties` are the row's existing GeoJSON Feature properties (weather, RPE,
 * the waypoint copy); passing them keeps them alive on a JSONB-backed column,
 * because the geometry write replaces the whole Feature.
 */
export async function updateActivityTrack(
  id: string | number,
  track: {
    distanceMeters: number;
    elevationGain: number;
    durationSeconds: number;
    coordinates: LngLatEle[];
    /** Marks the new profile as DEM-derived; written into the GeoJSON properties. */
    elevationSource?: ElevationSource | null;
  },
  userId: string,
  properties?: Record<string, unknown> | null,
): Promise<void> {
  if (!userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
  const supabase = getClient();
  const nextProperties = track.elevationSource
    ? { ...(properties ?? {}), elevation_source: track.elevationSource }
    : properties;
  await writeGeometryWithFallback(
    async (geometry) =>
      supabase
        .from('activities')
        .update({
          distance_meters: track.distanceMeters,
          elevation_gain: track.elevationGain,
          duration_seconds: track.durationSeconds,
          geojson: geometry,
        })
        .eq('id', id)
        .eq('user_id', userId),
    track.coordinates,
    nextProperties ?? undefined,
  );
}

/**
 * Rewrites the hike waypoints of an activity. The dedicated column is the
 * primary store; on a database without it the pins are merged into the GeoJSON
 * Feature properties, which the reader also understands.
 */
export async function updateActivityWaypoints(
  id: string | number,
  waypoints: HikeWaypoint[],
  userId: string,
  options: { coordinates: LngLatEle[]; properties?: Record<string, unknown> | null },
): Promise<'column' | 'geojson'> {
  if (!userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
  const supabase = getClient();
  const clean = serializeHikeWaypoints(waypoints);

  const { error } = await supabase
    .from('activities')
    .update({ waypoints: clean })
    .eq('id', id)
    .eq('user_id', userId);
  if (!error) return 'column';
  if (!isMissingWaypointsColumn(error)) throw new Error(error.message);

  await updateActivityProperties(
    id,
    options.coordinates,
    { ...(options.properties ?? {}), waypoints: clean },
    userId,
  );
  return 'geojson';
}

/**
 * Merges properties into an activity's GeoJSON Feature. Used for optional
 * metadata such as RPE, where the geometry itself must stay untouched.
 */
export async function updateActivityProperties(
  id: string | number,
  coordinates: LngLatEle[],
  properties: Record<string, unknown>,
  userId: string,
): Promise<void> {
  if (!userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');
  const supabase = getClient();
  await writeGeometryWithFallback(
    async (geometry) =>
      supabase
        .from('activities')
        .update({ geojson: geometry })
        .eq('id', id)
        .eq('user_id', userId),
    coordinates,
    properties,
  );
}

export type CuratedRoutesResult = {
  routes: CuratedRoute[];
  /** Rows dropped because their `coordinates` could not be read. */
  invalidCount: number;
};

/**
 * Active curated recommendations, newest first. `select('*')` keeps the client
 * compatible with editorial columns added later; rows without a usable
 * polyline are dropped by the mapper instead of failing the whole feed, and the
 * count is reported so the UI can warn instead of rendering a black screen.
 */
export async function fetchCuratedRoutes(): Promise<CuratedRoutesResult> {
  const supabase = getSupabaseClientOrNull();
  if (!supabase) {
    throw new Error('Server ALLMOVA belum dikonfigurasi. Hubungi admin aplikasi.');
  }

  let data: unknown = null;
  let error: { message: string; code?: string } | null = null;
  try {
    const response = await supabase
      .from('curated_routes')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: false });
    data = response.data;
    error = response.error;
  } catch {
    throw new Error('Gagal memuat rekomendasi rute. Periksa koneksi internetmu lalu coba lagi.');
  }

  if (error) {
    if (error.code === '42P01') {
      throw new Error('Rute rekomendasi belum tersedia. Coba lagi nanti.');
    }
    throw new Error('Gagal memuat rekomendasi rute. Periksa koneksi internetmu lalu coba lagi.');
  }

  if (!Array.isArray(data)) return { routes: [], invalidCount: 0 };

  const rows = data as CuratedRouteRow[];
  const routes: CuratedRoute[] = [];
  let invalidCount = 0;
  for (const row of rows) {
    const route = toCuratedRoute(row);
    if (route) routes.push(route);
    else invalidCount += 1;
  }

  return { routes, invalidCount };
}
