/**
 * Planning + geometry for the "Video Rekap Tahunan" (Year in Sport video).
 *
 * Everything here is DOM- and canvas-free: it turns the year's recorded
 * activities into the routes, milestones and cumulative counters the two
 * cinematic templates animate. The renderer, the preview canvas and the MP4
 * exporter all consume the same plan, and `scripts/year-video-plan.test.mjs`
 * imports the real file.
 *
 * Coordinates are normalised per route into the relative box `[-1, 1]`
 * (centred on the route, aspect ratio preserved), so a ride across a whole
 * province and a loop around a city block sit in the same cell without one
 * turning into a dot.
 */

import type { ActivityRecord } from './activity';
import type { ActivityType } from './valhalla';

/** Heaviest polyline the renderer receives; 30 fps stays light in a WebView. */
export const YEAR_VIDEO_MAX_ROUTE_POINTS = 72;
/** Milestones worth a title card; more than this and the clip gets noisy. */
export const YEAR_VIDEO_MILESTONE_MAX = 5;
/** A second ride this close to the longest one is still a "big day". */
const BIG_DAY_RATIO = 0.75;

export const YEAR_VIDEO_MONTHS_UPPER = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MEI',
  'JUN',
  'JUL',
  'AGU',
  'SEP',
  'OKT',
  'NOV',
  'DES',
] as const;

/** Relative route space: `x` east, `y` north, both inside `[-1, 1]`. */
export type YearVideoPoint = { x: number; y: number };

export type YearVideoRoute = {
  id: string;
  /** Chronological position in the year, 0-based. */
  index: number;
  title: string;
  activityType: ActivityType;
  dateIso: string;
  /** 0 = Januari … 11 = Desember. */
  monthIndex: number;
  monthLabel: string;
  /** `30 AGU`, already uppercase for the editorial corner. */
  dayLabel: string;
  /** `30 AGU, 30,0 KM`. */
  label: string;
  distanceKm: number;
  elevationGainM: number;
  durationSeconds: number;
  points: YearVideoPoint[];
};

export type YearVideoMilestoneKind = 'longest' | 'climb' | 'big' | 'first';

export type YearVideoMilestone = {
  id: string;
  kind: YearVideoMilestoneKind;
  routeIndex: number;
  title: string;
  label: string;
  distanceKm: number;
  elevationGainM: number;
};

export type YearVideoCumulativePoint = {
  index: number;
  monthLabel: string;
  cumulativeKm: number;
  cumulativeActivities: number;
  cumulativeHours: number;
  cumulativeElevationM: number;
};

export type YearVideoTotals = {
  distanceKm: number;
  activities: number;
  hours: number;
  elevationM: number;
};

export type YearVideoPlan = {
  year: number;
  routes: YearVideoRoute[];
  longestRouteId: string | null;
  /** Chronological index of the longest route; -1 when the year is empty. */
  longestRouteIndex: number;
  milestones: YearVideoMilestone[];
  cumulative: YearVideoCumulativePoint[];
  totals: YearVideoTotals;
};

