/**
 * Hike waypoints ("Tandai Pos"): the data model, naming, persistence parsing
 * and flyover timing shared by the recorder, the Save screen, the activity
 * detail and the 3D flyover.
 *
 * The module is DOM-free so the Node tests can exercise every rule: the map
 * pin element lives in `waypointMarker.ts`, the React surfaces read the same
 * values from here.
 */

import type { LngLatEle } from './polyline';
import { haversineMeters } from './recordingDuration';

export type HikeWaypointCategory = 'pos' | 'water' | 'camp' | 'summit' | 'basecamp';

export type HikeWaypoint = {
  id: string;
  name: string;
  category: HikeWaypointCategory;
  lat: number;
  lng: number;
  /** Metres above sea level, or null when the fix carried no altitude. */
  elevation: number | null;
  /** Distance already covered when the point was marked, in metres. */
  distanceFromStart: number;
  /** Recording duration when the point was marked, in seconds. */
  elapsedSeconds: number;
  createdAt: string;
};

/** The GPS values locked the moment the athlete taps "+ Tandai Pos". */
export type WaypointDraft = {
  lat: number;
  lng: number;
  elevation: number | null;
  distanceFromStart: number;
  elapsedSeconds: number;
};

export type WaypointCategoryMeta = {
  key: HikeWaypointCategory;
  /** Chip label shown to the athlete. */
  label: string;
  /** Prefix for the auto-numbered suggestion, e.g. "Pos" → "Pos 1". */
  defaultNamePrefix: string;
  accent: string;
  /** Inner markup of a 24×24 stroke icon; `currentColor` follows the parent. */
  iconSvg: string;
};

export const WAYPOINT_CATEGORY_META: Record<HikeWaypointCategory, WaypointCategoryMeta> = {
  pos: {
    key: 'pos',
    label: 'Pos / Shelter',
    defaultNamePrefix: 'Pos',
    accent: '#B9F51E',
    iconSvg:
      '<path d="M12 21V4"/><path d="M12 5h7l-2 3 2 3h-7"/><path d="M8 21h8"/>',
  },
  water: {
    key: 'water',
    label: 'Sumber Air',
    defaultNamePrefix: 'Sumber Air',
    accent: '#38BDF8',
    iconSvg:
      '<path d="M12 3.5c3.4 4 5.5 6.8 5.5 9.3a5.5 5.5 0 0 1-11 0C6.5 10.3 8.6 7.5 12 3.5Z"/>',
  },
  camp: {
    key: 'camp',
    label: 'Camp / Tenda',
    defaultNamePrefix: 'Camp',
    accent: '#F59E0B',
    iconSvg: '<path d="M12 4 3 20h18L12 4Z"/><path d="M12 11v9"/>',
  },
  summit: {
    key: 'summit',
    label: 'Puncak',
    defaultNamePrefix: 'Puncak',
    accent: '#A78BFA',
    iconSvg: '<path d="M2.5 19.5 9 7l3.2 5.4L14.5 9l7 10.5H2.5Z"/>',
  },
  basecamp: {
    key: 'basecamp',
    label: 'Basecamp',
    defaultNamePrefix: 'Basecamp',
    accent: '#34D399',
    iconSvg:
      '<path d="M3.5 11 12 4l8.5 7"/><path d="M6 10v10h12V10"/><path d="M10.5 20v-5h3v5"/>',
  },
};

export const HIKE_WAYPOINT_CATEGORIES: WaypointCategoryMeta[] = [
  WAYPOINT_CATEGORY_META.pos,
  WAYPOINT_CATEGORY_META.water,
  WAYPOINT_CATEGORY_META.camp,
  WAYPOINT_CATEGORY_META.summit,
  WAYPOINT_CATEGORY_META.basecamp,
];

/** Above this many pins the map shows icon-only markers so labels cannot pile up. */
export const MAX_WAYPOINT_LABELS = 12;

