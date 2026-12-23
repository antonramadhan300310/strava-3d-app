/**
 * Pure maths for the borderless HUD sticker.
 *
 * The Cockpit POV layout needs a live grade (`+4%`), a live altitude and a
 * 0→1 ratio for the elevation gauge, all derived from the same route the
 * mini-map draws. Everything here is DOM- and canvas-free so the preview, the
 * MP4 exporter and `scripts/hud-video.test.mjs` share one implementation.
 */

import type { MilestoneRoute } from './routeMilestones';

export type ElevationProfile = {
  /** Cumulative distance (m) of every vertex that carries an altitude. */
  distances: number[];
  elevations: number[];
  min: number;
  max: number;
  totalMeters: number;
};

/** A DEM can wobble; a grade beyond this is a bad sample, not a climb. */
const MAX_ABS_SLOPE_PERCENT = 60;
/** Grade is averaged over this distance on each side of the current point. */
export const DEFAULT_SLOPE_WINDOW_METERS = 150;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Altitude samples of a route, keyed by cumulative distance, or null when flat. */
export function buildElevationProfile(route: MilestoneRoute | null): ElevationProfile | null {
  if (!route || route.coordinates.length === 0) return null;

  const distances: number[] = [];
  const elevations: number[] = [];
  let min = Infinity;
  let max = -Infinity;

  route.coordinates.forEach((point, index) => {
    const elevation = finiteOrNull(point[2]);
    if (elevation === null) return;
    distances.push(route.cumulative[index] ?? 0);
    elevations.push(elevation);
    if (elevation < min) min = elevation;
    if (elevation > max) max = elevation;
  });

  if (elevations.length < 2) return null;

  return {
    distances,
    elevations,
    min,
    max,
    totalMeters: route.totalMeters > 0 ? route.totalMeters : distances[distances.length - 1],
  };
}

/** Largest sample index whose distance is `<= target` (distances are sorted). */
function lowerSampleIndex(distances: number[], target: number): number {
  let low = 0;
  let high = distances.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (distances[mid] <= target) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Linearly interpolated altitude at a distance along the route, or null. */
export function elevationAtDistance(
  profile: ElevationProfile | null,
  meters: number,
): number | null {
  if (!profile || profile.distances.length === 0) return null;
  const { distances, elevations } = profile;
  if (distances.length === 1) return elevations[0];

  const target = clamp(finiteOrNull(meters) ?? 0, distances[0], distances[distances.length - 1]);
  const low = lowerSampleIndex(distances, target);
  const high = Math.min(distances.length - 1, low + 1);
  const span = distances[high] - distances[low];
  const t = span > 0 ? (target - distances[low]) / span : 0;
  return elevations[low] + (elevations[high] - elevations[low]) * t;
}

/** 0 → 1 position of the current altitude inside the activity's min–max range. */
export function elevationRatio(profile: ElevationProfile | null, meters: number): number {
  if (!profile) return 0;
  const current = elevationAtDistance(profile, meters);
  if (current === null) return 0;
  const span = profile.max - profile.min;
  if (span < 1) return 0;
  return clamp((current - profile.min) / span, 0, 1);
}

/**
 * Smoothed signed grade (%) around `meters`: a least-squares fit over the
 * altitude samples inside ±`windowMeters`, so a single DEM step cannot swing
 * the number. Returns 0 when the route is too flat or too short to tell.
 */
export function slopePercentAt(
  profile: ElevationProfile | null,
  meters: number,
  windowMeters: number = DEFAULT_SLOPE_WINDOW_METERS,
): number {
  if (!profile || profile.distances.length < 2) return 0;

  const { distances, elevations } = profile;
  const window = Math.max(10, finiteOrNull(windowMeters) ?? DEFAULT_SLOPE_WINDOW_METERS);
  const centre = clamp(finiteOrNull(meters) ?? 0, distances[0], distances[distances.length - 1]);
  const from = clamp(centre - window, distances[0], distances[distances.length - 1]);
  const to = clamp(centre + window, distances[0], distances[distances.length - 1]);
  if (to - from < 1) return 0;

  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let index = 0; index < distances.length; index += 1) {
    const distance = distances[index];
    if (distance < from || distance > to) continue;
    const elevation = elevations[index];
    count += 1;
    sumX += distance;
    sumY += elevation;
    sumXY += distance * elevation;
    sumXX += distance * distance;
  }

  // Too few vertices inside the window: fall back to the interpolated endpoints.
  if (count < 2) {
    const startElevation = elevationAtDistance(profile, from);
    const endElevation = elevationAtDistance(profile, to);
    if (startElevation === null || endElevation === null) return 0;
    return clamp(
      ((endElevation - startElevation) / (to - from)) * 100,
      -MAX_ABS_SLOPE_PERCENT,
      MAX_ABS_SLOPE_PERCENT,
    );
  }

  const denominator = count * sumXX - sumX * sumX;
  if (Math.abs(denominator) < 1e-9) return 0;
  const slopePerMeter = (count * sumXY - sumX * sumY) / denominator;
  return clamp(slopePerMeter * 100, -MAX_ABS_SLOPE_PERCENT, MAX_ABS_SLOPE_PERCENT);
}

/** `+4%`, `-3%`, `0%` — the grade label. */
export function formatSlopePercent(value: number): string {
  if (!Number.isFinite(value)) return '0%';
  const rounded = Math.round(value);
  if (rounded > 0) return `+${rounded}%`;
  if (rounded < 0) return `${rounded}%`;
  return '0%';
}
