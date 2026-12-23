/**
 * Progressive statistics for the flyover video export.
 *
 * The exporter renders one frame per step of `progress` (0 → 1). These helpers
 * turn the activity track into a cumulative table so the HUD can show the
 * distance, elevation and duration covered *so far*, plus a smoothed
 * instantaneous speed, without recomputing the whole track on every frame.
 */

import type { LngLatEle } from './polyline';
import { haversineMeters } from './recordingDuration';

export type FlyoverTrackPoint = {
  /** Cumulative great-circle distance from the first point, in metres. */
  distanceMeters: number;
  /** Cumulative climb from the first point, in metres. */
  elevationGainMeters: number;
  /** Seconds since the first point (or proportional when times are absent). */
  elapsedSeconds: number;
  /** Smoothed instantaneous speed at this point, km/h. */
  speedKmh: number;
};

export type FlyoverTrackStats = {
  points: FlyoverTrackPoint[];
  totalDistanceMeters: number;
  totalElevationGainMeters: number;
  totalDurationSeconds: number;
  hasTimestamps: boolean;
};

export type FlyoverStatsSnapshot = {
  distanceMeters: number;
  elevationGainMeters: number;
  elapsedSeconds: number;
  speedKmh: number;
};

export type FlyoverTrackStatsOptions = {
  /** Duration used when the track has no per-point timestamps. */
  fallbackDurationSeconds?: number;
  /** Average speed used when neither timestamps nor a duration exist. */
  fallbackAverageSpeedKmh?: number;
};

/** Altitude steps smaller than this are DEM noise, not climbing. */
const ELEVATION_DEADBAND_METERS = 2.5;
/**
 * Half-width of the speed smoothing window, in seconds. ±2.5 s follows a real
 * acceleration/braking inside a 10–30 s clip while still hiding single-fix
 * noise, which is the resolution the HUD clip has.
 */
const SPEED_WINDOW_SECONDS = 2.5;
/**
 * At least this many segments are always averaged on each side. A sparse track
 * (one vertex every ~10 s) would otherwise read as one noisy segment; the time
 * window then only extends the range instead of making it shorter.
 */
const SPEED_WINDOW_MIN_SEGMENTS = 2;
/**
 * Hard cap on the window, so a track with many equal timestamps stays O(n)
 * instead of growing the window to the whole ride.
 */
const SPEED_WINDOW_MAX_SEGMENTS = 10;
/** Guard against a bogus timestamp producing an absurd HUD number. */
const MAX_SPEED_KMH = 150;
/** Timestamps above this are milliseconds; below are seconds. */
const MILLIS_TIMESTAMP_THRESHOLD = 1e11;
/**
 * A partially timestamped track is only trusted above this share of points;
 * below it the missing times would be a straight line between two fixes.
 */
const MIN_TIMESTAMP_COVERAGE = 0.5;

/** Half-width of the elevation window used to estimate the local grade. */
const GRADE_WINDOW_METERS = 150;
/** Grade-to-speed coupling for tracks without timestamps. */
const GRADE_SPEED_FACTOR = 2.2;
const MIN_GRADE_FACTOR = 0.7;
const MAX_GRADE_FACTOR = 1.3;
/** A grade this shallow is noise; the estimate stays at the average speed. */
const GRADE_DEADBAND_PERCENT = 1;
/** A DEM artefact must not invent a 40 % wall. */
const MAX_GRADE_PERCENT = 25;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Reads the epoch timestamp from a coordinate, in milliseconds, or null. */
function timestampMsOf(coordinate: LngLatEle): number | null {
  const raw = finiteOrNull(coordinate[3]);
  if (raw === null || raw <= 0) return null;
  return raw > MILLIS_TIMESTAMP_THRESHOLD ? raw : raw * 1000;
}

/**
 * Turns a possibly incomplete timestamp column into one time per point.
 *
 * A stored track can lose the fourth ordinate (a strict `LineStringZ` column)
 * or keep it on part of the points. Gaps are filled from the neighbouring
 * fixes, so a mostly-timed track still drives a real speed curve; a track with
 * too few timestamps returns null and the caller uses the slope estimate.
 */
