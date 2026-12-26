import type { LngLatEle } from './polyline';
import { analyzeRouteGradient, type GradientSample } from './routeAnalysis';

/** A climb has to last this long, average this steep and gain this much. */
export const CLIMB_MIN_LENGTH_METERS = 350;
export const CLIMB_MIN_AVG_GRADE_PERCENT = 3;
export const CLIMB_MIN_ELEVATION_GAIN_METERS = 25;

/**
 * Flat or descending stretches shorter than this are folded back into the
 * climb, so a road that eases for 100 m does not split one hill in two.
 */
export const CLIMB_MAX_GAP_METERS = 150;

/** Samples at or above this grade belong to a climb body. */
export const CLIMB_BODY_MIN_GRADE_PERCENT = 2;

/** An upcoming climb is announced once the rider is this close to its foot. */
export const CLIMB_UPCOMING_METERS = 500;

export type ClimbCategory = 'HC' | 'Cat 1' | 'Cat 2' | 'Cat 3' | 'Cat 4' | 'Tanjakan';

export type ClimbCategoryMeta = {
  category: ClimbCategory;
  /** 5 (HC) down to 0 (generic rise); also the badge's visual weight. */
  tier: number;
  color: string;
};

/**
 * Badge colours run from rose (HC) to lime (Cat 3) so the list reads as a
 * difficulty ramp. `Tanjakan` keeps the neutral slate of a minor rise.
 */
export const CLIMB_CATEGORY_META: Record<ClimbCategory, ClimbCategoryMeta> = {
  HC: { category: 'HC', tier: 5, color: '#F43F5E' },
  'Cat 1': { category: 'Cat 1', tier: 4, color: '#FB923C' },
  'Cat 2': { category: 'Cat 2', tier: 3, color: '#FBBF24' },
  'Cat 3': { category: 'Cat 3', tier: 2, color: '#A3E635' },
  'Cat 4': { category: 'Cat 4', tier: 1, color: '#22D3EE' },
  Tanjakan: { category: 'Tanjakan', tier: 0, color: '#94A3B8' },
};

/**
 * Category by "km × %" score (length in km times average grade). Calibrated
 * against the classic climbs: 1,5 km @ 7 % scores 10,5 (Cat 4), 7 km @ 7 %
 * scores 49 (Cat 2), 15 km @ 7 % scores 105 (HC).
 */
export const CLIMB_CATEGORY_THRESHOLDS: { category: ClimbCategory; minScore: number }[] = [
  { category: 'HC', minScore: 100 },
  { category: 'Cat 1', minScore: 70 },
  { category: 'Cat 2', minScore: 45 },
  { category: 'Cat 3', minScore: 20 },
  { category: 'Cat 4', minScore: 10 },
  { category: 'Tanjakan', minScore: 0 },
];

export type ClimbSegment = {
  id: string;
  /** 1-based position of the climb along the route. */
  index: number;
  startDistanceM: number;
  endDistanceM: number;
  lengthM: number;
  startElevationM: number;
  endElevationM: number;
  /** Net ascent of the segment, so `avgGradePercent × lengthM / 100` holds. */
  elevationGainM: number;
  avgGradePercent: number;
  maxGradePercent: number;
  /** km × avg grade; drives the category. */
  score: number;
  category: ClimbCategory;
  tier: number;
  color: string;
};

export type LiveClimbState =
  | { status: 'none' }
  | { status: 'upcoming'; climb: ClimbSegment; distanceToStartM: number }
  | {
      status: 'active';
      climb: ClimbSegment;
      remainingDistanceM: number;
      remainingElevationM: number;
      progressRatio: number;
    };

export function climbCategoryFor(score: number): ClimbCategory {
  const value = Number.isFinite(score) ? score : 0;
  for (const entry of CLIMB_CATEGORY_THRESHOLDS) {
    if (value >= entry.minScore) return entry.category;
  }
  return 'Tanjakan';
}

/** Difficulty score of a climb: `lengthKm × avgGrade`. */
export function climbScore(lengthM: number, avgGradePercent: number): number {
  if (!(lengthM > 0) || !Number.isFinite(avgGradePercent)) return 0;
  return (lengthM / 1000) * Math.max(0, avgGradePercent);
}

function clamp(number: number, min: number, max: number): number {
  return Math.min(Math.max(number, min), max);
}

/**
 * Walks the 45 m gradient samples, folds any flat/descending dip shorter than
 * {@link CLIMB_MAX_GAP_METERS} back into the run, then keeps only the runs that
 * are long, steep and high enough to count as a climb.
 */
