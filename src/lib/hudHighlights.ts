/**
 * Auto-Magic moment finder for the HUD video (Fase 3).
 *
 * One pure pass over the cumulative `FlyoverTrackStats` table scores every
 * candidate clip with a Multi-Signal Excitement Score:
 *
 * - `sprint`: high speed + positive acceleration (a peak sprint).
 * - `climb` : the steepest consistent positive grade inside the window.
 * - `waypoint`: the clip crosses a "Tandai Pos" point.
 * - `peak`  : the clip holds the highest altitude of the activity.
 *
 * A window that spends time standing still (`speedKmh < 3`) is penalised hard,
 * so a red light never becomes the "best moment". Every returned window is run
 * through `clampHudTrimWindow`, so it can never exceed 30 s, and an optional
 * `windowBounds` restricts the search to the footage range of Mode 1
 * ("Tempel ke Video").
 *
 * DOM-free and canvas-free: the sheet and `scripts/hud-highlights.test.mjs`
 * import this exact file.
 */

import type { ElevationProfile } from './hudMetrics';
import type { FlyoverTrackPoint, FlyoverTrackStats } from './flyoverStats';
import type { HikeWaypoint } from './hikeWaypoints';
import {
  HUD_MAX_TRIM_SECONDS,
  HUD_MIN_TRIM_SECONDS,
  clampHudTrimWindow,
  formatHudClock,
} from './hudTimeline';

export type HudHighlightType = 'sprint' | 'climb' | 'waypoint' | 'peak';

export type HudHighlight = {
  id: string;
  type: HudHighlightType;
  /** Chip label, e.g. `Sprint 36,4 km/j`, `Tanjakan +9%`, `Lewat Pos 2`. */
  label: string;
  /** One line explaining why this moment was picked. */
  reason: string;
  startSec: number;
  endSec: number;
  score: number;
};

export type HudHighlightsResult = {
  /** Highest scoring moment; `null` when the activity has nothing to show. */
  best: HudHighlight | null;
  /** Non-overlapping quick picks, best first. */
  highlights: HudHighlight[];
};

export type HudHighlightWindowBounds = { minSec: number; maxSec: number };

export type HudHighlightOptions = {
  /** Preferred clip length; clamped to the 15–20 s band and the 30 s cap. */
  targetWindowSeconds?: number;
  /** Quick picks returned at most (default 3, hard cap 4). */
  maxHighlights?: number;
  /** Sport key used for the sprint thresholds (`cycling`, `run`, …). */
  activityType?: string;
  /** "Tandai Pos" points; a window crossing one is a strong highlight. */
  waypoints?: HikeWaypoint[];
  /** Altitude profile for the peak / climb signals. */
  elevation?: ElevationProfile | null;
  /** Mode 1: search only inside the activity range covered by the footage. */
  windowBounds?: HudHighlightWindowBounds | null;
};

export const HUD_HIGHLIGHT_TARGET_SECONDS = 18;
export const HUD_HIGHLIGHT_MIN_WINDOW_SECONDS = 15;
export const HUD_HIGHLIGHT_MAX_WINDOW_SECONDS = 20;
export const HUD_HIGHLIGHT_DEFAULT_COUNT = 3;
export const HUD_HIGHLIGHT_MAX_COUNT = 4;
/** Below this the window is not worth a chip. */
export const HUD_HIGHLIGHT_MIN_SCORE = 0.08;
/** Faster than this the athlete is moving, not stuck at a light. */
export const HUD_HIGHLIGHT_STOP_SPEED_KMH = 3;

const GRID_SAMPLES = 16;
const MAX_WINDOW_OVERLAP = 0.35;
const MAX_SAME_TYPE = 2;
/** Coarse scan budget, so a long ride stays fast while the slider is dragged. */
const MAX_SCAN_WINDOWS = 1200;
const MAX_REFINE_SEEDS = 8;
const SPRINT_ACCEL_REFERENCE = 2.5;
const CLIMB_REFERENCE_PERCENT = 8;
const MIN_CLIMB_GAIN_METERS = 2;
const MIN_PEAK_SPAN_METERS = 5;

type SprintProfile = { floor: number; reference: number };