function resolveTimeline(raw: (number | null)[]): number[] | null {
  if (raw.length < 2) return null;
  const known = raw.filter((value): value is number => value !== null);
  if (known.length < 2) return null;
  if (known.length / raw.length < MIN_TIMESTAMP_COVERAGE) return null;

  const firstKnown = raw.findIndex((value) => value !== null);
  let lastKnown = raw.length - 1;
  while (lastKnown > firstKnown && raw[lastKnown] === null) lastKnown -= 1;

  const times = raw.slice();
  for (let index = firstKnown; index <= lastKnown; index += 1) {
    if (times[index] !== null) continue;
    let next = index;
    while (next <= lastKnown && times[next] === null) next += 1;
    const target = Math.min(next, lastKnown);
    const from = times[index - 1] as number;
    const to = times[target] as number;
    const steps = target - index + 1;
    for (let cursor = index; cursor < target; cursor += 1) {
      times[cursor] = from + ((to - from) * (cursor - index + 1)) / steps;
    }
    index = target - 1;
  }

  // Points outside the timed span borrow the nearest known time, and the series
  // is forced non-decreasing so a backward clock step cannot invert the speed.
  times[0] = times[firstKnown] as number;
  for (let index = 1; index < times.length; index += 1) {
    const previous = times[index - 1] as number;
    const current = (times[index] as number | null) ?? previous;
    times[index] = Math.max(previous, current);
  }
  return times as number[];
}

/**
 * Builds the cumulative table for one track. Distances use the same
 * great-circle maths as the recorder, and the elevation sum ignores a 2.5 m
 * deadband so DEM steps do not invent climb.
 */
export function buildFlyoverTrackStats(
  coordinates: LngLatEle[],
  options: FlyoverTrackStatsOptions = {},
): FlyoverTrackStats {
  const usable = coordinates.filter(
    (point) => Number.isFinite(point[0]) && Number.isFinite(point[1]),
  );
  if (usable.length === 0) {
    return {
      points: [],
      totalDistanceMeters: 0,
      totalElevationGainMeters: 0,
      totalDurationSeconds: 0,
      hasTimestamps: false,
    };
  }

  const distances = new Array<number>(usable.length).fill(0);
  const gains = new Array<number>(usable.length).fill(0);

  let distance = 0;
  let gain = 0;
  let committedElevation = finiteOrNull(usable[0][2]);

  for (let index = 1; index < usable.length; index += 1) {
    distance += haversineMeters(
      { lng: usable[index - 1][0], lat: usable[index - 1][1] },
      { lng: usable[index][0], lat: usable[index][1] },
    );
    distances[index] = distance;

    const elevation = finiteOrNull(usable[index][2]);
    if (elevation === null) {
      gains[index] = gain;
      continue;
    }
    if (committedElevation === null) {
      committedElevation = elevation;
      gains[index] = gain;
      continue;
    }

    const delta = elevation - committedElevation;
    if (delta > ELEVATION_DEADBAND_METERS) {
      gain += delta;
      committedElevation = elevation;
    } else if (delta < -ELEVATION_DEADBAND_METERS) {
      // A real descent resets the baseline; small wobble is ignored.
      committedElevation = elevation;
    }
    gains[index] = gain;
  }

  const times = resolveTimeline(usable.map(timestampMsOf));
  const timestampSpanSeconds =
    times !== null ? (times[times.length - 1] - times[0]) / 1000 : 0;

  const fallbackDuration = Math.max(0, finiteOrNull(options.fallbackDurationSeconds) ?? 0);
  const useTimestamps = times !== null && timestampSpanSeconds > 0;
  const totalDurationSeconds = useTimestamps
    ? timestampSpanSeconds
    : fallbackDuration || totalDurationFromAverage(distance, options.fallbackAverageSpeedKmh);

  const elapsed: number[] = new Array(usable.length).fill(0);
  if (useTimestamps && times !== null) {
    for (let index = 1; index < usable.length; index += 1) {
      const previous = elapsed[index - 1];
      const next = (times[index] - times[0]) / 1000;
      elapsed[index] = Math.max(previous, next);
    }
  } else if (usable.length > 1) {
    for (let index = 1; index < usable.length; index += 1) {
      elapsed[index] = (totalDurationSeconds * index) / (usable.length - 1);
    }
  }

  const averageSpeedKmh =
    totalDurationSeconds > 0
      ? (distance / totalDurationSeconds) * 3.6
      : Math.max(0, finiteOrNull(options.fallbackAverageSpeedKmh) ?? 0);

  const speeds = useTimestamps
    ? timestampedSpeeds(distances, elapsed)
    : slopeEstimatedSpeeds(usable, distances, averageSpeedKmh);

  const points: FlyoverTrackPoint[] = usable.map((_, index) => ({
    distanceMeters: distances[index],
    elevationGainMeters: gains[index],
    elapsedSeconds: elapsed[index],
    speedKmh: clamp(speeds[index], 0, MAX_SPEED_KMH),
  }));

  return {
    points,
    totalDistanceMeters: distance,
    totalElevationGainMeters: gain,
    totalDurationSeconds,
    hasTimestamps: useTimestamps,
  };
}

