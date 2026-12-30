import { length as turfLength, distance as turfDistance } from '@turf/turf';
import { decodePolyline, timestampOf, type LngLat, type LngLatEle } from './polyline';
import type { RouteTurn } from './guideRoute';
import { readValhallaTurns, type ValhallaLeg } from './valhallaTurns';

const VALHALLA_BASE = 'https://valhalla1.openstreetmap.de';

export type ActivityType = 'cycling' | 'run' | 'walking' | 'hike';

/** Legacy rows stored `'ride'`; both spellings map to the Cycling profile. */
export type StoredActivityType = ActivityType | 'ride';

export type ProfileDefinition = {
  key: ActivityType;
  label: string;
  costing: string;
  costingOptions?: Record<string, unknown>;
};

export const PROFILES: ProfileDefinition[] = [
  {
    key: 'cycling',
    label: 'Cycling',
    costing: 'bicycle',
    costingOptions: {
      bicycle: { bicycle_type: 'Road', use_roads: 0.4, avoid_bad_surfaces: 0.3 },
    },
  },
  {
    key: 'run',
    label: 'Run',
    costing: 'pedestrian',
    costingOptions: {
      pedestrian: { walkway_factor: 0.8, use_trails: 0.7 },
    },
  },
  {
    key: 'walking',
    label: 'Walking',
    costing: 'pedestrian',
    costingOptions: {
      pedestrian: { walkway_factor: 0.7 },
    },
  },
  {
    key: 'hike',
    label: 'Hike',
    costing: 'pedestrian',
    costingOptions: {
      pedestrian: {
        use_tracks: 1.0,
        use_trails: 1.0,
        max_hiking_difficulty: 4,
        walkway_factor: 0.6,
      },
    },
  },
];

export function normalizeActivityType(value: string | null | undefined): ActivityType {
  if (value === 'ride' || value === 'cycling') return 'cycling';
  if (value === 'run') return 'run';
  if (value === 'walking') return 'walking';
  if (value === 'hike') return 'hike';
  return 'cycling';
}

export function getProfile(key: StoredActivityType): ProfileDefinition {
  const normalized = normalizeActivityType(key);
  return PROFILES.find((profile) => profile.key === normalized) ?? PROFILES[0];
}

export type RouteResult = {
  coordinates: LngLatEle[];
  distanceMeters: number;
  elevationGainMeters: number;
  durationSeconds: number;
  /** Valhalla maneuvers in ride order; empty for routes without them. */
  turns: RouteTurn[];
};

/** Cap on points sent to the height endpoint to stay under its payload limit. */
const MAX_HEIGHT_SAMPLES = 140;

class ValhallaError extends Error {}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${VALHALLA_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ValhallaError('Tidak dapat menghubungi server rute. Periksa koneksi internet.');
  }

  if (!response.ok) {
    throw new ValhallaError(
      response.status === 400 || response.status === 404
        ? 'Rute tidak ditemukan. Coba geser titik ke jalan terdekat.'
        : `Server rute menolak permintaan (${response.status}). Coba lagi nanti.`,
    );
  }

  return (await response.json()) as T;
}

type ValhallaRouteResponse = {
  trip?: {
    summary?: { length?: number; time?: number };
    legs?: ValhallaLeg[];
  };
  error?: string;
  error_code?: number;
};

type ValhallaHeightResponse = {
  range_height?: unknown;
};

/** Where the elevation profile of a track came from. */
export type ElevationSource = 'dem' | 'gps' | 'unavailable';

/**
 * GeoJSON position whose altitude is unknown. Missing altitudes stay `null`
 * all the way through the pipeline: coercing them to `0` would read as a
 * sea-level cliff and silently turn a real climb into an impossible one.
 */
export type TrackCoordinate = [number, number, number | null, ...number[]];
export type TrackPoint = LngLat | LngLatEle | TrackCoordinate;