const SPRINT_PROFILES: Record<string, SprintProfile> = {
  cycling: { floor: 14, reference: 45 },
  run: { floor: 7, reference: 18 },
  walking: { floor: 3, reference: 8 },
  hike: { floor: 2, reference: 7 },
};
const DEFAULT_SPRINT_PROFILE: SprintProfile = { floor: 5, reference: 30 };

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function clamp01(value: number): number {
  return clamp(Number.isFinite(value) ? value : 0, 0, 1);
}

/** Indonesian decimal comma, one digit. */
function formatDecimal(value: number): string {
  return value.toFixed(1).replace('.', ',');
}

/** `1850` → `1.850`. */
function formatMeters(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function sprintProfile(activityType: string | undefined): SprintProfile {
  const key = (activityType ?? '').trim().toLowerCase();
  return SPRINT_PROFILES[key] ?? DEFAULT_SPRINT_PROFILE;
}

type TrackSample = {
  distanceMeters: number;
  elevationGainMeters: number;
  speedKmh: number;
};

/** Linear interpolation of the cumulative table at one activity second. */
function sampleTrack(points: FlyoverTrackPoint[], seconds: number): TrackSample | null {
  const count = points.length;
  if (count === 0) return null;
  if (count === 1 || seconds <= points[0].elapsedSeconds) {
    const only = points[0];
    return {
      distanceMeters: only.distanceMeters,
      elevationGainMeters: only.elevationGainMeters,
      speedKmh: only.speedKmh,
    };
  }
  const last = points[count - 1];
  if (seconds >= last.elapsedSeconds) {
    return {
      distanceMeters: last.distanceMeters,
      elevationGainMeters: last.elevationGainMeters,
      speedKmh: last.speedKmh,
    };
  }

  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (points[mid].elapsedSeconds <= seconds) low = mid;
    else high = mid - 1;
  }

  const a = points[low];
  const b = points[Math.min(count - 1, low + 1)];
  const span = b.elapsedSeconds - a.elapsedSeconds;
  const t = span > 0 ? (seconds - a.elapsedSeconds) / span : 0;
  return {
    distanceMeters: a.distanceMeters + (b.distanceMeters - a.distanceMeters) * t,
    elevationGainMeters:
      a.elevationGainMeters + (b.elevationGainMeters - a.elevationGainMeters) * t,
    speedKmh: a.speedKmh + (b.speedKmh - a.speedKmh) * t,
  };
}

type WaypointMoment = { name: string; seconds: number };

/** Activity second of every waypoint, falling back to its nearest vertex. */
function resolveWaypointMoments(
  waypoints: HikeWaypoint[],
  points: FlyoverTrackPoint[],
): WaypointMoment[] {
  return waypoints
    .map((waypoint) => {
      const recorded = finiteOrNull(waypoint.elapsedSeconds);
      if (recorded !== null && recorded > 0) {
        return { name: waypoint.name, seconds: recorded };
      }
      if (points.length === 0) return null;
      let bestIndex = 0;
      let bestDelta = Infinity;
      for (let index = 0; index < points.length; index += 1) {
        const delta = Math.abs(points[index].distanceMeters - waypoint.distanceFromStart);
        if (delta < bestDelta) {
          bestDelta = delta;
          bestIndex = index;
        }
      }
      return { name: waypoint.name, seconds: points[bestIndex].elapsedSeconds };
    })
    .filter((moment): moment is WaypointMoment => moment !== null);
}

type PeakRange = { maxElevation: number | null; hasGlobalPeak: boolean };

/** Highest altitude between two cumulative distances of the route. */
function peakInRange(
  profile: ElevationProfile | null,
  fromMeters: number,
  toMeters: number,
): PeakRange {
  if (!profile || profile.distances.length === 0) {
    return { maxElevation: null, hasGlobalPeak: false };
  }

  const { distances, elevations } = profile;
  const low = Math.min(fromMeters, toMeters);
  const high = Math.max(fromMeters, toMeters);

  let start = 0;
  let end = distances.length - 1;
  while (start < end) {
    const mid = Math.ceil((start + end) / 2);
    if (distances[mid] <= low) start = mid;
    else end = mid - 1;
  }
  let maxElevation: number | null = null;
  let hasGlobalPeak = false;
  for (let index = start; index < distances.length; index += 1) {
    if (distances[index] > high) break;
    const elevation = elevations[index];
    if (maxElevation === null || elevation > maxElevation) maxElevation = elevation;
    if (elevation >= profile.max) hasGlobalPeak = true;
  }
  return { maxElevation, hasGlobalPeak };
}

