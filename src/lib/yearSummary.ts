import type { ActivityRecord } from './activity';
import type { ActivityType } from './valhalla';

/**
 * Pure aggregation for the "Year in Sport" recap. No DOM or React so the maths
 * can be unit tested directly; the sheet and the share card both read the same
 * numbers.
 */

export const YEAR_MONTH_LABELS = [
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

/* -------------------------------------------------------------------------- */
/* Recap period                                                              */
/* -------------------------------------------------------------------------- */

export type RecapPeriodKind = 'year' | 'half' | 'quarter' | 'month';
export type RecapSubPeriodKind = Exclude<RecapPeriodKind, 'year'>;

/**
 * One recap window. `year` alone stays accepted everywhere (an old caller or a
 * saved row), so the period type is additive.
 */
export type RecapPeriod =
  | { kind: 'year'; year: number }
  | { kind: 'half'; year: number; half: 1 | 2 }
  | { kind: 'quarter'; year: number; quarter: 1 | 2 | 3 | 4 }
  | { kind: 'month'; year: number; month: number };

export type RecapPeriodInput = RecapPeriod | number;

export const RECAP_PERIOD_KINDS: readonly RecapPeriodKind[] = [
  'year',
  'half',
  'quarter',
  'month',
];

export const RECAP_PERIOD_KIND_LABELS: Record<RecapPeriodKind, string> = {
  year: 'Full Year',
  half: 'Half Year',
  quarter: 'Quarter',
  month: 'Bulanan',
};

/** Selectable sub-periods per mode (`1–12` for monthly). */
export const RECAP_SUB_PERIOD_OPTIONS: Record<RecapSubPeriodKind, readonly number[]> = {
  half: [1, 2],
  quarter: [1, 2, 3, 4],
  month: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
};

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Accepts a bare year or a full period and always returns a valid period. */
export function normalizeRecapPeriod(
  input: RecapPeriodInput | null | undefined,
  fallbackYear: number = new Date().getFullYear(),
): RecapPeriod {
  if (typeof input === 'number') {
    return { kind: 'year', year: clampInteger(input, 1970, 9999, fallbackYear) };
  }
  if (!input || typeof input !== 'object') return { kind: 'year', year: fallbackYear };

  const year = clampInteger(input.year, 1970, 9999, fallbackYear);
  switch (input.kind) {
    case 'half':
      return { kind: 'half', year, half: input.half === 2 ? 2 : 1 };
    case 'quarter':
      return { kind: 'quarter', year, quarter: clampInteger(input.quarter, 1, 4, 1) as 1 | 2 | 3 | 4 };
    case 'month':
      return { kind: 'month', year, month: clampInteger(input.month, 1, 12, 1) };
    default:
      return { kind: 'year', year };
  }
}

export function recapPeriodYear(input: RecapPeriodInput): number {
  return normalizeRecapPeriod(input).year;
}

/** 0-based inclusive month span of a period. */
export function recapPeriodMonthRange(input: RecapPeriodInput): { start: number; end: number } {
  const period = normalizeRecapPeriod(input);
  switch (period.kind) {
    case 'half':
      return period.half === 1 ? { start: 0, end: 5 } : { start: 6, end: 11 };
    case 'quarter': {
      const start = (period.quarter - 1) * 3;
      return { start, end: start + 2 };
    }
    case 'month':
      return { start: period.month - 1, end: period.month - 1 };
    default:
      return { start: 0, end: 11 };
  }
}

/** Stable React/export key: `2026`, `2026-H2`, `2026-Q4`, `2026-12`. */
export function recapPeriodKey(input: RecapPeriodInput): string {
  const period = normalizeRecapPeriod(input);
  switch (period.kind) {
    case 'half':
      return `${period.year}-H${period.half}`;
    case 'quarter':
      return `${period.year}-Q${period.quarter}`;
    case 'month':
      return `${period.year}-${String(period.month).padStart(2, '0')}`;
    default:
      return String(period.year);
  }
}

/**
 * `2026`, `H1 2026`, `Q4 2026`, `DES 2026`; the compact variant shortens the
 * year (`DES 26`) so a giant headline stays inside the frame.
 */
export function formatPeriodLabel(
  input: RecapPeriodInput,
  variant: 'full' | 'compact' = 'full',
): string {
  const period = normalizeRecapPeriod(input);
  const year = period.year;
  const shortYear = String(year).slice(-2);
  switch (period.kind) {
    case 'half':
      return `H${period.half} ${variant === 'compact' ? shortYear : year}`;
    case 'quarter':
      return `Q${period.quarter} ${variant === 'compact' ? shortYear : year}`;
    case 'month':
      return `${YEAR_MONTH_LABELS[period.month - 1].toUpperCase()} ${
        variant === 'compact' ? shortYear : year
      }`;
    default:
      return String(year);
  }
}

/** `H1` / `Q4` / `DES` — the short pill label. */
export function formatSubPeriodLabel(kind: RecapSubPeriodKind, value: number): string {
  if (kind === 'half') return `H${clampInteger(value, 1, 2, 1)}`;
  if (kind === 'quarter') return `Q${clampInteger(value, 1, 4, 1)}`;
  return YEAR_MONTH_LABELS[clampInteger(value, 1, 12, 1) - 1].toUpperCase();
}

/** Builds a valid period from a mode, a year and a raw sub-period index. */
export function makeRecapPeriod(
  kind: RecapPeriodKind,
  year: number,
  subPeriod = 1,
): RecapPeriod {
  const safeYear = clampInteger(year, 1970, 9999, new Date().getFullYear());
  switch (kind) {
    case 'half':
      return { kind: 'half', year: safeYear, half: clampInteger(subPeriod, 1, 2, 1) as 1 | 2 };
    case 'quarter':
      return {
        kind: 'quarter',
        year: safeYear,
        quarter: clampInteger(subPeriod, 1, 4, 1) as 1 | 2 | 3 | 4,
      };
    case 'month':
      return { kind: 'month', year: safeYear, month: clampInteger(subPeriod, 1, 12, 1) };
    default:
      return { kind: 'year', year: safeYear };
  }
}

/** Sub-period index of a 0-based month (`Mar` → H1/Q1/Mar). */
export function subPeriodOfMonth(monthIndex: number, kind: RecapSubPeriodKind): number {
  const month = clampInteger(monthIndex, 0, 11, 0);
  if (kind === 'half') return month < 6 ? 1 : 2;
  if (kind === 'quarter') return Math.floor(month / 3) + 1;
  return month + 1;
}

/** Sensible selection when a mode has no activity at all in the year. */
export function defaultSubPeriod(
  kind: RecapSubPeriodKind,
  year: number,
  now: Date = new Date(),
): number {
  if (kind === 'half') return 2;
  if (kind === 'quarter') return 4;
  return year === now.getFullYear() ? now.getMonth() + 1 : 12;
}

export type YearSportBreakdown = {
  sport: ActivityType;
  label: string;
  activitiesCount: number;
  distanceKm: number;
  elevationGainM: number;
  durationSeconds: number;
  /** Share of the year's distance (or of sessions when everything is flat). */
  percent: number;
};

export type YearMonthBar = {
  /** 0 = Januari … 11 = Desember. */
  monthIndex: number;
  label: string;
  distanceKm: number;
  elevationGainM: number;
  activitiesCount: number;
};

export type YearActivityHighlight = {
  id: string | number;
  title: string;
  dateIso: string;
  distanceKm: number;
  elevationGainM: number;
};

export type YearBestMonth = {
  monthIndex: number;
  label: string;
  distanceKm: number;
};

export type YearSummary = {
  year: number;
  /** Active recap window resolved from the input (`year` alone means full year). */
  period: RecapPeriod;
  /** `2026`, `H1 2026`, `Q4 2026` or `DES 2026`. */
  periodLabel: string;
  totalActivities: number;
  totalDistanceKm: number;
  totalElevationGainM: number;
  totalMovingTimeSec: number;
  activeDays: number;
  longestStreakDays: number;
  sportBreakdown: YearSportBreakdown[];
  topSport: YearSportBreakdown | null;
  monthlyBars: YearMonthBar[];
  records: {
    longestActivity: YearActivityHighlight | null;
    highestClimbActivity: YearActivityHighlight | null;
    bestMonth: YearBestMonth | null;
  };
};

const SPORT_META: Record<ActivityType, { label: string; color: string }> = {
  cycling: { label: 'Sepeda', color: '#A3E635' },
  run: { label: 'Lari', color: '#38BDF8' },
  walking: { label: 'Jalan', color: '#FBBF24' },
  hike: { label: 'Hike', color: '#FB7185' },
};

export function yearSportMeta(sport: ActivityType): { label: string; color: string } {
  return SPORT_META[sport] ?? SPORT_META.cycling;
}

function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function activityStamp(activity: ActivityRecord): number | null {
  const stamp = Date.parse(activity.createdAt);
  return Number.isFinite(stamp) ? stamp : null;
}

/** Local calendar ordinal (days since the epoch), DST-independent. */
function dayOrdinal(date: Date): number {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
}

/** Unique years with at least one recorded activity, newest first. */
export function getAvailableActivityYears(activities: ActivityRecord[]): number[] {
  const years = new Set<number>();
  for (const activity of activities) {
    if (activity.isPlannedRoute) continue;
    const stamp = activityStamp(activity);
    if (stamp === null) continue;
    years.add(new Date(stamp).getFullYear());
  }
  return Array.from(years).sort((a, b) => b - a);
}

function activityInPeriod(activity: ActivityRecord, period: RecapPeriod): boolean {
  if (!activity || activity.isPlannedRoute) return false;
  const stamp = activityStamp(activity);
  if (stamp === null) return false;
  const date = new Date(stamp);
  if (date.getFullYear() !== period.year) return false;
  const range = recapPeriodMonthRange(period);
  const month = date.getMonth();
  return month >= range.start && month <= range.end;
}

/** Recorded activities that fall inside the recap window, in source order. */
export function filterActivitiesByPeriod(
  activities: ActivityRecord[],
  period: RecapPeriodInput,
): ActivityRecord[] {
  const safePeriod = normalizeRecapPeriod(period);
  return activities.filter((activity) => activityInPeriod(activity, safePeriod));
}

/**
 * Sub-periods of `year` that hold at least one activity, ascending.
 * `kind: 'month'` answers `1…12`, `quarter` answers `1…4`, `half` answers `1…2`.
 */
export function getAvailableSubPeriods(
  activities: ActivityRecord[],
  year: number,
  kind: RecapSubPeriodKind,
): number[] {
  const found = new Set<number>();
  for (const activity of activities) {
    if (!activity || activity.isPlannedRoute) continue;
    const stamp = activityStamp(activity);
    if (stamp === null) continue;
    const date = new Date(stamp);
    if (date.getFullYear() !== year) continue;
    found.add(subPeriodOfMonth(date.getMonth(), kind));
  }
  return Array.from(found).sort((a, b) => a - b);
}

function emptyMonthlyBars(): YearMonthBar[] {
  return YEAR_MONTH_LABELS.map((label, monthIndex) => ({
    monthIndex,
    label,
    distanceKm: 0,
    elevationGainM: 0,
    activitiesCount: 0,
  }));
}

export function computeYearSummary(
  activities: ActivityRecord[],
  periodInput: RecapPeriodInput,
): YearSummary {
  const period = normalizeRecapPeriod(periodInput);
  const year = period.year;
  const range = recapPeriodMonthRange(period);
  const allMonthlyBars = emptyMonthlyBars();
  const sports = new Map<
    ActivityType,
    { activitiesCount: number; meters: number; elevationGain: number; durationSeconds: number }
  >();
  const activeDayOrdinals = new Set<number>();

  let totalActivities = 0;
  let totalMeters = 0;
  let totalElevationGain = 0;
  let totalMovingTimeSec = 0;

  let longestActivity: ActivityRecord | null = null;
  let highestClimbActivity: ActivityRecord | null = null;

  for (const activity of activities) {
    if (!activityInPeriod(activity, period)) continue;
    const stamp = activityStamp(activity);
    if (stamp === null) continue;
    const date = new Date(stamp);

    const meters = Number.isFinite(activity.distanceMeters) ? activity.distanceMeters : 0;
    const elevationGain = Number.isFinite(activity.elevationGain) ? activity.elevationGain : 0;
    const durationSeconds = Number.isFinite(activity.durationSeconds)
      ? activity.durationSeconds
      : 0;

    totalActivities += 1;
    totalMeters += meters;
    totalElevationGain += elevationGain;
    totalMovingTimeSec += durationSeconds;
    activeDayOrdinals.add(dayOrdinal(date));

    const bar = allMonthlyBars[date.getMonth()];
    bar.distanceKm += meters;
    bar.elevationGainM += elevationGain;
    bar.activitiesCount += 1;

    const sport = activity.activityType;
    const bucket = sports.get(sport) ?? {
      activitiesCount: 0,
      meters: 0,
      elevationGain: 0,
      durationSeconds: 0,
    };
    bucket.activitiesCount += 1;
    bucket.meters += meters;
    bucket.elevationGain += elevationGain;
    bucket.durationSeconds += durationSeconds;
    sports.set(sport, bucket);

    if (!longestActivity || meters > longestActivity.distanceMeters) longestActivity = activity;
    if (!highestClimbActivity || elevationGain > highestClimbActivity.elevationGain) {
      highestClimbActivity = activity;
    }
  }

  for (const bar of allMonthlyBars) {
    bar.distanceKm = roundTo(bar.distanceKm / 1000);
    bar.elevationGainM = Math.round(bar.elevationGainM);
  }
  const monthlyBars = allMonthlyBars.filter(
    (bar) => bar.monthIndex >= range.start && bar.monthIndex <= range.end,
  );

  const totalDistanceKm = roundTo(totalMeters / 1000);
  const useDistance = totalDistanceKm > 0;

  const sportBreakdown: YearSportBreakdown[] = Array.from(sports.entries())
    .map(([sport, bucket]) => {
      const distanceKm = roundTo(bucket.meters / 1000);
      const percent = useDistance
        ? roundTo((distanceKm / totalDistanceKm) * 100, 1)
        : totalActivities > 0
          ? roundTo((bucket.activitiesCount / totalActivities) * 100, 1)
          : 0;
      return {
        sport,
        label: yearSportMeta(sport).label,
        activitiesCount: bucket.activitiesCount,
        distanceKm,
        elevationGainM: Math.round(bucket.elevationGain),
        durationSeconds: Math.round(bucket.durationSeconds),
        percent,
      };
    })
    .sort(
      (a, b) =>
        b.distanceKm - a.distanceKm ||
        b.activitiesCount - a.activitiesCount ||
        a.label.localeCompare(b.label),
    );

  let bestBar: YearMonthBar | null = null;
  for (const bar of monthlyBars) {
    if (bar.distanceKm <= 0) continue;
    if (!bestBar || bar.distanceKm > bestBar.distanceKm) bestBar = bar;
  }

  return {
    year,
    period,
    periodLabel: formatPeriodLabel(period),
    totalActivities,
    totalDistanceKm,
    totalElevationGainM: Math.round(totalElevationGain),
    totalMovingTimeSec: Math.round(totalMovingTimeSec),
    activeDays: activeDayOrdinals.size,
    longestStreakDays: longestStreakOf(activeDayOrdinals),
    sportBreakdown,
    topSport: sportBreakdown[0] ?? null,
    monthlyBars,
    records: {
      longestActivity: toHighlight(longestActivity),
      highestClimbActivity: toHighlight(highestClimbActivity),
      bestMonth: bestBar
        ? {
            monthIndex: bestBar.monthIndex,
            label: bestBar.label,
            distanceKm: bestBar.distanceKm,
          }
        : null,
    },
  };
}

/** Longest run of consecutive active days within the year. */
function longestStreakOf(dayOrdinals: Set<number>): number {
  if (dayOrdinals.size === 0) return 0;
  const sorted = Array.from(dayOrdinals).sort((a, b) => a - b);
  let best = 1;
  let current = 1;
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index] === sorted[index - 1] + 1) {
      current += 1;
      if (current > best) best = current;
    } else {
      current = 1;
    }
  }
  return best;
}

function toHighlight(activity: ActivityRecord | null): YearActivityHighlight | null {
  if (!activity) return null;
  return {
    id: activity.id,
    title: activity.title,
    dateIso: activity.createdAt,
    distanceKm: roundTo((activity.distanceMeters || 0) / 1000),
    elevationGainM: Math.round(activity.elevationGain || 0),
  };
}

/** Indonesian thousands grouping with decimals only below 100 km. */
export function formatYearDistanceKm(km: number): string {
  const safe = Number.isFinite(km) ? km : 0;
  if (safe >= 1000) return Math.round(safe).toLocaleString('id-ID');
  return safe.toLocaleString('id-ID', {
    maximumFractionDigits: safe >= 100 ? 0 : 1,
  });
}

export function formatYearElevationM(meters: number): string {
  const safe = Number.isFinite(meters) ? meters : 0;
  return Math.round(safe).toLocaleString('id-ID');
}

/** Compact Indonesian duration: `128j 42m`, `42m` or `18d`. */
export function formatYearDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) return `${hours}j ${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}d`;
}

/** `12 Mar 2026` from an ISO timestamp, or a safe fallback. */
export function formatYearHighlightDate(iso: string): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return 'Tanggal tidak tersedia';
  return date.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}