function round(value: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `30,0` / `1.240,5` — Indonesian decimal comma, one decimal below 100 km. */
export function formatYearVideoKm(km: number): string {
  const safe = finiteOrNull(km) ?? 0;
  return safe.toLocaleString('id-ID', {
    minimumFractionDigits: safe >= 100 ? 0 : 1,
    maximumFractionDigits: safe >= 100 ? 0 : 1,
  });
}

export function formatYearVideoDayLabel(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  return `${day} ${YEAR_VIDEO_MONTHS_UPPER[date.getMonth()]}`;
}

/** `30 AGU, 30,0 KM` — the mileage tag under a mini route and a milestone. */
export function formatYearVideoRouteLabel(date: Date, distanceKm: number): string {
  return `${formatYearVideoDayLabel(date)}, ${formatYearVideoKm(distanceKm)} KM`;
}

function haversineMeters(a: [number, number], b: [number, number]): number {
  const radius = 6_371_000;
  const toRad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toRad;
  const dLng = (b[0] - a[0]) * toRad;
  const lat1 = a[1] * toRad;
  const lat2 = b[1] * toRad;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Evenly spaced index sample that always keeps both ends of the polyline. */
export function downsampleRouteCoordinates(
  coordinates: readonly (readonly number[])[],
  maxPoints: number = YEAR_VIDEO_MAX_ROUTE_POINTS,
): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  for (const coordinate of coordinates) {
    const lng = Number(coordinate[0]);
    const lat = Number(coordinate[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    points.push([lng, lat]);
  }
  if (points.length <= maxPoints) return points;

  const limit = Math.max(2, Math.floor(maxPoints));
  const step = (points.length - 1) / (limit - 1);
  const sampled: Array<[number, number]> = [];
  for (let index = 0; index < limit; index += 1) {
    const source = points[Math.round(index * step)];
    if (!source) continue;
    const previous = sampled[sampled.length - 1];
    if (previous && previous[0] === source[0] && previous[1] === source[1]) continue;
    sampled.push(source);
  }
  const last = points[points.length - 1];
  const tail = sampled[sampled.length - 1];
  if (!tail || tail[0] !== last[0] || tail[1] !== last[1]) sampled.push(last);
  return sampled;
}

/**
 * Centres the polyline and scales it by one shared factor so the wider axis
 * spans exactly `[-1, 1]`; a flat straight line or a single point stays inside
 * the box instead of producing a `NaN`.
 */
export function normalizeRouteToUnitBox(
  points: readonly (readonly number[])[],
): YearVideoPoint[] {
  if (points.length === 0) return [];

  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const point of points) {
    const lng = Number(point[0]);
    const lat = Number(point[1]);
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  const centerLng = (minLng + maxLng) / 2;
  const centerLat = (minLat + maxLat) / 2;
  const cosLat = Math.cos((centerLat * Math.PI) / 180) || 1;

  const local = points.map((point) => {
    const x = (Number(point[0]) - centerLng) * cosLat;
    const y = Number(point[1]) - centerLat;
    return { x, y };
  });

  let span = 0;
  for (const point of local) span = Math.max(span, Math.abs(point.x), Math.abs(point.y));
  if (!Number.isFinite(span) || span <= 1e-12) {
    return points.map(() => ({ x: 0, y: 0 }));
  }
  return local.map((point) => ({ x: point.x / span, y: point.y / span }));
}

function coordinatesDistanceKm(points: ReadonlyArray<readonly number[]>): number {
  let meters = 0;
  for (let index = 1; index < points.length; index += 1) {
    meters += haversineMeters(
      [Number(points[index - 1][0]), Number(points[index - 1][1])],
      [Number(points[index][0]), Number(points[index][1])],
    );
  }
  return meters / 1000;
}

type Candidate = {
  activity: ActivityRecord;
  date: Date;
  distanceKm: number;
};

function collectCandidates(activities: ActivityRecord[], year: number): Candidate[] {
  const candidates: Candidate[] = [];
  for (const activity of activities) {
    if (!activity || activity.isPlannedRoute) continue;
    if (!Array.isArray(activity.coordinates) || activity.coordinates.length < 2) continue;
    const stamp = Date.parse(activity.createdAt);
    if (!Number.isFinite(stamp)) continue;
    const date = new Date(stamp);
    if (date.getFullYear() !== year) continue;

    const recorded = finiteOrNull(activity.distanceMeters) ?? 0;
    const distanceKm = recorded > 0 ? recorded / 1000 : coordinatesDistanceKm(activity.coordinates);
    candidates.push({ activity, date, distanceKm: round(Math.max(0, distanceKm), 3) });
  }
  candidates.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      String(a.activity.id).localeCompare(String(b.activity.id)),
  );
  return candidates;
}

function toRoute(candidate: Candidate, index: number): YearVideoRoute {
  const { activity, date, distanceKm } = candidate;
  const dayLabel = formatYearVideoDayLabel(date);
  return {
    id: String(activity.id),
    index,
    title: activity.title,
    activityType: activity.activityType,
    dateIso: activity.createdAt,
    monthIndex: date.getMonth(),
    monthLabel: YEAR_VIDEO_MONTHS_UPPER[date.getMonth()],
    dayLabel,
    label: formatYearVideoRouteLabel(date, distanceKm),
    distanceKm,
    elevationGainM: Math.max(0, round(finiteOrNull(activity.elevationGain) ?? 0, 0)),
    durationSeconds: Math.max(0, finiteOrNull(activity.durationSeconds) ?? 0),
    points: normalizeRouteToUnitBox(downsampleRouteCoordinates(activity.coordinates)),
  };
}

function milestoneOf(route: YearVideoRoute, kind: YearVideoMilestoneKind): YearVideoMilestone {
  return {
    id: `${route.id}:${kind}`,
    kind,
    routeIndex: route.index,
    title: route.title,
    label: route.label,
    distanceKm: route.distanceKm,
    elevationGainM: route.elevationGainM,
  };
}

/**
 * Priority order matters: when one ride is both the first of the year and the
 * longest, it is announced as the longest (the stronger story) and the list
 * never repeats the same route.
 */
function detectMilestones(routes: YearVideoRoute[], longestIndex: number): YearVideoMilestone[] {
  if (routes.length === 0) return [];

  const candidates: YearVideoMilestone[] = [];
  if (longestIndex >= 0) candidates.push(milestoneOf(routes[longestIndex], 'longest'));

  let climbIndex = -1;
  for (const route of routes) {
    if (route.elevationGainM <= 0) continue;
    if (climbIndex < 0 || route.elevationGainM > routes[climbIndex].elevationGainM) {
      climbIndex = route.index;
    }
  }
  if (climbIndex >= 0) candidates.push(milestoneOf(routes[climbIndex], 'climb'));

  const longestKm = longestIndex >= 0 ? routes[longestIndex].distanceKm : 0;
  let bigIndex = -1;
  if (longestKm > 0) {
    for (const route of routes) {
      if (route.index === longestIndex) continue;
      if (route.distanceKm < longestKm * BIG_DAY_RATIO) continue;
      if (bigIndex < 0 || route.distanceKm > routes[bigIndex].distanceKm) bigIndex = route.index;
    }
  }
  if (bigIndex >= 0) candidates.push(milestoneOf(routes[bigIndex], 'big'));

  candidates.push(milestoneOf(routes[0], 'first'));

  const seen = new Set<number>();
  const milestones: YearVideoMilestone[] = [];
  for (const milestone of candidates) {
    if (seen.has(milestone.routeIndex)) continue;
    seen.add(milestone.routeIndex);
    milestones.push(milestone);
    if (milestones.length >= YEAR_VIDEO_MILESTONE_MAX) break;
  }
  return milestones.sort((a, b) => a.routeIndex - b.routeIndex);
}

export function buildYearVideoPlan(activities: ActivityRecord[], year: number): YearVideoPlan {
  const candidates = collectCandidates(activities, year);
  const routes = candidates.map((candidate, index) => toRoute(candidate, index));

  let longestRouteIndex = -1;
  for (const route of routes) {
    if (longestRouteIndex < 0 || route.distanceKm > routes[longestRouteIndex].distanceKm) {
      longestRouteIndex = route.index;
    }
  }

  const cumulative: YearVideoCumulativePoint[] = [];
  let km = 0;
  let hours = 0;
  let elevation = 0;
  for (const route of routes) {
    km += route.distanceKm;
    hours += route.durationSeconds / 3600;
    elevation += route.elevationGainM;
    cumulative.push({
      index: route.index,
      monthLabel: route.monthLabel,
      cumulativeKm: round(km, 1),
      cumulativeActivities: route.index + 1,
      cumulativeHours: round(hours, 2),
      cumulativeElevationM: Math.round(elevation),
    });
  }

  return {
    year,
    routes,
    longestRouteId: longestRouteIndex >= 0 ? routes[longestRouteIndex].id : null,
    longestRouteIndex,
    milestones: detectMilestones(routes, longestRouteIndex),
    cumulative,
    totals: {
      distanceKm: round(km, 1),
      activities: routes.length,
      hours: round(hours, 2),
      elevationM: Math.round(elevation),
    },
  };
}

/** Evenly sampled routes that fit the grid cells; the longest is always kept. */
export function selectYearVideoGridRoutes(
  plan: YearVideoPlan,
  maxCells: number,
): YearVideoRoute[] {
  const limit = Math.max(1, Math.floor(maxCells));
  const routes = plan.routes;
  if (routes.length === 0) return [];
  if (routes.length <= limit) return routes.slice();

  const picked = new Map<number, YearVideoRoute>();
  const step = (routes.length - 1) / Math.max(1, limit - 1);
  for (let index = 0; index < limit; index += 1) {
    const route = routes[Math.round(index * step)];
    picked.set(route.index, route);
  }
  if (plan.longestRouteIndex >= 0) {
    picked.set(plan.longestRouteIndex, routes[plan.longestRouteIndex]);
  }

  const sorted = Array.from(picked.values()).sort((a, b) => a.index - b.index);
  const longest = plan.longestRouteIndex >= 0 ? routes[plan.longestRouteIndex] : null;
  if (sorted.length > limit) {
    // The longest ride must survive the cap even when its index is the last one.
    const kept = sorted.slice(0, limit);
    if (longest && !kept.some((route) => route.index === longest.index)) {
      kept[kept.length - 1] = longest;
      kept.sort((a, b) => a.index - b.index);
    }
    return kept;
  }
  return sorted;
}

export type YearVideoRouteProgress = {
  /** Route being drawn right now; -1 for an empty plan. */
  index: number;
  /** 0 → 1 through that route's slot. */
  fraction: number;
  route: YearVideoRoute | null;
};

/** Maps a 0 → 1 clip progress onto the chronological route list. */
export function yearVideoRouteAtProgress(
  plan: YearVideoPlan,
  progress: number,
): YearVideoRouteProgress {
  const total = plan.routes.length;
  if (total === 0) return { index: -1, fraction: 0, route: null };
  const clamped = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  const scaled = clamped * total;
  const index = Math.min(total - 1, Math.floor(scaled));
  return {
    index,
    fraction: Math.min(1, Math.max(0, scaled - index)),
    route: plan.routes[index],
  };
}

/** Counters for the editorial bottom block, interpolated between routes. */
export function interpolateYearVideoCumulative(
  plan: YearVideoPlan,
  progress: number,
): YearVideoCumulativePoint | null {
  const total = plan.cumulative.length;
  if (total === 0) return null;
  const clamped = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  const scaled = clamped * total;
  const index = Math.min(total - 1, Math.floor(scaled));
  const fraction = Math.min(1, Math.max(0, scaled - index));
  const current = plan.cumulative[index];
  const previous = index > 0 ? plan.cumulative[index - 1] : null;
  const lerp = (from: number, to: number) => round(from + (to - from) * fraction, 2);
  return {
    index,
    monthLabel: current.monthLabel,
    cumulativeKm: lerp(previous?.cumulativeKm ?? 0, current.cumulativeKm),
    cumulativeActivities: lerp(previous?.cumulativeActivities ?? 0, current.cumulativeActivities),
    cumulativeHours: lerp(previous?.cumulativeHours ?? 0, current.cumulativeHours),
    cumulativeElevationM: Math.round(
      lerp(previous?.cumulativeElevationM ?? 0, current.cumulativeElevationM),
    ),
  };
}