type WindowSignals = {
  startSec: number;
  endSec: number;
  durationSeconds: number;
  maxSpeedKmh: number;
  avgSpeedKmh: number;
  maxAccelerationKmhPerSec: number;
  climbGainMeters: number;
  climbGradePercent: number;
  distanceMeters: number;
  stoppedShare: number;
  waypointHits: WaypointMoment[];
  peakElevation: number | null;
  hasGlobalPeak: boolean;
};

function evaluateWindow(
  points: FlyoverTrackPoint[],
  startSec: number,
  endSec: number,
  waypoints: WaypointMoment[],
  elevation: ElevationProfile | null,
): WindowSignals | null {
  const duration = Math.max(0, endSec - startSec);
  if (duration <= 0) return null;

  const samples: TrackSample[] = [];
  for (let step = 0; step <= GRID_SAMPLES; step += 1) {
    const sample = sampleTrack(points, startSec + (duration * step) / GRID_SAMPLES);
    if (sample) samples.push(sample);
  }
  if (samples.length === 0) return null;

  const first = samples[0];
  const last = samples[samples.length - 1];
  let maxSpeedKmh = 0;
  let speedSum = 0;
  let stopped = 0;
  let maxAccelerationKmhPerSec = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const speed = samples[index].speedKmh;
    if (speed > maxSpeedKmh) maxSpeedKmh = speed;
    speedSum += speed;
    if (speed < HUD_HIGHLIGHT_STOP_SPEED_KMH) stopped += 1;
    if (index > 0) {
      const deltaSeconds = duration / GRID_SAMPLES;
      if (deltaSeconds > 0) {
        const acceleration = (speed - samples[index - 1].speedKmh) / deltaSeconds;
        if (acceleration > maxAccelerationKmhPerSec) maxAccelerationKmhPerSec = acceleration;
      }
    }
  }

  const distanceMeters = Math.max(0, last.distanceMeters - first.distanceMeters);
  const climbGainMeters = Math.max(0, last.elevationGainMeters - first.elevationGainMeters);
  const peak = peakInRange(elevation, first.distanceMeters, last.distanceMeters);

  return {
    startSec,
    endSec,
    durationSeconds: duration,
    maxSpeedKmh,
    avgSpeedKmh: speedSum / samples.length,
    maxAccelerationKmhPerSec,
    climbGainMeters,
    climbGradePercent: distanceMeters > 10 ? (climbGainMeters / distanceMeters) * 100 : 0,
    distanceMeters,
    stoppedShare: stopped / samples.length,
    waypointHits: waypoints.filter(
      (waypoint) => waypoint.seconds >= startSec && waypoint.seconds <= endSec,
    ),
    peakElevation: peak.maxElevation,
    hasGlobalPeak: peak.hasGlobalPeak,
  };
}

type ScoredWindow = {
  type: HudHighlightType;
  score: number;
  label: string;
  reason: string;
};

function peakComponent(signals: WindowSignals, elevation: ElevationProfile | null): number {
  if (!elevation || signals.peakElevation === null) return 0;
  const span = elevation.max - elevation.min;
  // A flat route has no "peak" moment; without this every window would score.
  if (span < MIN_PEAK_SPAN_METERS) return 0;
  const ratio = clamp01((signals.peakElevation - elevation.min) / span);
  return (signals.hasGlobalPeak ? 0.55 : 0.2) + 0.45 * ratio;
}

/**
 * Multi-signal score. The dominant signal is the headline, the others add a
 * small bonus so a window that sprints *and* climbs wins, and the stillness
 * penalty removes traffic lights and pauses from the running order.
 */
