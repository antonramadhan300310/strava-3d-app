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
import {
  filterActivitiesByPeriod,
  formatPeriodLabel,
  normalizeRecapPeriod,
  type RecapPeriod,
  type RecapPeriodInput,
} from './yearSummary';

/**
 * Heaviest polyline the renderer receives. 140 vertices keep the smooth
 * `quadraticCurveTo` pass in the editorial template truthful while 30 fps stays
 * light in a WebView.
 */
export const YEAR_VIDEO_MAX_ROUTE_POINTS = 140;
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

/** Title-case month names for the editorial header (`22 Nov`). */
export const YEAR_VIDEO_MONTHS_TITLE = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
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
  /** `30 Agu`, title-case for the editorial milestone row. */
  dayTitle: string;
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
  /** Recap window this plan covers (`year` alone expands to a full year). */
  period: RecapPeriod;
  /** `2026`, `H1 2026`, `Q4 2026` or `DES 2026`. */
  periodLabel: string;
  /** `2026`, `H1 26`, `Q4 26` or `DES 26` — fits the giant Route Grid headline. */
  compactPeriodLabel: string;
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

/** `22 Nov` — title-case day used by the editorial milestone row. */
export function formatYearVideoDayTitle(date: Date): string {
  return `${date.getDate()} ${YEAR_VIDEO_MONTHS_TITLE[date.getMonth()]}`;
}

/** `30 AGU, 30,0 KM` — the mileage tag under a mini route and a milestone. */
export function formatYearVideoRouteLabel(date: Date, distanceKm: number): string {
  return `${formatYearVideoDayLabel(date)}, ${formatYearVideoKm(distanceKm)} KM`;
}

function isoDayOfMonth(iso: string): number | null {
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return null;
  return new Date(stamp).getDate();
}

/**
 * `03 DES` → `27 DES` — the Editorial Journey top-right indicator for a monthly
 * recap. The day advances with the clip, interpolating between the first and
 * last ride of the month (or across the whole month when the window is empty),
 * so the corner reads as a running clock instead of a static month name.
 * Returns `null` for the longer periods, which keep the month name there.
 */