/**
 * Speed per vertex from the real fix times: distance covered divided by time
 * spent inside a window centred on the vertex.
 *
 * The window is time-based (±`SPEED_WINDOW_SECONDS`) so a 10–30 s clip shows
 * the rider's acceleration and braking; the segment floor keeps a sparse track
 * from turning one noisy segment into a spike.
 */
function timestampedSpeeds(distances: number[], elapsed: number[]): number[] {
  const count = distances.length;
  const segmentCount = count - 1;
  const speeds = new Array<number>(count).fill(0);
  if (segmentCount <= 0) return speeds;

  for (let index = 0; index < count; index += 1) {
    const centre = clamp(index - 1, 0, segmentCount - 1);
    const target = elapsed[index];
    let from = Math.max(0, centre - SPEED_WINDOW_MIN_SEGMENTS);
    let to = Math.min(segmentCount - 1, centre + SPEED_WINDOW_MIN_SEGMENTS);
    while (
      from > 0 &&
      centre - from < SPEED_WINDOW_MAX_SEGMENTS &&
      target - elapsed[from] < SPEED_WINDOW_SECONDS
    ) {
      from -= 1;
    }
    while (
      to < segmentCount - 1 &&
      to - centre < SPEED_WINDOW_MAX_SEGMENTS &&
      elapsed[to + 1] - target < SPEED_WINDOW_SECONDS
    ) {
      to += 1;
    }

    const seconds = elapsed[to + 1] - elapsed[from];
    const meters = distances[to + 1] - distances[from];
    speeds[index] = seconds > 0 ? (meters / seconds) * 3.6 : 0;
  }

  return speeds;
}

/**
 * Speed estimate for a track without usable timestamps.
 *
 * A flat average freezes the speedometer for the whole video, so the local
 * grade shapes it instead: a little slower uphill, a little faster downhill,
 * with the distance-weighted mean still equal to the activity's average speed.
 * Everything is clamped to a plausible band.
 */
