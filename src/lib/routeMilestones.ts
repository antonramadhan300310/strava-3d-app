/**
 * Adaptive kilometre milestones shared by the live 3D flyover and the MP4
 * export.
 *
 * Both surfaces must place the "1 KM" / "2 KM" pins on exactly the same spot
 * and reveal them at exactly the same progress, so every rule (interval,
 * interpolation, finish clearance, pop-up timing) lives here. The module is
 * DOM-free and canvas-free: `FlyoverMap` renders the pill as HTML and
 * `flyoverExporter` paints the same frame values onto the video canvas.
 */

import type { LngLatEle } from './polyline';
import { haversineMeters } from './recordingDuration';

export type MilestoneRoute = {
  coordinates: LngLatEle[];
  /** Distance travelled at each vertex, in metres (same length as `coordinates`). */
  cumulative: number[];
  totalMeters: number;
};

export type RouteMilestone = {
  /** Whole kilometres from the start, e.g. 2 for the "2 KM" pin. */
  kilometers: number;
  /** Short uppercase label drawn inside the pill. */
  label: string;
  /** Distance from the start along the polyline, in metres. */
  distanceMeters: number;
  /** 0–1 position along the route, matching the flyover `progress`. */
  progress: number;
  lng: number;
  lat: number;
};

/** Pins closer than this to the finish would collide with the finish badge. */
export const MILESTONE_FINISH_CLEARANCE_METERS = 150;

/** Pop-in spring, stable hold, then a short fade-out. */
export const MILESTONE_POP_IN_MS = 250;
export const MILESTONE_HOLD_MS = 1200;
export const MILESTONE_FADE_OUT_MS = 300;
export const MILESTONE_POPUP_TOTAL_MS =
  MILESTONE_POP_IN_MS + MILESTONE_HOLD_MS + MILESTONE_FADE_OUT_MS;

/** How far the pill drifts upwards while it fades away, in design pixels. */
export const MILESTONE_FADE_DRIFT_PX = 16;
/** The pop-in overshoots to this scale before settling back to 1. */
export const MILESTONE_OVERSHOOT_SCALE = 1.08;

export type MilestonePopupFrame = {
  visible: boolean;
  scale: number;
  opacity: number;
  /** Upward drift in pixels; subtract it from the projected `y`. */
  offsetY: number;
};

export type ActiveMilestonePopup = MilestonePopupFrame & {
  milestone: RouteMilestone;
  /** Index inside the milestone array, so a frame capture can project the same pin. */
  index: number;
};

export type MilestoneSafeArea = {
  /** Pixels reserved at the top (header + telemetry HUD). */
  top: number;
  /** Pixels reserved at the bottom (stats card + playback controls). */
  bottom: number;
  left?: number;
  right?: number;
};