export function formatEditorialRunningDate(
  plan: YearVideoPlan,
  progress: number,
): string | null {
  if (plan.period.kind !== 'month') return null;
  const monthIndex = plan.period.month - 1;
  const daysInMonth = new Date(plan.period.year, plan.period.month, 0).getDate();
  const clamped = clamp01(progress);

  const firstDay = plan.routes.length > 0 ? isoDayOfMonth(plan.routes[0].dateIso) : null;
  const lastDay =
    plan.routes.length > 0 ? isoDayOfMonth(plan.routes[plan.routes.length - 1].dateIso) : null;

  const day =
    firstDay !== null && lastDay !== null
      ? Math.round(firstDay + (lastDay - firstDay) * clamped)
      : Math.round(1 + (daysInMonth - 1) * clamped);
  const safeDay = Math.min(daysInMonth, Math.max(1, day));
  return `${String(safeDay).padStart(2, '0')} ${YEAR_VIDEO_MONTHS_UPPER[monthIndex]}`;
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
    dayTitle: formatYearVideoDayTitle(date),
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

export function buildYearVideoPlan(
  activities: ActivityRecord[],
  periodInput: RecapPeriodInput,
): YearVideoPlan {
  const period = normalizeRecapPeriod(periodInput);
  const candidates = collectCandidates(filterActivitiesByPeriod(activities, period), period.year);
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
    year: period.year,
    period,
    periodLabel: formatPeriodLabel(period),
    compactPeriodLabel: formatPeriodLabel(period, 'compact'),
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

/* -------------------------------------------------------------------------- */
/* Editorial Journey depth model                                              */
/* -------------------------------------------------------------------------- */

/** Share of the clip that lays the routes down before the finale zoom-out. */
export const EDITORIAL_GATHER_END = 0.75;
/** Editorial clip bounds; a long year stretches the clip, a short one stays punchy. */
export const EDITORIAL_MIN_DURATION_SEC = 12;
export const EDITORIAL_MAX_DURATION_SEC = 60;
const EDITORIAL_SECONDS_PER_ROUTE = 0.85;
const EDITORIAL_FINALE_SECONDS = 4;
/** Peak slow-motion factor around a milestone route. */
export const EDITORIAL_MILESTONE_SLOWMO = 2.2;
/** Half-width of the slow-motion bump, measured in route slots. */
const EDITORIAL_MILESTONE_RADIUS = 0.9;
/** Ease-out settling the cursor onto the last route before the finale. */
const EDITORIAL_JOURNEY_EASE_POWER = 1.35;
const JOURNEY_INTEGRAL_SAMPLES = 256;

/**
 * Clip length for the editorial template: ~0.85 s per route plus a fixed 4 s
 * finale, floored at 12 s and capped at 60 s.
 */
export function computeEditorialDurationSec(routeCount: number): number {
  const count = Number.isFinite(routeCount) ? Math.max(0, Math.floor(routeCount)) : 0;
  const raw =
    Math.round((count * EDITORIAL_SECONDS_PER_ROUTE + EDITORIAL_FINALE_SECONDS) * 10) / 10;
  return Math.min(EDITORIAL_MAX_DURATION_SEC, Math.max(EDITORIAL_MIN_DURATION_SEC, raw));
}

/**
 * Cinematic time-remapping for the journey phase (`0 → 1`, before the finale).
 *
 * The linear progress is inverted through a speed profile that peaks at
 * `EDITORIAL_MILESTONE_SLOWMO` around every milestone route, so equal progress
 * steps advance the cursor ~2.2× slower there and the camera dwells while a
 * milestone title is on screen. The profile also eases out at the end so the
 * camera settles onto the last route instead of snapping into the finale.
 * Always non-decreasing and pinned to `0` and `routeCount - 1`.
 */
export function mapJourneyProgress(
  linearProgress: number,
  routeCount: number,
  milestoneIndices: readonly number[] = [],
): number {
  const count = Number.isFinite(routeCount) ? Math.floor(routeCount) : 0;
  if (count <= 1) return 0;
  const span = count - 1;
  const p = clamp01(linearProgress);
  const eased = 1 - (1 - p) ** EDITORIAL_JOURNEY_EASE_POWER;

  const marks: number[] = [];
  for (const raw of milestoneIndices) {
    if (!Number.isFinite(raw)) continue;
    const mark = Math.min(span, Math.max(0, raw));
    if (!marks.includes(mark)) marks.push(mark);
  }

  // Progress consumed per cursor unit: peaking at EDITORIAL_MILESTONE_SLOWMO
  // around a milestone, so the inverted mapping slows the cursor there.
  const speedAt = (cursor: number): number => {
    let weight = 0;
    for (const mark of marks) {
      const distance = Math.abs(cursor - mark);
      if (distance >= EDITORIAL_MILESTONE_RADIUS) continue;
      const falloff = 1 - distance / EDITORIAL_MILESTONE_RADIUS;
      weight = Math.max(weight, falloff * falloff);
    }
    return 1 + (EDITORIAL_MILESTONE_SLOWMO - 1) * weight;
  };

  const step = span / JOURNEY_INTEGRAL_SAMPLES;
  const cumulative = new Float64Array(JOURNEY_INTEGRAL_SAMPLES + 1);
  for (let index = 1; index <= JOURNEY_INTEGRAL_SAMPLES; index += 1) {
    const from = speedAt((index - 1) * step);
    const to = speedAt(index * step);
    cumulative[index] = cumulative[index - 1] + ((from + to) / 2) * step;
  }
  const total = cumulative[JOURNEY_INTEGRAL_SAMPLES];
  if (!(total > 0)) return eased * span;

  // Invert the cumulative distance: equal progress steps advance less cursor
  // wherever the speed profile is slow.
  const target = eased * total;
  let low = 0;
  let high = JOURNEY_INTEGRAL_SAMPLES;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cumulative[mid] < target) low = mid + 1;
    else high = mid;
  }
  const upper = Math.max(1, low);
  const lower = upper - 1;
  const segment = cumulative[upper] - cumulative[lower];
  const local = segment > 0 ? clamp01((target - cumulative[lower]) / segment) : 0;
  const cursor = ((lower + local) / JOURNEY_INTEGRAL_SAMPLES) * span;
  return Math.min(span, Math.max(0, cursor));
}

