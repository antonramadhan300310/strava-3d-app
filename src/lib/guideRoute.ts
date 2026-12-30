import type { ActivityRecord } from './activity';
import { haversineMeters } from './routePlannerEngine';
import type { LngLat, LngLatEle } from './polyline';

/**
 * Guide polylines are stored latitude-first, matching the Follow Route spec.
 * The optional third element carries elevation so ClimbPro can score the route
 * without a second lookup.
 */
export type LatLng = [number, number, number?];

export type GuideRoute = {
  id: string | number;
  name: string;
  /** Polyline as `[lat, lng]` pairs. */
  coordinates: LatLng[];
  distanceMeters: number;
  /**
   * Turn-by-turn instructions. Valhalla maneuvers when the route was planned
   * with the router, otherwise derived from the shape by `guideRouteTurns`.
   */
  turns?: RouteTurn[];
};

/** Compact turn vocabulary shared by the HUD, the watch notification and voice. */
export type RouteTurnDirection =
  | 'left'
  | 'slight-left'
  | 'right'
  | 'slight-right'
  | 'uturn'
  | 'straight'
  | 'arrive';

export type RouteTurn = {
  /** Metres along the guide polyline where the maneuver starts. */
  alongMeters: number;
  direction: RouteTurnDirection;
  /** Short sentence for the HUD and the watch notification. */
  instruction: string;
  streetName?: string;
};

export type GuideProgress = {
  /** Metres left along the guide polyline from the nearest point to the finish. */
  remainingMeters: number;
  /** Metres already covered when the position is projected onto the polyline. */
  alongMeters: number;
  /** 0–1 share of the polyline behind the rider. */
  progress: number;
  /** Straight-line distance from the GPS fix to the finish point. */
  distanceToFinishMeters: number;
  /** Perpendicular distance from the GPS fix to the closest route segment. */
  distanceToRouteMeters: number;
  /** Index of the first turn still ahead of the rider, `null` after the last one. */
  nextTurnIndex: number | null;
  nextTurn: RouteTurn | null;
  /** Metres from the projected position to `nextTurn`. */
  distanceToNextTurnMeters: number | null;
};

export const TURN_DIRECTION_LABELS: Record<RouteTurnDirection, string> = {
  left: 'Belok Kiri',
  'slight-left': 'Agak ke Kiri',
  right: 'Belok Kanan',
  'slight-right': 'Agak ke Kanan',
  uturn: 'Putar Balik',
  straight: 'Lurus',
  arrive: 'Tiba di Tujuan',
};

export const TURN_DIRECTION_ARROWS: Record<RouteTurnDirection, string> = {
  left: '↰',
  'slight-left': '↖',
  right: '↱',
  'slight-right': '↗',
  uturn: '↺',
  straight: '↑',
  arrive: '✓',
};

export function turnDirectionLabel(direction: RouteTurnDirection): string {
  return TURN_DIRECTION_LABELS[direction] ?? TURN_DIRECTION_LABELS.straight;
}

export function turnArrow(direction: RouteTurnDirection): string {
  return TURN_DIRECTION_ARROWS[direction] ?? TURN_DIRECTION_ARROWS.straight;
}

/** Heading change below this is road curvature, not a turn. */
export const TURN_SLIGHT_ANGLE_DEGREES = 25;
/** At and above this the turn is spoken without "agak" (slight). */
export const TURN_SHARP_ANGLE_DEGREES = 45;
/** At and above this the rider is doubling back. */
export const TURN_UTURN_ANGLE_DEGREES = 135;
/** Two maneuvers closer than this are the same junction; only the sharper wins. */
export const TURN_MIN_SPACING_METERS = 50;
/** Bearing is measured between points this far either side of a vertex. */
const TURN_BEARING_WINDOW_METERS = 18;

const METERS_PER_DEGREE_LAT = 110574;

export function toGuideRoute(activity: ActivityRecord): GuideRoute | null {
  const coordinates: LatLng[] = activity.coordinates
    .filter(([lng, lat]) => Number.isFinite(lng) && Number.isFinite(lat))
    .map(([lng, lat, ele]) => [lat, lng, Number.isFinite(ele) ? ele : 0]);
  if (coordinates.length < 2) return null;

  return {
    id: activity.id,
    name: activity.title,
    coordinates,
    distanceMeters: activity.distanceMeters,
  };
}

/** MapLibre wants lng/lat, the guide stores lat/lng. Broken fixes are dropped. */
export function guideToLngLat(coordinates: LatLng[]): LngLat[] {
  return coordinates
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng))
    .map(([lat, lng]) => [lng, lat]);
}