function scoreWindow(
  signals: WindowSignals,
  profile: SprintProfile,
  elevation: ElevationProfile | null,
): ScoredWindow | null {
  if (signals.avgSpeedKmh < HUD_HIGHLIGHT_STOP_SPEED_KMH) return null;

  const sprintSpan = Math.max(1e-6, profile.reference - profile.floor);
  // Average speed is weighted too, so the clip lands on the sprint itself
  // instead of the long approach that merely contains its acceleration ramp.
  const sprint =
    clamp01((signals.maxSpeedKmh - profile.floor) / sprintSpan) * 0.5 +
    clamp01((signals.avgSpeedKmh - profile.floor) / sprintSpan) * 0.3 +
    clamp01(signals.maxAccelerationKmhPerSec / SPRINT_ACCEL_REFERENCE) * 0.2;
  const climb =
    signals.climbGainMeters >= MIN_CLIMB_GAIN_METERS
      ? clamp01(signals.climbGradePercent / CLIMB_REFERENCE_PERCENT)
      : 0;
  const waypoint =
    signals.waypointHits.length > 0
      ? 0.92 + 0.04 * Math.min(signals.waypointHits.length - 1, 2)
      : 0;
  const peak = peakComponent(signals, elevation);

  const components: Array<{ type: HudHighlightType; value: number }> = [
    { type: 'sprint', value: sprint },
    { type: 'climb', value: climb },
    { type: 'waypoint', value: waypoint },
    { type: 'peak', value: peak },
  ];

  let dominant = components[0];
  for (const component of components) {
    if (component.value > dominant.value) dominant = component;
  }
  const others = components.reduce(
    (sum, component) => sum + (component === dominant ? 0 : component.value),
    0,
  );

  const stillness = Math.max(0, 1 - 1.6 * clamp01(signals.stoppedShare));
  const score = (dominant.value + 0.2 * others) * stillness;
  if (!(score > HUD_HIGHLIGHT_MIN_SCORE)) return null;

  return { type: dominant.type, score, ...describeWindow(dominant.type, signals) };
}

function describeWindow(
  type: HudHighlightType,
  signals: WindowSignals,
): { label: string; reason: string } {
  switch (type) {
    case 'climb':
      return {
        label: `Tanjakan +${Math.round(signals.climbGradePercent)}%`,
        reason: `Gradien +${Math.round(signals.climbGradePercent)}% konsisten selama ${Math.round(
          signals.durationSeconds,
        )} dtk`,
      };
    case 'waypoint': {
      const hit = signals.waypointHits[0];
      return {
        label: `Lewat ${hit.name}`,
        reason: `${hit.name} dilewati sekitar ${formatHudClock(hit.seconds)}`,
      };
    }
    case 'peak':
      return {
        label: `Puncak ${formatMeters(signals.peakElevation ?? 0)} mdpl`,
        reason: `Titik tertinggi ${formatMeters(
          signals.peakElevation ?? 0,
        )} mdpl di menit ${formatHudClock(signals.startSec)}`,
      };
    case 'sprint':
    default:
      return {
        label: `Sprint ${formatDecimal(signals.maxSpeedKmh)} km/j`,
        reason: `Kecepatan puncak ${formatDecimal(
          signals.maxSpeedKmh,
        )} km/j dengan akselerasi kuat`,
      };
  }
}

function resolveBounds(
  bounds: HudHighlightWindowBounds | null | undefined,
  totalSec: number,
): HudHighlightWindowBounds | null {
  const rawMin = finiteOrNull(bounds?.minSec);
  const rawMax = finiteOrNull(bounds?.maxSec);
  if (rawMin === null && rawMax === null) return { minSec: 0, maxSec: totalSec };
  const min = clamp(rawMin ?? 0, 0, totalSec);
  const max = clamp(rawMax ?? totalSec, 0, totalSec);
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  const minimum = Math.min(HUD_MIN_TRIM_SECONDS, totalSec);
  if (high - low < minimum) return null;
  return { minSec: low, maxSec: high };
}

function overlapRatio(a: HudHighlight, b: HudHighlight): number {
  const overlap = Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
  if (overlap <= 0) return 0;
  const shortest = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return shortest > 0 ? overlap / shortest : 0;
}

/**
 * Scans the whole activity and returns the best moment plus a short list of
 * non-overlapping quick picks.
 */