/** Milestone route indices in chronological order, ready for `mapJourneyProgress`. */
export function milestoneRouteIndices(plan: YearVideoPlan): number[] {
  return plan.milestones.map((milestone) => milestone.routeIndex);
}

/**
 * Route-slot cursor for the depth web: `0` at the first route, `routeCount`
 * just past the last one. It stretches the `0 → routeCount - 1` journey position
 * back over full slots so the final route still gets its own airtime.
 */
export function editorialSlotCursor(plan: YearVideoPlan, journeyProgress: number): number {
  const count = plan.routes.length;
  if (count <= 1) return 0;
  const journey = mapJourneyProgress(journeyProgress, count, milestoneRouteIndices(plan));
  return (journey / (count - 1)) * count;
}

/**
 * Progressive drawing amount (`0 → 1`) of one route: the route under the cursor
 * inks itself from its first point to its last, a finished route stays fully
 * drawn and an upcoming one is still blank. Because the slot cursor advances
 * continuously, route `i` reaches `1` exactly when route `i + 1` starts at `0`,
 * so the hand-off between two routes never leaves an empty frame.
 */
export function editorialRouteReveal(cursor: number, routeIndex: number): number {
  if (!Number.isFinite(cursor) || !Number.isFinite(routeIndex)) return 0;
  return clamp01(cursor - routeIndex);
}

/** Most recent routes kept in the pseudo-depth web; older ones fall away. */
export const EDITORIAL_STACK_MAX = 40;
/** Depth of the camera plane; `1` is sharp, `> 1` is behind, `< 1` has passed. */
export const EDITORIAL_CAMERA_DEPTH = 1;
/** Farthest depth a not-yet-active route recedes to (the back of the web). */
export const EDITORIAL_FAR_DEPTH = 2.8;
/** Closest depth a passed route reaches before it is off-frame and invisible. */
export const EDITORIAL_NEAR_DEPTH = 0.16;

