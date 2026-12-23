/**
 * Time mapping for the HUD sticker video (Fase 1).
 *
 * The sticker renders at most `HUD_MAX_TRIM_SECONDS` of the activity, so it
 * needs two pure conversions: activity seconds → route progress (to place the
 * moving head and the live stats), and a trim window that is always valid
 * (`0 <= start < end <= total`, 3 s minimum, 30 s hard cap).
 *
 * DOM-free and canvas-free on purpose: the exporter and the preview canvas
 * share these numbers, and `scripts/hud-video.test.mjs` imports the real file.
 */

import type { FlyoverTrackStats } from './flyoverStats';

/** Hard cap for one HUD sticker clip, in seconds. */
export const HUD_MAX_TRIM_SECONDS = 30;
/** Shortest clip worth exporting; a shorter activity keeps its full length. */
export const HUD_MIN_TRIM_SECONDS = 3;

export type HudTrimWindow = {
  startSec: number;
  endSec: number;
  durationSeconds: number;
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * Normalises a trim window against the activity length.
 *
 * - `0 <= startSec < endSec <= totalSec`
 * - at least `min(3, totalSec)` seconds long
 * - at most `min(maxDuration, totalSec)` seconds long, so the 30 s cap is strict
 */
export function clampHudTrimWindow(
  startSec: number,
  endSec: number,
  totalSec: number,
  maxDuration: number = HUD_MAX_TRIM_SECONDS,
): HudTrimWindow {
  const total = Math.max(0, finiteOrNull(totalSec) ?? 0);
  if (total <= 0) return { startSec: 0, endSec: 0, durationSeconds: 0 };

  const requestedMax = Math.max(0, finiteOrNull(maxDuration) ?? HUD_MAX_TRIM_SECONDS);
  const maxWindow = Math.min(requestedMax > 0 ? requestedMax : HUD_MAX_TRIM_SECONDS, total);
  const minWindow = Math.min(HUD_MIN_TRIM_SECONDS, total);

  let start = clamp(finiteOrNull(startSec) ?? 0, 0, total);
  let end = clamp(finiteOrNull(endSec) ?? total, 0, total);

  if (end < start) {
    const swap = start;
    start = end;
    end = swap;
  }

  if (end - start < minWindow) {
    end = start + minWindow;
    if (end > total) {
      end = total;
      start = Math.max(0, total - minWindow);
    }
  }

  if (end - start > maxWindow) {
    end = start + maxWindow;
    if (end > total) {
      end = total;
      start = total - maxWindow;
    }
  }

  return { startSec: start, endSec: end, durationSeconds: end - start };
}

/** Route progress (0 → 1) at a wall-clock second of the activity. */
export function elapsedToProgress(
  stats: FlyoverTrackStats,
  elapsedSeconds: number,
  fallbackDurationSeconds = 0,
): number {
  const target = finiteOrNull(elapsedSeconds) ?? 0;
  const points = stats.points;
  if (points.length === 0) return 0;
  if (target <= 0) return 0;

  const last = points.length - 1;
  if (last === 0) return 0;

  if (stats.hasTimestamps) {
    const span = points[last].elapsedSeconds;
    if (span <= 0) return clamp(target / Math.max(1, fallbackDurationSeconds), 0, 1);
    if (target >= span) return 1;

    // Largest vertex at or before `target`; the table is non-decreasing.
    let low = 0;
    let high = last;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (points[mid].elapsedSeconds <= target) low = mid;
      else high = mid - 1;
    }

    const a = points[low];
    const b = points[Math.min(last, low + 1)];
    const segment = b.elapsedSeconds - a.elapsedSeconds;
    const t = segment > 0 ? (target - a.elapsedSeconds) / segment : 0;
    return clamp((low + t) / last, 0, 1);
  }

  const fallback = Math.max(0, finiteOrNull(fallbackDurationSeconds) ?? 0);
  const total = fallback > 0 ? fallback : Math.max(0, stats.totalDurationSeconds);
  if (total <= 0) return 0;
  return clamp(target / total, 0, 1);
}

/** Route progress at `offsetSec` inside the clip. */
export function hudProgressAtTrimOffset(
  stats: FlyoverTrackStats,
  trim: HudTrimWindow,
  offsetSec: number,
  fallbackDurationSeconds = 0,
): number {
  const offset = clamp(finiteOrNull(offsetSec) ?? 0, 0, trim.durationSeconds);
  return elapsedToProgress(stats, trim.startSec + offset, fallbackDurationSeconds);
}

/** `01:10` style clock used by the trim labels. */
export function formatHudClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(finiteOrNull(totalSeconds) ?? 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mmss = [minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
  return hours > 0 ? `${hours}:${mmss}` : mmss;
}

/** `01:10 – 01:40 (30 dtk)` for the config screen. */
export function formatHudTrimRange(trim: HudTrimWindow): string {
  return `${formatHudClock(trim.startSec)} – ${formatHudClock(trim.endSec)} (${Math.round(
    trim.durationSeconds,
  )} dtk)`;
}