function finiteAltitude(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** How many points carry a real altitude. */
export function validAltitudeCount(coordinates: readonly TrackPoint[]): number {
  let count = 0;
  for (const coordinate of coordinates) {
    if (finiteAltitude(coordinate[2]) !== null) count += 1;
  }
  return count;
}

/** `gps` when at least two altitudes survive, otherwise `unavailable`. */
export function elevationSourceOf(coordinates: readonly TrackPoint[]): ElevationSource {
  return validAltitudeCount(coordinates) >= 2 ? 'gps' : 'unavailable';
}

/**
 * Fills missing altitudes for storage and display by carrying the nearest
 * known value (linear between two known fixes, constant outside them).
 *
 * A `LineStringZ` column needs a finite Z, and a carried value invents no
 * climb, while a `0` fill would read as sea level. When no altitude is known
 * at all the column stays `0` and `elevation_source: 'unavailable'` tells the
 * UI that the gain still has to be corrected.
 */
export function fillMissingAltitudes(coordinates: readonly TrackCoordinate[]): LngLatEle[] {
  const heights = coordinates.map((coordinate) => finiteAltitude(coordinate[2]));
  if (!heights.some((height) => height !== null)) {
    return coordinates.map((coordinate) => [
      coordinate[0],
      coordinate[1],
      0,
      ...(coordinate.slice(3) as number[]),
    ]);
  }

  let previous: number | null = null;
  for (let index = 0; index < heights.length; index += 1) {
    if (heights[index] === null) heights[index] = previous;
    else previous = heights[index];
  }
  let next: number | null = null;
  for (let index = heights.length - 1; index >= 0; index -= 1) {
    if (heights[index] === null) heights[index] = next;
    else next = heights[index];
  }

  return coordinates.map((coordinate, index) => [
    coordinate[0],
    coordinate[1],
    heights[index] as number,
    ...(coordinate.slice(3) as number[]),
  ]);
}

/**
 * Validates the `/height` answer: one finite `[distance, height]` pair per
 * sampled point. A truncated answer (Valhalla caps long requests) leaves the
 * missing samples unknown instead of holding the last height across the rest
 * of the track, which would fabricate a perfectly flat finish.
 */
function readDemHeights(raw: unknown, expected: number): Map<number, number> {
  const heights = new Map<number, number>();
  if (!Array.isArray(raw)) return heights;
  const limit = Math.min(raw.length, expected);
  for (let sample = 0; sample < limit; sample += 1) {
    const pair = raw[sample];
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const height = finiteAltitude(pair[1]);
    if (height === null) continue;
    heights.set(sample, height);
  }
  return heights;
}

/**
 * Fetches elevations for the route and writes them onto each coordinate.
 *
 * Valhalla's height endpoint returns `[distanceAlongShape, height]` pairs for
 * the sampled points only, so intermediate coordinates are filled by linear
 * interpolation between the nearest surrounding samples.
 *
 * `fallbackAltitudes` (one per point) is used for points the DEM cannot
 * answer, so a recorded track keeps its GPS altitudes while offline. Unknown
 * altitudes stay `null` rather than flattening to sea level.
 */
async function attachElevations(
  points: LngLat[],
  fallbackAltitudes?: (number | null | undefined)[],
): Promise<ElevationResult> {
  if (points.length === 0) {
    return { coordinates: [], elevationSource: 'unavailable' };
  }

  const fallbackAt = (index: number): number | null => finiteAltitude(fallbackAltitudes?.[index]);

  const fallbackResult = (): ElevationResult => {
    const coordinates = points.map(
      (point, index) => [point[0], point[1], fallbackAt(index)] as TrackCoordinate,
    );
    return { coordinates, elevationSource: elevationSourceOf(coordinates) };
  };

  const step = Math.max(1, Math.ceil(points.length / MAX_HEIGHT_SAMPLES));
  const sampleIndices: number[] = [];
  for (let i = 0; i < points.length; i += step) sampleIndices.push(i);
  if (sampleIndices[sampleIndices.length - 1] !== points.length - 1) {
    sampleIndices.push(points.length - 1);
  }

  try {
    const payload = {
      range: true,
      shape: sampleIndices.map((i) => ({ lat: points[i][1], lon: points[i][0] })),
    };
    const data = await postJson<ValhallaHeightResponse>('/height', payload);
    const demHeights = readDemHeights(data.range_height, sampleIndices.length);
    if (demHeights.size === 0) return fallbackResult();

    const available = sampleIndices
      .map((pointIndex, sample) => ({ pointIndex, height: demHeights.get(sample) }))
      .filter((entry): entry is { pointIndex: number; height: number } => entry.height !== undefined);

    // Interpolation needs a known sample on both sides. A point past the last
    // known sample stays unknown instead of inheriting that height.
    const elevationAt = (pointIndex: number): number | null => {
      const upperIndex = available.findIndex((entry) => entry.pointIndex >= pointIndex);
      if (upperIndex === -1) return null;
      const upper = available[upperIndex];
      if (upper.pointIndex === pointIndex) return upper.height;
      if (upperIndex === 0) return null;
      const lower = available[upperIndex - 1];
      const span = upper.pointIndex - lower.pointIndex || 1;
      const ratio = (pointIndex - lower.pointIndex) / span;
      return lower.height + (upper.height - lower.height) * ratio;
    };

    const demValues = points.map((_, index) => elevationAt(index));
    const coordinates = points.map(
      (point, index) => [point[0], point[1], demValues[index] ?? fallbackAt(index)] as TrackCoordinate,
    );
    const covered = demValues.every((value) => value !== null);
    return {
      coordinates,
      elevationSource: covered ? 'dem' : elevationSourceOf(coordinates),
    };
  } catch {
    return fallbackResult();
  }
}

/**
 * Sum of positive elevation deltas, ignoring GPS/DEM noise below 0.5 m.
 *
 * Unknown (`null`) altitudes are skipped instead of read as sea level, so a
 * missing GPS altitude can neither invent a climb nor erase one; a single
 * known altitude yields 0.
 */
export function calculateElevationGain(coordinates: readonly TrackPoint[]): number {
  let gain = 0;
  let previous: number | null = null;
  for (const coordinate of coordinates) {
    const altitude = finiteAltitude(coordinate[2]);
    if (altitude === null) continue;
    if (previous !== null && altitude - previous > 0.5) gain += altitude - previous;
    previous = altitude;
  }
  return Math.round(gain);
}

export type ElevationResult = {
  coordinates: TrackCoordinate[];
  elevationSource: ElevationSource;
};

/** Cap on points sent to the map-matching endpoint; longer tracks are resampled. */
const MAX_TRACE_SAMPLES = 180;
/**
 * A successful match traces the same route, so its length stays close to the
 * recording. Valhalla answers an unmatchable trace with a stub shape (two
 * points, a few metres), which would silently replace a whole activity.
 */
// Wide enough for a noisy GPS track (zig-zag inflates the raw length) while
// still rejecting the near-zero stub, which is orders of magnitude off.
const MIN_SNAP_LENGTH_RATIO = 0.25;
const MAX_SNAP_LENGTH_RATIO = 4;

/**
 * Distance guard for map matching. A matched shape must stay close to the
 * recorded trace: a detour (a flyover re-routed onto the street below, a trail
 * forced onto a service road) keeps a ~1.0 length ratio, so only the deviation
 * catches it.
 */
export const MAX_SNAP_MEAN_DEVIATION_METERS = 20;
export const MAX_SNAP_MAX_DEVIATION_METERS = 50;

export type TrackDeviation = {
  /** Mean distance from each snapped point to the nearest original segment. */
  meanMeters: number;
  /** Worst distance from a snapped point to the original trace. */
  maxMeters: number;
};

const METERS_PER_DEG_LAT = 111320;

/**
 * Measures how far a snapped shape drifts from the original GPS trace.
 *
 * Each snapped point is projected onto the nearest segment of the trace with a
 * local equirectangular approximation, which is accurate to a few centimetres
 * over the few kilometres a deviation check cares about and much cheaper than
 * great-circle maths on every pair.
 */
export function measureTrackDeviation(
  original: readonly TrackPoint[],
  snapped: readonly TrackPoint[],
): TrackDeviation {
  if (original.length === 0 || snapped.length === 0) return { meanMeters: 0, maxMeters: 0 };

  const [refLng, refLat] = original[0];
  const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((refLat * Math.PI) / 180);
  const project = (point: TrackPoint): [number, number] => [
    (point[0] - refLng) * metersPerDegLng,
    (point[1] - refLat) * METERS_PER_DEG_LAT,
  ];
  const trace = original.map(project);

  let total = 0;
  let max = 0;
  for (const point of snapped) {
    const [px, py] = project(point);
    let nearest = Infinity;

    if (trace.length === 1) {
      nearest = Math.hypot(px - trace[0][0], py - trace[0][1]);
    }
    for (let i = 1; i < trace.length; i += 1) {
      const [ax, ay] = trace[i - 1];
      const [bx, by] = trace[i];
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSq = dx * dx + dy * dy;
      const t =
        lengthSq > 0
          ? Math.min(Math.max(((px - ax) * dx + (py - ay) * dy) / lengthSq, 0), 1)
          : 0;
      const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (distance < nearest) nearest = distance;
    }

    total += nearest;
    if (nearest > max) max = nearest;
  }

  return { meanMeters: total / snapped.length, maxMeters: max };
}

type ValhallaTraceResponse = {
  trip?: {
    summary?: { length?: number; time?: number };
    legs?: { shape?: string }[];
  };
  error?: string;
  error_code?: number;
};

export type SnapRouteResult = {
  coordinates: LngLatEle[];
  distanceMeters: number;
  elevationGainMeters: number;
  /** False when Valhalla was unreachable and the raw GPS track was kept. */
  snapped: boolean;
  /** True when ground elevations were unavailable and GPS altitudes were kept. */
  usedGpsAltitude: boolean;
  elevationSource: ElevationSource;
};

function lineFeature(coordinates: TrackPoint[]): GeoJSON.Feature<GeoJSON.LineString> {
  return {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: coordinates.map((coordinate) => [coordinate[0], coordinate[1]]),
    },
  };
}

