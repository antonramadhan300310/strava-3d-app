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

function emptyMonthlyBars(): YearMonthBar[] {
  return YEAR_MONTH_LABELS.map((label, monthIndex) => ({
    monthIndex,
    label,
    distanceKm: 0,
    elevationGainM: 0,
    activitiesCount: 0,
  }));
}

export function computeYearSummary(activities: ActivityRecord[], year: number): YearSummary {
  const monthlyBars = emptyMonthlyBars();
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
    if (activity.isPlannedRoute) continue;
    const stamp = activityStamp(activity);
    if (stamp === null) continue;
    const date = new Date(stamp);
    if (date.getFullYear() !== year) continue;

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

    const bar = monthlyBars[date.getMonth()];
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

  for (const bar of monthlyBars) {
    bar.distanceKm = roundTo(bar.distanceKm / 1000);
    bar.elevationGainM = Math.round(bar.elevationGainM);
  }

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