/** `[lng, lat, ele]` view of the guide polyline, used by the climb engine. */
export function guideRouteToLngLatEle(coordinates: LatLng[]): LngLatEle[] {
  return coordinates
    .filter(([lat, lng]) => Number.isFinite(lat) && Number.isFinite(lng))
    .map(
      ([lat, lng, ele]) =>
        [lng, lat, typeof ele === 'number' && Number.isFinite(ele) ? ele : 0] as LngLatEle,
    );
}

/** Metres per degree of longitude at a given latitude. */
function metersPerDegreeLng(latitude: number): number {
  return METERS_PER_DEGREE_LAT * Math.cos((latitude * Math.PI) / 180);
}

function toRadians(value: number): number {
  return (value * Math.PI) / 180;
}

function guideSegmentMeters(from: LatLng, to: LatLng): number {
  return haversineMeters([from[1], from[0]], [to[1], to[0]]);
}

function turnBearingDegrees(from: LatLng, to: LatLng): number {
  const lat1 = toRadians(from[0]);
  const lat2 = toRadians(to[0]);
  const dLng = toRadians(to[1] - from[1]);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180) / Math.PI;
}

function normalizeDegrees(angle: number): number {
  let value = angle;
  while (value > 180) value -= 360;
  while (value < -180) value += 360;
  return value;
}

/** Signed heading change of a maneuver, `> 0` turns right. */
export function turnDirectionFromAngle(angleDegrees: number): RouteTurnDirection {
  const magnitude = Math.abs(angleDegrees);
  if (magnitude >= TURN_UTURN_ANGLE_DEGREES) return 'uturn';
  if (magnitude >= TURN_SHARP_ANGLE_DEGREES) return angleDegrees > 0 ? 'right' : 'left';
  return angleDegrees > 0 ? 'slight-right' : 'slight-left';
}

function pointAlong(points: LatLng[], cumulative: number[], target: number): LatLng {
  const first = points[0];
  const last = points[points.length - 1];
  if (target <= 0) return [first[0], first[1]];
  const total = cumulative[cumulative.length - 1];
  if (target >= total) return [last[0], last[1]];

  let low = 0;
  let high = cumulative.length - 1;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] <= target) low = mid;
    else high = mid;
  }
  const span = cumulative[high] - cumulative[low] || 1;
  const ratio = (target - cumulative[low]) / span;
  return [
    points[low][0] + (points[high][0] - points[low][0]) * ratio,
    points[low][1] + (points[high][1] - points[low][1]) * ratio,
  ];
}

/**
 * Detects maneuvers on a route that carries no Valhalla maneuvers: an imported
 * GPX or a curated route only has a shape. The heading is measured over an
 * 18 m window either side of every vertex, so a smooth bend stays quiet while a
 * real junction shows up, and two candidates closer than
 * `TURN_MIN_SPACING_METERS` collapse into the sharper one.
 */
export function deriveTurnsFromCoordinates(coordinates: LatLng[]): RouteTurn[] {
  const points: LatLng[] = [];
  for (const [lat, lng] of coordinates) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    points.push([lat, lng]);
  }
  if (points.length < 3) return [];

  const cumulative: number[] = [0];
  for (let i = 1; i < points.length; i += 1) {
    cumulative.push(cumulative[i - 1] + guideSegmentMeters(points[i - 1], points[i]));
  }
  const total = cumulative[cumulative.length - 1];
  if (!(total > TURN_MIN_SPACING_METERS)) return [];

  const candidates: { alongMeters: number; angle: number }[] = [];
  for (let i = 1; i < points.length - 1; i += 1) {
    const along = cumulative[i];
    if (along < TURN_BEARING_WINDOW_METERS) continue;
    if (total - along < TURN_BEARING_WINDOW_METERS) continue;

    const before = pointAlong(points, cumulative, along - TURN_BEARING_WINDOW_METERS);
    const after = pointAlong(points, cumulative, along + TURN_BEARING_WINDOW_METERS);
    const angle = normalizeDegrees(
      turnBearingDegrees(points[i], after) - turnBearingDegrees(before, points[i]),
    );
    if (Math.abs(angle) < TURN_SLIGHT_ANGLE_DEGREES) continue;

    const previous = candidates[candidates.length - 1];
    if (previous && along - previous.alongMeters < TURN_MIN_SPACING_METERS) {
      if (Math.abs(angle) > Math.abs(previous.angle)) {
        previous.alongMeters = along;
        previous.angle = angle;
      }
      continue;
    }
    candidates.push({ alongMeters: along, angle });
  }

  return candidates.map(({ alongMeters, angle }) => {
    const direction = turnDirectionFromAngle(angle);
    return {
      alongMeters: Math.round(alongMeters),
      direction,
      instruction: turnDirectionLabel(direction),
    };
  });
}

