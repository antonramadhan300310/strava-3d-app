/**
 * Deterministic recording durations.
 *
 * The live HUD can afford to follow the auto-pause state machine, but the saved
 * activity must not: while the phone sits in a pocket with the screen off the
 * WebView is frozen, so auto-pause can only be decided when the buffered fixes
 * are replayed at Finish — by then it would mark the whole ride as a pause.
 *
 * `elapsed` is therefore the original wall-clock span minus manual pauses only.
 * `moving` is derived from the GPS timestamps themselves: only segments that
 * actually moved contribute, so a long stationary tail adds no moving time.
 */

export type DurationTrackPoint = {
  lat: number;
  lng: number;
  /** Epoch milliseconds of the fix. */
  time: number;
};

/** Smaller movements are GPS jitter, not travel. */
export const MOVING_MIN_SEGMENT_METERS = 1.5;

const EARTH_RADIUS_METERS = 6_371_008.8;

/** Great-circle distance, matching the turf calculation used by the recorder. */
export function haversineMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function computeElapsedSeconds(input: {
  startedAt: number;
  stoppedAt: number;
  manualPausedMs: number;
}): number {
  const { startedAt, stoppedAt, manualPausedMs } = input;
  if (!Number.isFinite(startedAt) || !Number.isFinite(stoppedAt)) return 0;
  const paused = Number.isFinite(manualPausedMs) ? Math.max(0, manualPausedMs) : 0;
  return Math.max(0, Math.round((stoppedAt - startedAt - paused) / 1000));
}

/**
 * Sums the timestamp deltas of the segments that moved. Returns the elapsed
 * fallback when the track carries no usable timestamps, so an imported GPX
 * without `<time>` still shows a duration instead of `00:00:00`.
 */
export function movingSecondsFromTrack(
  points: DurationTrackPoint[],
  fallbackSeconds: number,
): number {
  const fallback = Number.isFinite(fallbackSeconds) ? Math.max(0, Math.round(fallbackSeconds)) : 0;
  if (points.length < 2) return fallback;

  for (const point of points) {
    if (!Number.isFinite(point.time) || point.time <= 0) return fallback;
  }

  let moving = 0;
  let validSegments = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const seconds = (current.time - previous.time) / 1000;
    if (!Number.isFinite(seconds) || seconds <= 0) continue;

    validSegments += 1;
    if (haversineMeters(previous, current) >= MOVING_MIN_SEGMENT_METERS) {
      moving += seconds;
    }
  }

  if (validSegments === 0) return fallback;
  // A track can never have moved longer than the wall clock.
  return Math.min(Math.round(moving), Math.max(fallback, Math.round(moving)));
}

export type RecordingDurations = {
  elapsedSeconds: number;
  movingSeconds: number;
};

export function resolveRecordingDurations(input: {
  startedAt: number;
  stoppedAt: number;
  manualPausedMs: number;
  points: DurationTrackPoint[];
}): RecordingDurations {
  const elapsedSeconds = computeElapsedSeconds(input);
  return {
    elapsedSeconds,
    movingSeconds: movingSecondsFromTrack(input.points, elapsedSeconds),
  };
}