const EDITORIAL_HORIZON_RATIO = 0.22;
const EDITORIAL_CAMERA_PULLBACK = 0.18;
const EDITORIAL_SETTLE_DEPTH = 3.6;
const EDITORIAL_SETTLE_STEP = 0.5;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function smoothstep01(edge0: number, edge1: number, value: number): number {
  if (edge1 <= edge0) return value >= edge1 ? 1 : 0;
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function mix(from: number, to: number, amount: number): number {
  return from + (to - from) * amount;
}

/**
 * One route of the 3D web. `depth` is the virtual Z fed to the renderer so the
 * editor can read the perspective the same way the canvas does.
 */
export type YearVideoEditorialFrame = {
  index: number;
  /** Virtual Z: `1` at the camera plane, `> 1` behind it, `< 1` flown past. */
  depth: number;
  /** Radius multiplier: `1 / depth` on the camera plane, pulled back in the finale. */
  scale: number;
  /** Global alpha; the far web sits at 0.28–0.42, the active route at 1. */
  opacity: number;
  /** Vertical horizon offset in route-radius units (positive = down). */
  horizon: number;
  /** Vertical squash for the finale tilt (`1` = no tilt). */
  flatten: number;
  /** The route being laid down right now. */
  active: boolean;
  /** A route that already flew past the camera. */
  passed: boolean;
};

/** Perspective projection for one depth: scale, plus the horizon drift. */
export function editorialPerspective(depth: number): {
  depth: number;
  scale: number;
  horizon: number;
} {
  const safe = Math.min(
    EDITORIAL_FAR_DEPTH,
    Math.max(EDITORIAL_NEAR_DEPTH, Number.isFinite(depth) ? depth : EDITORIAL_CAMERA_DEPTH),
  );
  const scale = 1 / safe;
  const horizon = scale === 1 ? 0 : -(1 - scale) * EDITORIAL_HORIZON_RATIO;
  return { depth: safe, scale, horizon };
}

/**
 * Builds the Z-depth web for a 0 → 1 clip progress.
 *
 * Gather (0 → 75 %): every route moves toward the camera. Upcoming routes wait
 * small and faint at the back, the active one eases from `1.65` onto the camera
 * plane while it sharpens, and a route that just finished keeps accelerating
 * past the camera (`depth < 1`, big + blurred) until it leaves the frame.
 * Finale (75 → 100 %): the whole stack settles into a tidy, slightly tilted
 * depth web while the camera pulls back; the renderer then redraws the longest
 * route on top.
 */
export function buildEditorialFrames(
  plan: YearVideoPlan,
  progress: number,
): YearVideoEditorialFrame[] {
  const count = plan.routes.length;
  if (count === 0) return [];

  const p = clamp01(progress);
  const gather = clamp01(p / EDITORIAL_GATHER_END);
  const finale = clamp01((p - EDITORIAL_GATHER_END) / (1 - EDITORIAL_GATHER_END));
  const cursor = editorialSlotCursor(plan, gather);
  const settle = smoothstep01(0, 0.32, finale);
  const pullBack = 1 - EDITORIAL_CAMERA_PULLBACK * smoothstep01(0, 1, finale);
  const flatten = 1 - 0.14 * smoothstep01(0, 1, finale);

  const first = Math.max(0, count - EDITORIAL_STACK_MAX);
  const frames: YearVideoEditorialFrame[] = [];
  for (let index = first; index < count; index += 1) {
    // Distance in slots between the playback cursor and this route.
    const phase = cursor - index;
    let depth: number;
    let opacity: number;
    let active = false;
    let passed = false;

    if (phase < 0) {
      // Waiting at the back of the web, receding further the later it is due.
      const ahead = Math.min(1, -phase / 2);
      depth = 1.25 + 1.55 * ahead;
      opacity = 0.42 - 0.2 * ahead;
    } else if (phase < 1) {
      // On the camera plane (z ≈ 1) and sharpening as it is laid down.
      const approach = 1 - phase;
      depth = EDITORIAL_CAMERA_DEPTH + 0.25 * approach;
      opacity = 0.4 + 0.6 * smoothstep01(0, 0.6, phase);
      active = true;
    } else {
      // Just passed: zoom past the camera, thin out and blur away.
      const elapsed = phase - 1;
      depth = Math.max(EDITORIAL_NEAR_DEPTH, EDITORIAL_CAMERA_DEPTH - 0.62 * elapsed);
      opacity = Math.max(0, 1 - elapsed / 1.5);
      passed = true;
    }

    const deep = count - 1 - index;
    const settledDepth =
      EDITORIAL_CAMERA_DEPTH + Math.min(EDITORIAL_SETTLE_DEPTH, deep * EDITORIAL_SETTLE_STEP);
    const settledOpacity = deep === 0 ? 0.9 : Math.min(0.42, Math.max(0.28, 0.42 - deep * 0.005));

    const perspective = editorialPerspective(mix(depth, settledDepth, settle));
    frames.push({
      index,
      depth: perspective.depth,
      scale: perspective.scale * pullBack,
      opacity: clamp01(mix(opacity, settledOpacity, settle)),
      horizon: perspective.horizon,
      flatten,
      active: active && settle < 0.02,
      passed: passed && settle < 0.02,
    });
  }
  return frames;
}