const HIDDEN_FRAME: MilestonePopupFrame = {
  visible: false,
  scale: 1,
  opacity: 0,
  offsetY: 0,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function smoothstep(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Spacing between pins for the whole route:
 * `<1 km` none, `1–5` every 1 km, `5–20` every 2 km, `20–50` every 5 km and
 * `>=50` every 10 km. Returns 0 when the route is too short to have any pin.
 */
export function milestoneIntervalMeters(totalDistanceMeters: number): number {
  if (!Number.isFinite(totalDistanceMeters)) return 0;
  const kilometers = totalDistanceMeters / 1000;
  if (kilometers < 1) return 0;
  if (kilometers < 5) return 1000;
  if (kilometers < 20) return 2000;
  if (kilometers < 50) return 5000;
  return 10_000;
}

/**
 * Cumulative distances for a track, using the same great-circle maths as the
 * recorder. `FlyoverPath` already carries these values, so the live flyover and
 * the exporter can share one instance instead of recomputing.
 */
export function buildMilestoneRoute(coordinates: LngLatEle[]): MilestoneRoute | null {
  const usable = coordinates.filter(
    (point) => Number.isFinite(point[0]) && Number.isFinite(point[1]),
  );
  if (usable.length < 2) return null;

  const cumulative: number[] = [0];
  for (let index = 1; index < usable.length; index += 1) {
    cumulative.push(
      cumulative[index - 1] +
        haversineMeters(
          { lng: usable[index - 1][0], lat: usable[index - 1][1] },
          { lng: usable[index][0], lat: usable[index][1] },
        ),
    );
  }

  const totalMeters = cumulative[cumulative.length - 1];
  if (!Number.isFinite(totalMeters) || totalMeters <= 0) return null;
  return { coordinates: usable, cumulative, totalMeters };
}

/** Index of the vertex at or before `distance`, by binary search. */
function segmentIndex(cumulative: number[], distance: number): number {
  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cumulative[mid] <= distance) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Linear interpolation of the lng/lat inside the polyline segment that
 * contains `distanceMeters`. Taking the nearest vertex would drift the pin off
 * the line on a long straight, so the position is interpolated instead.
 */
export function milestonePointAt(
  route: MilestoneRoute,
  distanceMeters: number,
): { lng: number; lat: number } {
  const clamped = clamp(distanceMeters, 0, route.totalMeters);
  const index = segmentIndex(route.cumulative, clamped);
  const next = Math.min(index + 1, route.coordinates.length - 1);
  const from = route.coordinates[index];
  const to = route.coordinates[next];
  const span = route.cumulative[next] - route.cumulative[index];
  const ratio = span > 0 ? clamp((clamped - route.cumulative[index]) / span, 0, 1) : 0;

  return {
    lng: from[0] + (to[0] - from[0]) * ratio,
    lat: from[1] + (to[1] - from[1]) * ratio,
  };
}

/**
 * Builds every whole-kilometre pin for a route. Pins that would land within
 * `finishClearanceMeters` of the finish are dropped so the finish badge keeps
 * its own space.
 */
export function buildRouteMilestones(
  route: MilestoneRoute | null,
  options: { finishClearanceMeters?: number } = {},
): RouteMilestone[] {
  if (!route) return [];
  if (route.coordinates.length < 2) return [];
  if (route.cumulative.length !== route.coordinates.length) return [];
  if (!Number.isFinite(route.totalMeters) || route.totalMeters <= 0) return [];

  const interval = milestoneIntervalMeters(route.totalMeters);
  if (interval <= 0) return [];

  const clearance = Math.max(
    0,
    Number.isFinite(options.finishClearanceMeters)
      ? (options.finishClearanceMeters as number)
      : MILESTONE_FINISH_CLEARANCE_METERS,
  );

  const milestones: RouteMilestone[] = [];
  for (let distance = interval; distance <= route.totalMeters; distance += interval) {
    if (route.totalMeters - distance < clearance) break;

    const kilometers = Math.round(distance / 1000);
    const point = milestonePointAt(route, distance);
    milestones.push({
      kilometers,
      label: `${kilometers} KM`,
      distanceMeters: distance,
      progress: clamp(distance / route.totalMeters, 0, 1),
      lng: point.lng,
      lat: point.lat,
    });
  }
  return milestones;
}

/** Pop-up spring/hold/fade curve for the milliseconds since the head crossed. */
export function milestonePopupFrame(elapsedMs: number): MilestonePopupFrame {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return { ...HIDDEN_FRAME };
  if (elapsedMs >= MILESTONE_POPUP_TOTAL_MS) return { ...HIDDEN_FRAME };

  if (elapsedMs < MILESTONE_POP_IN_MS) {
    const t = elapsedMs / MILESTONE_POP_IN_MS;
    // Two stages: 0.5 → 1.08, then 1.08 → 1.0, both eased so the settle reads
    // as a spring instead of a linear zoom.
    const scale =
      t < 0.6
        ? 0.5 + (MILESTONE_OVERSHOOT_SCALE - 0.5) * smoothstep(t / 0.6)
        : MILESTONE_OVERSHOOT_SCALE +
          (1 - MILESTONE_OVERSHOOT_SCALE) * smoothstep((t - 0.6) / 0.4);
    return { visible: true, scale, opacity: smoothstep(t), offsetY: 0 };
  }

  if (elapsedMs < MILESTONE_POP_IN_MS + MILESTONE_HOLD_MS) {
    return { visible: true, scale: 1, opacity: 1, offsetY: 0 };
  }

  const fade = (elapsedMs - MILESTONE_POP_IN_MS - MILESTONE_HOLD_MS) / MILESTONE_FADE_OUT_MS;
  return {
    visible: true,
    scale: 1 - 0.02 * fade,
    opacity: 1 - smoothstep(fade),
    offsetY: MILESTONE_FADE_DRIFT_PX * fade,
  };
}

/**
 * The pin the moving head is currently passing, or null when no pin was
 * crossed recently.
 *
 * `durationMsPerProgress` is the wall-clock time of a full 0 → 1 sweep, so the
 * live overlay (duration ÷ playback speed) and the exporter (clip length)
 * derive the same animation from the same progress.
 */
export function milestonePopupAtProgress(
  milestones: RouteMilestone[],
  progress: number,
  durationMsPerProgress: number,
): ActiveMilestonePopup | null {
  if (milestones.length === 0) return null;

  const clamped = clamp(Number.isFinite(progress) ? progress : 0, 0, 1);
  let index = -1;
  for (let cursor = 0; cursor < milestones.length; cursor += 1) {
    if (milestones[cursor].progress <= clamped + 1e-9) index = cursor;
    else break;
  }
  if (index < 0) return null;

  const perProgress =
    Number.isFinite(durationMsPerProgress) && durationMsPerProgress > 0
      ? durationMsPerProgress
      : MILESTONE_POPUP_TOTAL_MS;
  const elapsed = (clamped - milestones[index].progress) * perProgress;
  const frame = milestonePopupFrame(elapsed);
  if (!frame.visible) return null;

  return { ...frame, milestone: milestones[index], index };
}

/**
 * Safe-area gate: the pin is skipped when its projected point falls outside the
 * viewport or under the header/HUD or the bottom stats card.
 */
export function milestonePointInSafeArea(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  safeArea: MilestoneSafeArea,
): boolean {
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)) return false;
  if (viewport.width <= 0 || viewport.height <= 0) return false;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;

  const left = Math.max(0, safeArea.left ?? 0);
  const right = Math.max(0, safeArea.right ?? 0);
  const top = Math.max(0, safeArea.top);
  const bottom = Math.max(0, safeArea.bottom);
  const usableBottom = viewport.height - bottom;
  if (usableBottom <= top) return false;

  return (
    point.x >= left &&
    point.x <= viewport.width - right &&
    point.y >= top &&
    point.y <= usableBottom
  );
}