function slopeEstimatedSpeeds(
  usable: LngLatEle[],
  distances: number[],
  averageSpeedKmh: number,
): number[] {
  const count = usable.length;
  if (count === 0) return [];
  if (count === 1 || !(averageSpeedKmh > 0)) return new Array<number>(count).fill(averageSpeedKmh);

  const grades = usable.map((_, index) => localGradePercent(usable, distances, index));
  const smoothed = grades.map((grade, index) => {
    const before = grades[Math.max(0, index - 1)];
    const after = grades[Math.min(count - 1, index + 1)];
    return (before + grade + after) / 3;
  });

  const factors = smoothed.map((grade) => {
    if (Math.abs(grade) <= GRADE_DEADBAND_PERCENT) return 1;
    return clamp(1 - (grade / 100) * GRADE_SPEED_FACTOR, MIN_GRADE_FACTOR, MAX_GRADE_FACTOR);
  });

  let weighted = 0;
  let weight = 0;
  for (let index = 0; index < count; index += 1) {
    const span =
      (index + 1 < count ? distances[index + 1] - distances[index] : 0) +
      (index > 0 ? distances[index] - distances[index - 1] : 0);
    weighted += factors[index] * span;
    weight += span;
  }
  const meanFactor = weight > 0 ? weighted / weight : 1;

  return factors.map((factor) =>
    Math.max(0.5, averageSpeedKmh * (factor / (meanFactor || 1))),
  );
}

/**
 * Least-squares grade (%) around one vertex, sampled over ±`GRADE_WINDOW_METERS`
 * so a single DEM step does not read as a ramp.
 */
function localGradePercent(
  usable: LngLatEle[],
  distances: number[],
  index: number,
): number {
  const count = usable.length;
  if (count < 2) return 0;

  const centre = distances[index];
  let start = index;
  let end = index;
  while (start > 0 && centre - distances[start - 1] <= GRADE_WINDOW_METERS) start -= 1;
  while (end < count - 1 && distances[end + 1] - centre <= GRADE_WINDOW_METERS) end += 1;

  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  let samples = 0;
  for (let cursor = start; cursor <= end; cursor += 1) {
    const elevation = finiteOrNull(usable[cursor][2]);
    if (elevation === null) continue;
    const x = distances[cursor] - centre;
    sumX += x;
    sumY += elevation;
    sumXY += x * elevation;
    sumXX += x * x;
    samples += 1;
  }
  if (samples < 2) return 0;

  const denominator = samples * sumXX - sumX * sumX;
  if (Math.abs(denominator) < 1e-9) return 0;
  const slope = (samples * sumXY - sumX * sumY) / denominator;
  if (!Number.isFinite(slope)) return 0;
  return clamp(slope * 100, -MAX_GRADE_PERCENT, MAX_GRADE_PERCENT);
}

function totalDurationFromAverage(
  distanceMeters: number,
  averageSpeedKmh: number | undefined,
): number {
  const average = Math.max(0, finiteOrNull(averageSpeedKmh) ?? 0);
  if (average <= 0) return 0;
  return (distanceMeters / 1000 / average) * 3600;
}

/**
 * Linearly interpolates the cumulative table at `progress` (0 → 1). A single
 * point or an empty table returns zeros instead of NaN.
 */
export function flyoverStatsAtProgress(
  stats: FlyoverTrackStats,
  progress: number,
): FlyoverStatsSnapshot {
  const clamped = Number.isFinite(progress) ? Math.min(Math.max(progress, 0), 1) : 0;
  if (stats.points.length === 0) {
    return { distanceMeters: 0, elevationGainMeters: 0, elapsedSeconds: 0, speedKmh: 0 };
  }
  if (stats.points.length === 1) {
    const only = stats.points[0];
    return {
      distanceMeters: only.distanceMeters,
      elevationGainMeters: only.elevationGainMeters,
      elapsedSeconds: only.elapsedSeconds,
      speedKmh: only.speedKmh,
    };
  }

  const position = clamped * (stats.points.length - 1);
  const lower = Math.floor(position);
  const upper = Math.min(stats.points.length - 1, lower + 1);
  const t = position - lower;
  const a = stats.points[lower];
  const b = stats.points[upper];

  const lerp = (from: number, to: number) => from + (to - from) * t;
  return {
    distanceMeters: lerp(a.distanceMeters, b.distanceMeters),
    elevationGainMeters: lerp(a.elevationGainMeters, b.elevationGainMeters),
    elapsedSeconds: lerp(a.elapsedSeconds, b.elapsedSeconds),
    speedKmh: lerp(a.speedKmh, b.speedKmh),
  };
}