function lengthMeters(coordinates: TrackPoint[]): number {
  return Math.round(turfLength(lineFeature(coordinates), { units: 'meters' }));
}

/** Normalises incoming coordinates to `[lng, lat, ele|null, time?]`. */
function toTraceCoordinates(coordinates: readonly TrackPoint[]): TrackCoordinate[] {
  return coordinates.map((coordinate) => {
    const ele = finiteAltitude(coordinate[2]);
    const time = timestampOf(coordinate);
    return time === null
      ? [coordinate[0], coordinate[1], ele]
      : [coordinate[0], coordinate[1], ele, time];
  });
}

/**
 * Nearest-altitude lookup for the snapped shape.
 *
 * Matched points have no GPS altitude of their own, so each one borrows the
 * altitude of the sampled fix at the same relative position along the track.
 * A missing neighbour stays `null`; it is never filled with sea level.
 */
function altitudeLookup(
  altitudes: readonly (number | null)[],
  pointCount: number,
): (index: number) => number | null {
  const last = altitudes.length - 1;
  return (index) => {
    if (last < 0) return null;
    if (last === 0) return altitudes[0];

    const position = (index / Math.max(pointCount - 1, 1)) * last;
    const lower = Math.min(Math.floor(position), last);
    const upper = Math.min(lower + 1, last);
    const ratio = position - lower;
    const from = altitudes[lower];
    const to = altitudes[upper];

    if (from === null) return to;
    if (to === null) return from;
    return from + (to - from) * ratio;
  };
}