/**
 * Turns derived once per route object. The guide route is stable in context
 * state, so a WeakMap hit keeps `computeGuideProgress` cheap on every fix.
 */
const routeTurnCache = new WeakMap<GuideRoute, RouteTurn[]>();

export function guideRouteTurns(route: GuideRoute): RouteTurn[] {
  const provided = Array.isArray(route.turns)
    ? route.turns.filter((turn) => turn && Number.isFinite(turn.alongMeters))
    : [];
  if (provided.length > 0) return provided;

  const cached = routeTurnCache.get(route);
  if (cached) return cached;

  const derived = deriveTurnsFromCoordinates(route.coordinates);
  routeTurnCache.set(route, derived);
  return derived;
}

/**
 * Projects the GPS fix onto every segment of the guide polyline and keeps the
 * closest one. A local equirectangular projection is enough at segment scale
 * and keeps the per-fix cost linear without allocating turf features.
 */
export function computeGuideProgress(
  route: GuideRoute,
  position: { lat: number; lng: number },
): GuideProgress | null {
  const points = route.coordinates;
  if (points.length < 2) return null;

  const mPerLng = metersPerDegreeLng(position.lat);
  if (!(mPerLng > 0)) return null;

  let cumulative = 0;
  let best: { distance: number; along: number } | null = null;

  for (let i = 1; i < points.length; i += 1) {
    const [aLat, aLng] = points[i - 1];
    const [bLat, bLng] = points[i];

    const ax = (aLng - position.lng) * mPerLng;
    const ay = (aLat - position.lat) * METERS_PER_DEGREE_LAT;
    const bx = (bLng - position.lng) * mPerLng;
    const by = (bLat - position.lat) * METERS_PER_DEGREE_LAT;
    const dx = bx - ax;
    const dy = by - ay;
    const segmentSquared = dx * dx + dy * dy;
    const t = segmentSquared > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / segmentSquared)) : 0;
    const px = ax + dx * t;
    const py = ay + dy * t;
    const distance = Math.hypot(px, py);
    const segmentMeters = Math.sqrt(segmentSquared);
    const along = cumulative + segmentMeters * t;

    if (!best || distance < best.distance) best = { distance, along };
    cumulative += segmentMeters;
  }

  if (!best || cumulative <= 0) return null;

  const turns = guideRouteTurns(route);
  let nextTurnIndex: number | null = null;
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i].alongMeters > best.along + 0.5) {
      nextTurnIndex = i;
      break;
    }
  }
  const nextTurn = nextTurnIndex === null ? null : turns[nextTurnIndex];

  const last = points[points.length - 1];
  return {
    remainingMeters: Math.max(0, cumulative - best.along),
    alongMeters: best.along,
    progress: Math.min(1, Math.max(0, best.along / cumulative)),
    distanceToFinishMeters: haversineMeters([position.lng, position.lat], [last[1], last[0]]),
    distanceToRouteMeters: best.distance,
    nextTurnIndex,
    nextTurn,
    distanceToNextTurnMeters:
      nextTurn === null ? null : Math.max(0, nextTurn.alongMeters - best.along),
  };
}

/** `3,2 km` above a kilometre, `850 m` below it (Indonesian decimal comma). */
export function formatGuideDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '--';
  if (meters >= 1000) return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
  return `${Math.max(0, Math.round(meters))} m`;
}

export type GuideEndpointRole = 'start' | 'finish';

const GUIDE_ENDPOINT_COLORS: Record<GuideEndpointRole, string> = {
  start: '#22C55E',
  finish: '#EF4444',
};

/** Compact S/F badge used for the guide route endpoints on the live map. */
export function createGuideEndpointElement(role: GuideEndpointRole): HTMLDivElement {
  const element = document.createElement('div');
  element.setAttribute('aria-hidden', 'true');
  element.textContent = role === 'start' ? 'S' : 'F';
  element.style.cssText = [
    'width:24px',
    'height:24px',
    'border-radius:9999px',
    `border:2px solid ${GUIDE_ENDPOINT_COLORS[role]}`,
    'background:#0D1112',
    `color:${GUIDE_ENDPOINT_COLORS[role]}`,
    'box-sizing:border-box',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'font:700 11px/1 system-ui,sans-serif',
    'pointer-events:none',
    'box-shadow:0 2px 8px rgba(13,17,18,0.55)',
  ].join(';');
  return element;
}
