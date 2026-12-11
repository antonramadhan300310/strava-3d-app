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
/** Smoothing window is ±this many segments, i.e. up to five segment speeds. */
const SPEED_WINDOW_SEGMENTS = 2;
/** Guard against a bogus timestamp producing an absurd HUD number. */
const MAX_SPEED_KMH = 150;
/** Timestamps above this are milliseconds; below are seconds. */
const MILLIS_TIMESTAMP_THRESHOLD = 1e11;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Reads the epoch timestamp from a coordinate, in milliseconds, or null. */
function timestampMsOf(coordinate: LngLatEle): number | null {
  const raw = finiteOrNull(coordinate[3]);
  if (raw === null || raw <= 0) return null;
  return raw > MILLIS_TIMESTAMP_THRESHOLD ? raw : raw * 1000;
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

  const timestamps = usable.map(timestampMsOf);
  const hasTimestamps = timestamps.every((value): value is number => value !== null);
  const times = hasTimestamps ? (timestamps as number[]) : [];
  const timestampSpanSeconds =
    times.length >= 2 ? (times[times.length - 1] - times[0]) / 1000 : 0;

  const fallbackDuration = Math.max(0, finiteOrNull(options.fallbackDurationSeconds) ?? 0);
  const useTimestamps = hasTimestamps && timestampSpanSeconds > 0;
  const totalDurationSeconds = useTimestamps
    ? timestampSpanSeconds
    : fallbackDuration || totalDurationFromAverage(distance, options.fallbackAverageSpeedKmh);

  const elapsed: number[] = new Array(usable.length).fill(0);
  if (useTimestamps) {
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

  const segmentSpeeds = new Array<number>(Math.max(0, usable.length - 1)).fill(0);
  if (useTimestamps) {
    for (let index = 1; index < usable.length; index += 1) {
      const seconds = elapsed[index] - elapsed[index - 1];
      const meters = distances[index] - distances[index - 1];
      segmentSpeeds[index - 1] = seconds > 0 ? (meters / seconds) * 3.6 : 0;
    }
  } else {
    const average =
      totalDurationSeconds > 0
        ? (distance / totalDurationSeconds) * 3.6
        : Math.max(0, finiteOrNull(options.fallbackAverageSpeedKmh) ?? 0);
    segmentSpeeds.fill(average);
  }

  const points: FlyoverTrackPoint[] = usable.map((_, index) => {
    let speedKmh = 0;
    if (index === 0) {
      speedKmh = 0;
    } else if (segmentSpeeds.length > 0) {
      // Average the segments around this vertex so a single noisy fix does not
      // make the number jump; the window follows the real pace up and down.
      const centre = index - 1;
      const from = Math.max(0, centre - SPEED_WINDOW_SEGMENTS);
      const to = Math.min(segmentSpeeds.length - 1, centre + SPEED_WINDOW_SEGMENTS);
      let sum = 0;
      let count = 0;
      for (let cursor = from; cursor <= to; cursor += 1) {
        sum += segmentSpeeds[cursor];
        count += 1;
      }
      speedKmh = count > 0 ? sum / count : 0;
    }
    return {
      distanceMeters: distances[index],
      elevationGainMeters: gains[index],
      elapsedSeconds: elapsed[index],
      speedKmh: Math.min(Math.max(speedKmh, 0), MAX_SPEED_KMH),
    };
  });

  return {
    points,
    totalDistanceMeters: distance,
    totalElevationGainMeters: gain,
    totalDurationSeconds,
    hasTimestamps: useTimestamps,
  };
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