function cumulativeDistances(coordinates: readonly TrackPoint[]): number[] {
  const cumulative: number[] = [0];
  for (let i = 1; i < coordinates.length; i += 1) {
    cumulative.push(
      cumulative[i - 1] +
        turfDistance(
          [coordinates[i - 1][0], coordinates[i - 1][1]],
          [coordinates[i][0], coordinates[i][1]],
          { units: 'meters' },
        ),
    );
  }
  return cumulative;
}

/**
 * Carries the per-fix timestamps from the raw GPS track onto a re-sampled
 * geometry (a Valhalla match or the same trace after the DEM pass).
 *
 * The mapping is keyed by distance along the track: every target vertex takes
 * the time interpolated between the two *local* source fixes that surround its
 * position. That keeps the original pace — a fast descent between fixes A and B
 * stays fast, a stop between C and D stays slow — instead of spreading the
 * total duration uniformly from the first to the last point, which would flatten
 * the whole track to one constant speed. The result is forced non-decreasing so
 * a backward clock step cannot produce a negative segment.
 */
export function attachTimestamps(
  snapped: TrackCoordinate[],
  source: readonly TrackPoint[],
): TrackCoordinate[] {
  const sourceTimes = source.map((coordinate) => timestampOf(coordinate));
  if (sourceTimes.length < 2 || sourceTimes.some((time) => time === null)) return snapped;

  const sourceCumulative = cumulativeDistances(source);
  const snappedCumulative = cumulativeDistances(snapped);
  const sourceTotal = sourceCumulative[sourceCumulative.length - 1];
  const snappedTotal = snappedCumulative[snappedCumulative.length - 1];
  if (!(sourceTotal > 0) || !(snappedTotal > 0)) return snapped;

  const times = sourceTimes as number[];
  const timeAtDistance = (distance: number): number => {
    let low = 1;
    let high = sourceCumulative.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (sourceCumulative[mid] < distance) low = mid + 1;
      else high = mid;
    }
    const span = sourceCumulative[low] - sourceCumulative[low - 1];
    const ratio = span > 0 ? (distance - sourceCumulative[low - 1]) / span : 0;
    const from = times[low - 1];
    const to = times[low];
    return from + (to - from) * Math.min(Math.max(ratio, 0), 1);
  };

  let previous = -Infinity;
  return snapped.map((point, index) => {
    const distance = (snappedCumulative[index] / snappedTotal) * sourceTotal;
    const time = Math.max(previous, timeAtDistance(distance));
    previous = time;
    return [point[0], point[1], point[2], time];
  });
}