export function detectHudHighlights(
  stats: FlyoverTrackStats | null | undefined,
  options: HudHighlightOptions = {},
): HudHighlightsResult {
  const points = stats?.points ?? [];
  const lastPointSeconds = points.length > 0 ? points[points.length - 1].elapsedSeconds : 0;
  const totalSec = Math.max(0, stats?.totalDurationSeconds ?? 0, lastPointSeconds);
  if (points.length < 2 || totalSec < HUD_MIN_TRIM_SECONDS) {
    return { best: null, highlights: [] };
  }

  const bounds = resolveBounds(options.windowBounds, totalSec);
  if (!bounds) return { best: null, highlights: [] };

  const target = clamp(
    finiteOrNull(options.targetWindowSeconds) ?? HUD_HIGHLIGHT_TARGET_SECONDS,
    HUD_HIGHLIGHT_MIN_WINDOW_SECONDS,
    HUD_HIGHLIGHT_MAX_WINDOW_SECONDS,
  );
  const windowSeconds = Math.min(target, HUD_MAX_TRIM_SECONDS, bounds.maxSec - bounds.minSec);
  if (windowSeconds < Math.min(HUD_MIN_TRIM_SECONDS, totalSec)) {
    return { best: null, highlights: [] };
  }

  const maxHighlights = Math.round(
    clamp(
      finiteOrNull(options.maxHighlights) ?? HUD_HIGHLIGHT_DEFAULT_COUNT,
      1,
      HUD_HIGHLIGHT_MAX_COUNT,
    ),
  );
  const profile = sprintProfile(options.activityType);
  const waypoints = resolveWaypointMoments(options.waypoints ?? [], points);
  const elevation = options.elevation ?? null;

  const step = Math.max(1, Math.min(5, windowSeconds / 6));
  const span = Math.max(0, bounds.maxSec - bounds.minSec - windowSeconds);
  // A multi-hour ride would otherwise evaluate thousands of windows on every
  // GPS-slider tick: the coarse pass is capped, then the strongest windows are
  // re-scanned at 1 s resolution so the clip still lands on the exact moment.
  const coarseStep = Math.max(step, span / MAX_SCAN_WINDOWS);
  const candidates: HudHighlight[] = [];
  const seenStarts = new Set<number>();

  const evaluateCandidate = (rawStart: number): HudHighlight | null => {
    const windowStart = clamp(rawStart, bounds.minSec, bounds.minSec + span);
    const key = Math.round(windowStart * 10) / 10;
    if (seenStarts.has(key)) return null;
    seenStarts.add(key);

    const signals = evaluateWindow(
      points,
      windowStart,
      windowStart + windowSeconds,
      waypoints,
      elevation,
    );
    if (!signals) return null;

    const scored = scoreWindow(signals, profile, elevation);
    if (!scored) return null;

    const trim = clampHudTrimWindow(
      Math.round(windowStart),
      Math.round(windowStart) + Math.round(windowSeconds),
      totalSec,
    );
    const startSec = clamp(
      trim.startSec,
      bounds.minSec,
      Math.max(bounds.minSec, bounds.maxSec - trim.durationSeconds),
    );
    const endSec = startSec + trim.durationSeconds;
    if (endSec - startSec < Math.min(HUD_MIN_TRIM_SECONDS, totalSec)) return null;

    return {
      id: `${scored.type}-${Math.round(startSec)}`,
      type: scored.type,
      label: scored.label,
      reason: scored.reason,
      startSec,
      endSec,
      score: Math.round(scored.score * 1000) / 1000,
    };
  };

  for (let start = bounds.minSec; start <= bounds.minSec + span + 1e-6; start += coarseStep) {
    const highlight = evaluateCandidate(start);
    if (highlight) candidates.push(highlight);
  }

  const seeds = [...candidates]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_REFINE_SEEDS);
  for (const seed of seeds) {
    for (let delta = -coarseStep; delta <= coarseStep; delta += 1) {
      const highlight = evaluateCandidate(seed.startSec + delta);
      if (highlight) candidates.push(highlight);
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const highlights: HudHighlight[] = [];
  const typeCounts = new Map<HudHighlightType, number>();
  for (const candidate of candidates) {
    if (highlights.length >= maxHighlights) break;
    const used = typeCounts.get(candidate.type) ?? 0;
    if (used >= MAX_SAME_TYPE) continue;
    if (highlights.some((chosen) => overlapRatio(chosen, candidate) > MAX_WINDOW_OVERLAP)) {
      continue;
    }
    highlights.push(candidate);
    typeCounts.set(candidate.type, used + 1);
  }

  return { best: highlights[0] ?? null, highlights };
}
