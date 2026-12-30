import type { ActivityType } from './valhalla';
import type { LngLat, LngLatEle } from './polyline';
import type { RouteProvider } from './routePlannerEngine';
import type { RouteTurn } from './guideRoute';

/** Routing mode of a single leg between two waypoints. */
export type SegmentRoutingMode = 'snap' | 'straight';

/** A leg that already has its geometry and cannot be altered by later legs. */
export type PlannedSegment = {
  from: LngLat;
  to: LngLat;
  /** Effective mode; becomes `straight` when the smart fallback fires. */
  routingMode: SegmentRoutingMode;
  /** Mode the user asked for when the waypoint was added. */
  requestedMode: SegmentRoutingMode;
  coordinates: LngLatEle[];
  /** Planar length of the resolved geometry. */
  distanceMeters: number;
  /** Direct waypoint-to-waypoint distance, used by the detour guard. */
  straightDistanceMeters: number;
  provider: RouteProvider;
  /** True when a `snap` request was replaced by the straight connector. */
  usedStraightFallback: boolean;
  /** Valhalla maneuvers of this leg, relative to the leg's own start. */
  turns?: RouteTurn[];
};

/** Waypoints plus one mode/geometry per leg, kept in a single atomic state. */
export type SegmentPlanState = {
  waypoints: LngLat[];
  segmentModes: SegmentRoutingMode[];
  segments: PlannedSegment[];
};

/**
 * A snapped leg that is more than 4x the direct distance *and* at least
 * 1.5 km longer is a detour around a mountain, not a switchback: real
 * zig-zag trails sit around 2x–3.5x. Both conditions must hold so a short
 * hairpin near a road junction never trips the guard.
 */
export const SMART_FALLBACK_RATIO = 4;
export const SMART_FALLBACK_EXTRA_METERS = 1500;

/**
 * ~0.11 m in degrees. Valhalla encodes shapes at 1e-6, so a decoded joint is
 * a few centimetres from the waypoint the next leg starts at.
 */
const JOINT_EPSILON = 1e-6;

export function emptySegmentPlan(): SegmentPlanState {
  return { waypoints: [], segmentModes: [], segments: [] };
}

export function defaultRoutingModeForSport(sportMode: ActivityType): SegmentRoutingMode {
  return sportMode === 'hike' ? 'straight' : 'snap';
}

export function shouldFallbackToStraight(
  snappedDistanceMeters: number,
  straightDistanceMeters: number,
): boolean {
  if (
    !Number.isFinite(snappedDistanceMeters) ||
    !Number.isFinite(straightDistanceMeters) ||
    straightDistanceMeters <= 0
  ) {
    return false;
  }
  return (
    snappedDistanceMeters > SMART_FALLBACK_RATIO * straightDistanceMeters &&
    snappedDistanceMeters - straightDistanceMeters > SMART_FALLBACK_EXTRA_METERS
  );
}

/** Appends a waypoint and records the mode that will be used for its leg. */
export function appendWaypoint(
  state: SegmentPlanState,
  point: LngLat,
  mode: SegmentRoutingMode,
): SegmentPlanState {
  const last = state.waypoints[state.waypoints.length - 1];
  if (last && last[0] === point[0] && last[1] === point[1]) return state;
  return {
    waypoints: [...state.waypoints, [point[0], point[1]]],
    // The first waypoint has no leg yet, so it records no mode.
    segmentModes:
      state.waypoints.length === 0 ? state.segmentModes : [...state.segmentModes, mode],
    segments: state.segments,
  };
}

/**
 * Drops the last waypoint together with its leg. Earlier legs are returned by
 * reference, so their geometry and distance never change on undo.
 */
export function undoLastWaypoint(state: SegmentPlanState): SegmentPlanState {
  if (state.waypoints.length === 0) return state;
  const waypoints = state.waypoints.slice(0, -1);
  const segmentModes = state.segmentModes.slice(0, Math.max(0, waypoints.length - 1));
  const segments = state.segments.slice(0, Math.max(0, waypoints.length - 1));
  return { waypoints, segmentModes, segments };
}

function samePoint(a: readonly number[], b: readonly number[]): boolean {
  return Math.abs(a[0] - b[0]) <= JOINT_EPSILON && Math.abs(a[1] - b[1]) <= JOINT_EPSILON;
}

/**
 * Commits legs computed asynchronously. The append is refused when the state
 * moved on (undo, clear, new waypoint) so a stale request cannot corrupt it.
 */
export function appendPlannedSegments(
  state: SegmentPlanState,
  planned: PlannedSegment[],
): SegmentPlanState {
  if (planned.length === 0) return state;
  const start = state.segments.length;
  if (state.waypoints.length - 1 < start + planned.length) return state;

  for (let index = 0; index < planned.length; index += 1) {
    const expected = state.waypoints[start + index];
    if (!expected || !samePoint(planned[index].from, expected)) return state;
  }

  return { ...state, segments: [...state.segments, ...planned] };
}

/** Concatenates legs in order, dropping the shared joint point. */
export function mergeSegmentCoordinates(segments: PlannedSegment[]): LngLatEle[] {
  const out: LngLatEle[] = [];
  for (const segment of segments) {
    for (const point of segment.coordinates) {
      const last = out[out.length - 1];
      if (last && samePoint(last, point)) continue;
      out.push([point[0], point[1], point[2] ?? 0]);
    }
  }
  return out;
}

export type RouteSegmentForMap = {
  coordinates: LngLat[];
  mode: SegmentRoutingMode;
};

/** Lng/lat-only view of the legs for MapLibre's solid/dashed layers. */
export function routeSegmentsForMap(segments: PlannedSegment[]): RouteSegmentForMap[] {
  return segments
    .filter((segment) => segment.coordinates.length > 1)
    .map((segment) => ({
      coordinates: segment.coordinates.map(([lng, lat]) => [lng, lat] as LngLat),
      mode: segment.routingMode,
    }));
}

export type SavedRoutingMode = 'snap' | 'offtrail' | 'hybrid';

/** Collapses the per-leg modes into the value stored with the saved route. */
export function summarizeRoutingMode(segments: PlannedSegment[]): SavedRoutingMode {
  if (segments.length === 0) return 'snap';
  const straight = segments.filter((segment) => segment.routingMode === 'straight').length;
  if (straight === 0) return 'snap';
  if (straight === segments.length) return 'offtrail';
  return 'hybrid';
}