/**
 * Snaps a recorded GPS track onto the road/path network with Valhalla's free
 * FOSSGIS map-matching endpoint (`trace_route` with `shape_match: map_snap`).
 *
 * The matched geometry comes back as a precision-6 polyline, so distance and
 * elevation are recomputed from it instead of trusting the noisy GPS fixes.
 * Any network or server failure returns the untouched track, because losing a
 * recording to a routing outage would be far worse than a jagged line.
 */
export async function snapRouteToRoad(
  coordinates: readonly TrackPoint[],
  activityType: ActivityType,
): Promise<SnapRouteResult> {
  const original = toTraceCoordinates(coordinates);

  const fallback: SnapRouteResult = {
    coordinates: fillMissingAltitudes(original),
    distanceMeters: lengthMeters(original),
    elevationGainMeters: calculateElevationGain(original),
    snapped: false,
    usedGpsAltitude: true,
    elevationSource: elevationSourceOf(original),
  };

  if (original.length < 2) return fallback;

  const step = Math.max(1, Math.ceil(original.length / MAX_TRACE_SAMPLES));
  const sampleIndices: number[] = [];
  for (let i = 0; i < original.length; i += step) sampleIndices.push(i);
  if (sampleIndices[sampleIndices.length - 1] !== original.length - 1) {
    sampleIndices.push(original.length - 1);
  }
  if (sampleIndices.length < 2) return fallback;

  const profile = getProfile(activityType);

  try {
    const body: Record<string, unknown> = {
      shape: sampleIndices.map((index) => ({ lat: original[index][1], lon: original[index][0] })),
      costing: profile.costing,
      shape_match: 'map_snap',
      directions_options: { units: 'kilometers' },
    };
    if (profile.costingOptions) body.costing_options = profile.costingOptions;

    const data = await postJson<ValhallaTraceResponse>('/trace_route', body);
    const legs = data.trip?.legs;
    if (!legs || legs.length === 0) return fallback;

    const points: LngLat[] = [];
    for (const leg of legs) {
      if (!leg.shape) continue;
      for (const point of decodePolyline(leg.shape)) {
        const last = points[points.length - 1];
        if (last && last[0] === point[0] && last[1] === point[1]) continue;
        points.push(point);
      }
    }
    if (points.length < 2) return fallback;

    const snappedLength = lengthMeters(points);
    const ratio = snappedLength / Math.max(fallback.distanceMeters, 1);
    if (ratio < MIN_SNAP_LENGTH_RATIO || ratio > MAX_SNAP_LENGTH_RATIO) return fallback;

    // A detour keeps the length but leaves the trace (a flyover re-routed onto
    // the road below), so reject any match that drifts too far from the GPS line.
    const deviation = measureTrackDeviation(original, points);
    if (
      deviation.meanMeters > MAX_SNAP_MEAN_DEVIATION_METERS ||
      deviation.maxMeters > MAX_SNAP_MAX_DEVIATION_METERS
    ) {
      return fallback;
    }

    const fallbackAltitude = altitudeLookup(
      sampleIndices.map((index) => original[index][2]),
      points.length,
    );
    const { coordinates: snapped, elevationSource } = await attachElevations(
      points,
      points.map((_, index) => fallbackAltitude(index)),
    );
    const withTimestamps = attachTimestamps(snapped, original);

    return {
      coordinates: fillMissingAltitudes(withTimestamps),
      distanceMeters: lengthMeters(withTimestamps),
      elevationGainMeters: calculateElevationGain(withTimestamps),
      snapped: true,
      usedGpsAltitude: elevationSource !== 'dem',
      elevationSource,
    };
  } catch {
    return fallback;
  }
}