/** How long the flyover highlight card stays on screen after the head crosses a pin. */
export const WAYPOINT_OVERLAY_MS = 2800;
export const WAYPOINT_OVERLAY_FADE_IN_MS = 220;
export const WAYPOINT_OVERLAY_FADE_OUT_MS = 320;
/** Upward drift while the card fades away, in design pixels. */
export const WAYPOINT_OVERLAY_DRIFT_PX = 12;

export type WaypointOverlayFrame = {
  visible: boolean;
  opacity: number;
  /** Upward drift in pixels; subtract it from the card's `y`. */
  offsetY: number;
};

export type WaypointPin = {
  waypoint: HikeWaypoint;
  /** 0–1 position along the route, matching the flyover `progress`. */
  progress: number;
};

export type ActiveWaypointOverlay = {
  waypoint: HikeWaypoint;
  index: number;
  frame: WaypointOverlayFrame;
  elapsedMs: number;
};

/** Structurally compatible with `FlyoverPath` and `MilestoneRoute`. */
export type WaypointRoute = {
  coordinates: LngLatEle[];
  cumulative: number[];
  totalMeters: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function smoothstep(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isHikeWaypointCategory(value: unknown): value is HikeWaypointCategory {
  return typeof value === 'string' && value in WAYPOINT_CATEGORY_META;
}

export function waypointCategoryMeta(category: unknown): WaypointCategoryMeta {
  return isHikeWaypointCategory(category)
    ? WAYPOINT_CATEGORY_META[category]
    : WAYPOINT_CATEGORY_META.pos;
}

/**
 * Next auto-numbered name for a category: the count of the same category + 1,
 * so the first tap suggests "Pos 1" and the second "Pos 2".
 */
export function nextWaypointName(
  category: HikeWaypointCategory | string | null | undefined,
  waypoints: HikeWaypoint[],
): string {
  const meta = waypointCategoryMeta(category);
  const used = waypoints.filter((waypoint) => waypoint.category === meta.key).length;
  return `${meta.defaultNamePrefix} ${used + 1}`;
}

function randomWaypointId(): string {
  const cryptoObject = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    return cryptoObject.randomUUID();
  }
  return `wp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type NewHikeWaypoint = WaypointDraft & {
  name?: string | null;
  category?: HikeWaypointCategory | string | null;
  id?: string;
  createdAt?: string;
};

/** Builds a stored waypoint from the locked draft plus the athlete's choice. */
export function createHikeWaypoint(input: NewHikeWaypoint): HikeWaypoint {
  const meta = waypointCategoryMeta(input.category);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const elevation = isFiniteNumber(input.elevation) ? input.elevation : null;

  return {
    id: input.id && input.id.trim().length > 0 ? input.id : randomWaypointId(),
    name: name.length > 0 ? name : meta.defaultNamePrefix,
    category: meta.key,
    lat: input.lat,
    lng: input.lng,
    elevation,
    distanceFromStart: isFiniteNumber(input.distanceFromStart)
      ? Math.max(0, input.distanceFromStart)
      : 0,
    elapsedSeconds: isFiniteNumber(input.elapsedSeconds)
      ? Math.max(0, input.elapsedSeconds)
      : 0,
    createdAt:
      typeof input.createdAt === 'string' && input.createdAt.length > 0
        ? input.createdAt
        : new Date().toISOString(),
  };
}

function readJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function toHikeWaypoint(raw: unknown): HikeWaypoint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;

  const lat = Number(item.lat);
  const lng = Number(item.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;

  const meta = waypointCategoryMeta(item.category);
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  const elevation = isFiniteNumber(item.elevation) ? item.elevation : null;
  const id =
    typeof item.id === 'string' && item.id.trim().length > 0
      ? item.id
      : `wp-${lat.toFixed(5)}-${lng.toFixed(5)}`;

  return {
    id,
    name: name.length > 0 ? name : meta.defaultNamePrefix,
    category: meta.key,
    lat,
    lng,
    elevation,
    distanceFromStart: isFiniteNumber(item.distanceFromStart)
      ? Math.max(0, item.distanceFromStart)
      : 0,
    elapsedSeconds: isFiniteNumber(item.elapsedSeconds)
      ? Math.max(0, item.elapsedSeconds)
      : 0,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
  };
}

function sortWaypoints(waypoints: HikeWaypoint[]): HikeWaypoint[] {
  return [...waypoints].sort(
    (a, b) =>
      a.distanceFromStart - b.distanceFromStart ||
      a.elapsedSeconds - b.elapsedSeconds ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * Tolerant reader for a stored `waypoints` value: a JSON array, a JSON string
 * or a legacy `null`/`undefined`. Rows without the column (or activities saved
 * before this feature) simply produce an empty list.
 */
export function parseHikeWaypoints(value: unknown): HikeWaypoint[] {
  const parsed = typeof value === 'string' ? readJson(value) : value;
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const waypoints: HikeWaypoint[] = [];
  for (const raw of parsed) {
    const waypoint = toHikeWaypoint(raw);
    if (!waypoint || seen.has(waypoint.id)) continue;
    seen.add(waypoint.id);
    waypoints.push(waypoint);
  }
  return sortWaypoints(waypoints);
}

/** Plain JSON-safe copy, so no extra React state ever reaches the database. */
export function serializeHikeWaypoints(waypoints: HikeWaypoint[]): HikeWaypoint[] {
  return sortWaypoints(waypoints).map((waypoint) => ({ ...waypoint }));
}

export function addHikeWaypoint(
  waypoints: HikeWaypoint[],
  waypoint: HikeWaypoint,
): HikeWaypoint[] {
  return sortWaypoints([...waypoints.filter((entry) => entry.id !== waypoint.id), waypoint]);
}

export function removeHikeWaypoint(waypoints: HikeWaypoint[], id: string): HikeWaypoint[] {
  return waypoints.filter((waypoint) => waypoint.id !== id);
}

export function renameHikeWaypoint(
  waypoints: HikeWaypoint[],
  id: string,
  name: string,
): HikeWaypoint[] {
  const trimmed = name.trim();
  if (trimmed.length === 0) return waypoints;
  return waypoints.map((waypoint) =>
    waypoint.id === id ? { ...waypoint, name: trimmed } : waypoint,
  );
}

function groupThousands(value: number): string {
  return Math.round(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

/** `1850` → `1.850 mdpl`; null/invalid → null so the UI can hide the line. */
export function formatWaypointElevation(
  elevation: number | null | undefined,
): string | null {
  if (!isFiniteNumber(elevation)) return null;
  return `${groupThousands(elevation)} mdpl`;
}

/** `3725` → `01:02:05`. */
export function formatWaypointElapsed(seconds: number): string {
  const safe = isFiniteNumber(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const rest = safe % 60;
  return [hours, minutes, rest].map((value) => String(value).padStart(2, '0')).join(':');
}

/** `1240` → `1,2 km`, `640` → `640 m`. */
export function formatWaypointDistance(meters: number): string {
  if (!isFiniteNumber(meters) || meters < 0) return '0 m';
  if (meters < 1000) return `${Math.round(meters)} m`;
  const kilometers = meters / 1000;
  return `${kilometers.toFixed(kilometers < 10 ? 1 : 0).replace('.', ',')} km`;
}

/**
 * Nearest cumulative distance on the route, used when a waypoint was stored
 * without `distanceFromStart` (or with a value the final track no longer
 * matches).
 */
function nearestRouteDistance(waypoint: HikeWaypoint, route: WaypointRoute): number {
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestCumulative = 0;
  for (let index = 0; index < route.coordinates.length; index += 1) {
    const point = route.coordinates[index];
    const distance = haversineMeters(
      { lng: waypoint.lng, lat: waypoint.lat },
      { lng: point[0], lat: point[1] },
    );
    if (distance < bestDistance) {
      bestDistance = distance;
      bestCumulative = route.cumulative[index] ?? 0;
    }
  }
  return bestCumulative;
}

/** 0–1 position of a waypoint along the route, matching the flyover progress. */
export function waypointProgressOnRoute(
  waypoint: HikeWaypoint,
  route: WaypointRoute | null,
): number {
  if (!route || !isFiniteNumber(route.totalMeters) || route.totalMeters <= 0) return 0;
  if (route.cumulative.length !== route.coordinates.length) return 0;

  const stored = waypoint.distanceFromStart;
  const distance =
    isFiniteNumber(stored) && stored > 0 ? stored : nearestRouteDistance(waypoint, route);
  return clamp(distance / route.totalMeters, 0, 1);
}

/** Every waypoint placed on the route, ordered by progress. */
export function buildWaypointPins(
  waypoints: HikeWaypoint[],
  route: WaypointRoute | null,
): WaypointPin[] {
  if (!route || waypoints.length === 0) return [];
  return waypoints
    .map((waypoint) => ({ waypoint, progress: waypointProgressOnRoute(waypoint, route) }))
    .sort((a, b) => a.progress - b.progress);
}

/** Labels are dropped once the pins would collide with each other. */
export function shouldShowWaypointLabels(count: number): boolean {
  return Number.isFinite(count) && count > 0 && count <= MAX_WAYPOINT_LABELS;
}

/** Fade in, hold, fade out with a small upward drift. */
export function waypointOverlayFrame(elapsedMs: number): WaypointOverlayFrame {
  if (!isFiniteNumber(elapsedMs) || elapsedMs < 0 || elapsedMs >= WAYPOINT_OVERLAY_MS) {
    return { visible: false, opacity: 0, offsetY: 0 };
  }
  if (elapsedMs < WAYPOINT_OVERLAY_FADE_IN_MS) {
    const t = elapsedMs / WAYPOINT_OVERLAY_FADE_IN_MS;
    return { visible: true, opacity: smoothstep(t), offsetY: 0 };
  }
  const fadeStart = WAYPOINT_OVERLAY_MS - WAYPOINT_OVERLAY_FADE_OUT_MS;
  if (elapsedMs <= fadeStart) return { visible: true, opacity: 1, offsetY: 0 };

  const fade = (elapsedMs - fadeStart) / WAYPOINT_OVERLAY_FADE_OUT_MS;
  return {
    visible: true,
    opacity: 1 - smoothstep(fade),
    offsetY: WAYPOINT_OVERLAY_DRIFT_PX * fade,
  };
}

/**
 * The waypoint the flyover head has just crossed, or null.
 *
 * The card is derived from `progress` alone, so it cannot flicker: a pin shows
 * for `WAYPOINT_OVERLAY_MS` of playback time, a later pin replaces it, and a
 * reset to 0 shows nothing until the head crosses a pin again.
 *
 * `durationMsPerProgress` is the wall-clock time of a full 0 → 1 sweep, so
 * playback speed scales the card exactly like the animation.
 */
export function waypointOverlayAtProgress(
  pins: WaypointPin[],
  progress: number,
  durationMsPerProgress: number,
): ActiveWaypointOverlay | null {
  if (pins.length === 0) return null;

  const clamped = clamp(isFiniteNumber(progress) ? progress : 0, 0, 1);
  let index = -1;
  for (let cursor = 0; cursor < pins.length; cursor += 1) {
    if (pins[cursor].progress <= clamped + 1e-9) index = cursor;
    else break;
  }
  if (index < 0) return null;

  const perProgress =
    isFiniteNumber(durationMsPerProgress) && durationMsPerProgress > 0
      ? durationMsPerProgress
      : WAYPOINT_OVERLAY_MS;
  const elapsedMs = (clamped - pins[index].progress) * perProgress;
  const frame = waypointOverlayFrame(elapsedMs);
  if (!frame.visible) return null;

  return { waypoint: pins[index].waypoint, index, frame, elapsedMs };
}