export function detectClimbsFromSamples(samples: readonly GradientSample[]): ClimbSegment[] {
  if (samples.length < 3) return [];

  // Interval i covers samples[i-1] → samples[i]; samples[i].grade is its grade.
  const uphill: boolean[] = samples.map((sample, index) => index > 0 && sample.grade >= CLIMB_BODY_MIN_GRADE_PERCENT);

  const groups: { startSample: number; endSample: number }[] = [];
  let cursor = 1;

  while (cursor < samples.length) {
    if (!uphill[cursor]) {
      cursor += 1;
      continue;
    }

    const startSample = cursor; // first interval's end → climb starts at startSample - 1
    let endSample = cursor;
    let probe = cursor + 1;

    while (probe < samples.length) {
      if (uphill[probe]) {
        endSample = probe;
        probe += 1;
        continue;
      }

      let gapEnd = probe;
      while (gapEnd < samples.length && !uphill[gapEnd]) gapEnd += 1;
      if (gapEnd >= samples.length) break;

      const gapMeters = samples[gapEnd].distanceMeters - samples[endSample].distanceMeters;
      if (gapMeters >= CLIMB_MAX_GAP_METERS) break;

      endSample = gapEnd;
      probe = gapEnd + 1;
    }

    groups.push({ startSample, endSample });
    cursor = endSample + 1;
  }

  const climbs: ClimbSegment[] = [];

  for (const group of groups) {
    const from = samples[group.startSample - 1];
    const to = samples[group.endSample];
    const lengthM = to.distanceMeters - from.distanceMeters;
    if (!(lengthM > 0)) continue;

    let maxGradePercent = 0;
    for (let i = group.startSample; i <= group.endSample; i += 1) {
      maxGradePercent = Math.max(maxGradePercent, samples[i].grade);
    }

    const elevationGainM = to.elevationMeters - from.elevationMeters;
    const avgGradePercent = (elevationGainM / lengthM) * 100;

    if (lengthM < CLIMB_MIN_LENGTH_METERS) continue;
    if (elevationGainM < CLIMB_MIN_ELEVATION_GAIN_METERS) continue;
    if (avgGradePercent < CLIMB_MIN_AVG_GRADE_PERCENT) continue;

    const score = climbScore(lengthM, avgGradePercent);
    const category = climbCategoryFor(score);
    const meta = CLIMB_CATEGORY_META[category];
    const index = climbs.length + 1;

    climbs.push({
      id: `climb-${index}`,
      index,
      startDistanceM: from.distanceMeters,
      endDistanceM: to.distanceMeters,
      lengthM,
      startElevationM: from.elevationMeters,
      endElevationM: to.elevationMeters,
      elevationGainM,
      avgGradePercent,
      maxGradePercent: clamp(maxGradePercent, 0, 100),
      score,
      category,
      tier: meta.tier,
      color: meta.color,
    });
  }

  return climbs;
}

/** Detects every significant climb of a `[lng, lat, ele]` polyline. */
export function detectClimbs(coordinates: readonly LngLatEle[]): ClimbSegment[] {
  if (coordinates.length < 2) return [];
  const analysis = analyzeRouteGradient([...coordinates]);
  return detectClimbsFromSamples(analysis.samples);
}

/**
 * Live ClimbPro state for a rider at `currentDistanceM` along the route.
 * Climbs must be ordered by `startDistanceM` (as `detectClimbs` returns them).
 */
export function getLiveClimbState(
  climbs: readonly ClimbSegment[],
  currentDistanceM: number,
): LiveClimbState {
  if (climbs.length === 0 || !Number.isFinite(currentDistanceM)) return { status: 'none' };
  const distance = Math.max(0, currentDistanceM);

  for (const climb of climbs) {
    if (distance >= climb.startDistanceM && distance < climb.endDistanceM) {
      const progressRatio = clamp((distance - climb.startDistanceM) / climb.lengthM, 0, 1);
      return {
        status: 'active',
        climb,
        remainingDistanceM: Math.max(0, climb.endDistanceM - distance),
        remainingElevationM: Math.max(0, climb.elevationGainM * (1 - progressRatio)),
        progressRatio,
      };
    }

    if (distance < climb.startDistanceM) {
      const distanceToStartM = climb.startDistanceM - distance;
      if (distanceToStartM <= CLIMB_UPCOMING_METERS) {
        return { status: 'upcoming', climb, distanceToStartM };
      }
      // Climbs are sorted, so every later one is even further away.
      return { status: 'none' };
    }
  }

  return { status: 'none' };
}

function decimal(value: number, digits: number): string {
  return value.toFixed(digits).replace('.', ',');
}

/** `KM 4,2 – 6,1` */
export function formatClimbKmRange(climb: ClimbSegment): string {
  return `KM ${decimal(climb.startDistanceM / 1000, 1)} – ${decimal(climb.endDistanceM / 1000, 1)}`;
}

/** `1,9 km`, or `420 m` for a short rise. */
export function formatClimbLength(climb: ClimbSegment): string {
  return climb.lengthM >= 1000 ? `${decimal(climb.lengthM / 1000, 1)} km` : `${Math.round(climb.lengthM)} m`;
}

/** `+135 m` */
export function formatClimbGain(climb: ClimbSegment): string {
  return `+${Math.round(Math.max(0, climb.elevationGainM))} m`;
}

/** `7,1% • Maks 12%` */
export function formatClimbGradient(climb: ClimbSegment): string {
  return `${decimal(Math.max(0, climb.avgGradePercent), 1)}% • Maks ${Math.round(Math.max(0, climb.maxGradePercent))}%`;
}

/** `7,1%` */
export function formatClimbAvgGrade(climb: ClimbSegment): string {
  return `${decimal(Math.max(0, climb.avgGradePercent), 1)}%`;
}

/** `1,9 km` above a kilometre, `320 m` below it. */
export function formatClimbRemainingDistance(meters: number): string {
  const value = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  return value >= 1000 ? `${decimal(value / 1000, 1)} km` : `${Math.round(value)} m`;
}

/** Gradient accent: rose ≥ 10 %, amber ≥ 6 %, lime below that. */
export function climbGradeColor(grade: number): string {
  if (!Number.isFinite(grade)) return CLIMB_CATEGORY_META.Tanjakan.color;
  if (grade >= 10) return '#FB7185';
  if (grade >= 6) return '#FBBF24';
  return '#A3E635';
}