export type EnrichTrackResult = {
  coordinates: LngLatEle[];
  distanceMeters: number;
  elevationGainMeters: number;
  /** True when ground elevations were unavailable and GPS altitudes were kept. */
  usedGpsAltitude: boolean;
  /** Where the saved profile came from; `gps`/`unavailable` can be corrected. */
  elevationSource: ElevationSource;
};

/**
 * Adds ground elevations and timestamps to a finished trace without moving it.
 *
 * The recorded geometry is kept exactly as recorded (a flyover stays on the
 * flyover, an off-road trail stays off-road); only the altitude column is
 * replaced by the DEM profile and the per-fix times are carried through. When
 * the height request fails the GPS altitudes are kept, and a point with neither
 * is carried from its neighbour instead of becoming sea level.
 */
export async function enrichRecordedTrack(
  coordinates: readonly TrackPoint[],
): Promise<EnrichTrackResult> {
  const original = toTraceCoordinates(coordinates);
  if (original.length < 2) {
    return {
      coordinates: fillMissingAltitudes(original),
      distanceMeters: lengthMeters(original),
      elevationGainMeters: calculateElevationGain(original),
      usedGpsAltitude: true,
      elevationSource: elevationSourceOf(original),
    };
  }

  const { coordinates: withElevation, elevationSource } = await attachElevations(
    original.map((point) => [point[0], point[1]] as LngLat),
    original.map((point) => point[2]),
  );
  const withTimestamps = attachTimestamps(withElevation, original);

  return {
    coordinates: fillMissingAltitudes(withTimestamps),
    distanceMeters: lengthMeters(withTimestamps),
    elevationGainMeters: calculateElevationGain(withTimestamps),
    usedGpsAltitude: elevationSource !== 'dem',
    elevationSource,
  };
}

export async function fetchRoute(
  waypoints: LngLat[],
  activityType: ActivityType,
): Promise<RouteResult> {
  const profile = getProfile(activityType);
  const body: Record<string, unknown> = {
    locations: waypoints.map(([lng, lat]) => ({ lat, lon: lng })),
    costing: profile.costing,
    directions_options: { units: 'kilometers' },
  };
  if (profile.costingOptions) body.costing_options = profile.costingOptions;

  const data = await postJson<ValhallaRouteResponse>('/route', body);
  const legs = data.trip?.legs;
  if (!legs || legs.length === 0) {
    throw new ValhallaError(data.error ?? 'Rute tidak dapat dihitung.');
  }

  const points: LngLat[] = [];
  for (const leg of legs) {
    if (!leg.shape) continue;
    for (const point of decodePolyline(leg.shape)) {
      const last = points[points.length - 1];
      // Consecutive legs repeat the shared waypoint.
      if (last && last[0] === point[0] && last[1] === point[1]) continue;
      points.push(point);
    }
  }

  if (points.length < 2) throw new ValhallaError('Rute terlalu pendek untuk ditampilkan.');

  const { coordinates: elevated } = await attachElevations(points);
  const summary = data.trip?.summary ?? {};

  return {
    coordinates: fillMissingAltitudes(elevated),
    distanceMeters: Math.round((summary.length ?? 0) * 1000),
    elevationGainMeters: calculateElevationGain(elevated),
    durationSeconds: Math.round(summary.time ?? 0),
    turns: readValhallaTurns(legs),
  };
}
