import { distance as turfDistance } from '@turf/turf';
import type { AcceptedPoint } from './metrics';
import type { ActivityType } from './valhalla';

/**
 * A fix with a worse horizontal uncertainty is a cell/Wi-Fi position, not a
 * satellite one. The limit matches the native service's 100 m gate, so the
 * 50–85 m fixes a phone reports from inside a jacket pocket or a bag are
 * recorded instead of leaving a hole in the track. Extreme speed spikes are
 * still refused by the spike gate below.
 */
export const GPS_ACCURACY_LIMIT_METERS = 100;

/**
 * Instantaneous speed that only a coordinate spike can reach. Real movement is
 * well below these limits; a teleported fix lands far above them.
 */
const SPIKE_SPEED_KMH: Record<ActivityType, number> = {
  cycling: 90,
  run: 35,
  walking: 20,
  hike: 20,
};

/**
 * A jump is judged by its implied speed only across a short interval. A longer
 * gap is a lost signal (tunnel, pocket, dead zone), not a teleport: the first
 * valid fix afterwards becomes the new reference instead of being rejected.
 */
export const GPS_SPIKE_MAX_GAP_SECONDS = 15;

/** A jump measured over less than this is also judged by its distance alone. */
const SPIKE_WINDOW_MS = 2000;

/**
 * A cold start can deliver a cached position from the previous ride as the very
 * first fix. Such a jump is only believed when it is both long and fast, so the
 * normal few metres of start-up jitter are never treated as a cold start.
 */
export const COLD_START_JUMP_MIN_METERS = 150;
export const COLD_START_JUMP_MIN_KMH = 120;

/** A following fix this close to a held candidate confirms it as the real start. */
const COLD_START_CONFIRM_METERS = 250;

/**
 * Tolerance for a fix timestamp that sits just before Start. GNSS clocks and
 * the native bridge can jitter by a second or two, so only a fix clearly older
 * than the session is a cached position from the previous ride.
 */
export const RECORDING_START_TOLERANCE_MS = 3000;

/** Below this speed the session is considered standing still. */
const AUTO_PAUSE_SPEED_KMH: Record<ActivityType, number> = {
  cycling: 2.5,
  run: 1.5,
  walking: 1.5,
  hike: 1.5,
};

/** How long the speed has to stay below the threshold before pausing. */
export const AUTO_PAUSE_HOLD_MS = 5000;

/** Resuming needs a slightly higher speed, otherwise the state flaps at the edge. */
const AUTO_PAUSE_RESUME_MARGIN_KMH = 1;

/** Weight of the newest fix in the speed average; 1 Hz fixes settle in ~2 s. */
const SPEED_SMOOTHING = 0.4;

/** Light EMA: a good fix is trusted more than a pocket fix, corners are followed. */
const BASE_POSITION_ALPHA = 0.25;
const GOOD_ACCURACY_ALPHA = 0.45;
const MAX_POSITION_ALPHA = 0.95;

/**
 * Android reports `speed = 0` both for a standing phone and when the Doppler
 * reading is unavailable, so a fallback speed is measured over this window of
 * net displacement — jitter cancels out, real movement accumulates.
 */
const NET_SPEED_WINDOW_MS = 3000;
const NET_SPEED_MIN_WINDOW_MS = 1500;

/** Altitudes averaged per accepted fix to dampen the barometer/GPS noise. */
const ELEVATION_WINDOW = 5;
/** Rises smaller than this are noise, not climb. */
export const ELEVATION_DEADBAND_METERS = 2.5;
const ELEVATION_GAIN_WINDOW = 3;

/** Post-recording simplification tolerance; corners deviate far more than this. */
export const POLYLINE_CLEANUP_TOLERANCE_METERS = 1.5;
/**
 * Longest stretch (in seconds) the saved geometry may go without a vertex.
 *
 * A pure geometric RDP pass deletes every fix on a straight road, and the HUD
 * derives speed from consecutive vertices: two vertices ten minutes apart mean
 * one constant speed for the whole clip. Keeping one fix every few seconds
 * preserves the pace signal (acceleration/braking) without storing every 1 Hz
 * fix.
 */
export const POLYLINE_CLEANUP_MAX_GAP_MS = 4000;
/** A stop shorter than this is still part of the ride. */
const TAIL_WINDOW_MS = 45000;
const TAIL_CLUSTER_METERS = 12;
/**
 * A tail this fast is real slow movement (a hike, a walk), not a stopped phone;
 * collapsing it would erase the last stretch of the track.
 */
const TAIL_MAX_SPEED_KMH = 3;

const METERS_PER_DEG_LAT = 111320;

export type GpsFix = {
  lng: number;
  lat: number;
  /** Horizontal uncertainty in metres. */
  accuracy: number;
  /** Metres above sea level, or null when the fix carries no altitude. */
  altitude: number | null;
  /** Ground speed in metres per second, or null. */
  speed: number | null;
  /** Fix timestamp in milliseconds since the unix epoch. */
  time: number;
};

export type GpsFilterReason = 'accuracy' | 'stale' | 'spike' | 'cold-start';

export type GpsFilterResult = {
  accepted: boolean;
  /** Why the fix was dropped, or null when it was accepted. */
  reason: GpsFilterReason | null;
  /** Smoothed point appended to the track; null when rejected. */
  point: AcceptedPoint | null;
  /** Filtered speed in km/h, updated even when the fix itself is dropped. */
  speedKmh: number;
  /**
   * Unsmoothed speed of this fix (reported Doppler speed, or net displacement
   * when the OS reports none). Auto-pause uses this one: it reacts on the first
   * stationary fix instead of waiting for the average to decay, and it is the
   * only signal that notices a restart when Android reports `speed = null`.
   */
  instantSpeedKmh: number | null;
};

export type GpsFilter = {
  readonly activityType: ActivityType;
  /** Accepted, smoothed points in recording order. */
  readonly points: AcceptedPoint[];
  readonly speedKmh: number;
  readonly elevationGainMeters: number;
  setActivityType: (type: ActivityType) => void;
  /** Resets the filter, optionally seeding it with an already recorded track. */
  reset: (points?: AcceptedPoint[]) => void;
  /**
   * Feeds one fix. `backfill` marks a historical fix (a native-buffer replay or
   * a background-plugin backlog): it is inserted at its chronological position
   * instead of being rejected as `stale` because a newer live fix already
   * arrived.
   */
  push: (fix: GpsFix, options?: GpsPushOptions) => GpsFilterResult;
};

export type GpsPushOptions = {
  backfill?: boolean;
};

export function spikeSpeedLimitKmh(activityType: ActivityType): number {
  return SPIKE_SPEED_KMH[activityType] ?? SPIKE_SPEED_KMH.cycling;
}

export function autoPauseSpeedKmh(activityType: ActivityType): number {
  return AUTO_PAUSE_SPEED_KMH[activityType] ?? AUTO_PAUSE_SPEED_KMH.cycling;
}

function metersBetween(a: { lng: number; lat: number }, b: { lng: number; lat: number }): number {
  return turfDistance([a.lng, a.lat], [b.lng, b.lat], { units: 'meters' });
}

/**
 * True when a fix predates the active recording session.
 *
 * Android can hand the last known location of a previous ride to the watcher
 * right after Start. Its timestamp gives it away, and rejecting it here keeps a
 * 7 km jump out of the track before it can become point #1. `sessionStartTime`
 * of 0 means no session (preview) and never rejects.
 */
export function isFixBeforeSessionStart(
  fixTime: number,
  sessionStartTime: number,
  toleranceMs = RECORDING_START_TOLERANCE_MS,
): boolean {
  if (!Number.isFinite(sessionStartTime) || sessionStartTime <= 0) return false;
  if (!Number.isFinite(fixTime)) return true;
  return fixTime < sessionStartTime - toleranceMs;
}

/**
 * Light exponential moving average weight for a new fix.
 *
 * A fix close to the last accepted point is mostly jitter, so it gets a smaller
 * weight. A fix far away relative to its reported accuracy is real movement — a
 * corner or a sprint — and is followed almost exactly, so turns are not cut.
 * A poor accuracy lowers the base weight, which smooths a jacket-pocket fix
 * harder than a clean satellite one.
 */
export function smoothingAlpha(offsetMeters: number, accuracyMeters: number): number {
  const accuracy = Number.isFinite(accuracyMeters)
    ? Math.min(Math.max(accuracyMeters, 1), GPS_ACCURACY_LIMIT_METERS)
    : GPS_ACCURACY_LIMIT_METERS;
  const quality =
    1 - (accuracy - 1) / Math.max(1, GPS_ACCURACY_LIMIT_METERS - 1);
  const base = BASE_POSITION_ALPHA + (GOOD_ACCURACY_ALPHA - BASE_POSITION_ALPHA) * quality;
  const ratio = Math.min(2, Math.max(0, offsetMeters / accuracy)) / 2;
  const alpha = base + (MAX_POSITION_ALPHA - base) * ratio;
  return Math.min(MAX_POSITION_ALPHA, Math.max(BASE_POSITION_ALPHA, alpha));
}

function movingAverage(values: number[], window: number): number[] {
  if (values.length < 3 || window < 3) return [...values];
  const radius = Math.min(Math.floor(window / 2), Math.floor((values.length - 1) / 2));
  if (radius < 1) return [...values];

  return values.map((_, index) => {
    const from = Math.max(0, index - radius);
    const to = Math.min(values.length - 1, index + radius);
    let sum = 0;
    for (let i = from; i <= to; i += 1) sum += values[i];
    return sum / (to - from + 1);
  });
}

/**
 * Total climb after a moving average and a deadband.
 *
 * The reference height only moves once the smoothed altitude leaves a band of
 * ±`deadband` around it, so a phone that reports ±1.5 m of altitude noise on a
 * flat road adds nothing, while a real climb is still counted in deadband-sized
 * steps (the error stays below one deadband for the whole ascent).
 */
export function smoothedElevationGain(
  altitudes: readonly (number | null | undefined)[],
  deadband = ELEVATION_DEADBAND_METERS,
  window = ELEVATION_GAIN_WINDOW,
): number {
  const heights = altitudes.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  if (heights.length < 2) return 0;

  const smooth = movingAverage(heights, window);
  let gain = 0;
  let reference = smooth[0];

  for (let i = 1; i < smooth.length; i += 1) {
    const delta = smooth[i] - reference;
    if (delta >= deadband) {
      gain += delta;
      reference = smooth[i];
    } else if (delta <= -deadband) {
      reference = smooth[i];
    }
  }

  return Math.round(gain);
}

export type AutoPauseState = 'moving' | 'holding' | 'paused';

export type AutoPauseUpdate = {
  state: AutoPauseState;
  paused: boolean;
  /** True on the sample that entered or left `paused`. */
  changed: boolean;
};

export type AutoPauseTracker = {
  readonly state: AutoPauseState;
  readonly paused: boolean;
  update: (speedKmh: number, timeMs: number) => AutoPauseUpdate;
  reset: () => void;
};

/**
 * Pure auto-pause state machine: `moving` → `holding` (speed below the
 * threshold) → `paused` after `holdMs`, and straight back to `moving` once the
 * speed passes the resume threshold.
 */
export function createAutoPauseTracker(
  activityType: ActivityType,
  holdMs = AUTO_PAUSE_HOLD_MS,
): AutoPauseTracker {
  const pauseBelow = autoPauseSpeedKmh(activityType);
  const resumeAt = pauseBelow + AUTO_PAUSE_RESUME_MARGIN_KMH;

  let state: AutoPauseState = 'moving';
  let holdingSince: number | null = null;
  let lastTime = Number.NEGATIVE_INFINITY;

  return {
    get state() {
      return state;
    },
    get paused() {
      return state === 'paused';
    },
    update(speedKmh, timeMs) {
      const time = Number.isFinite(timeMs) ? Math.max(timeMs, lastTime) : lastTime;
      lastTime = time;
      const speed = Number.isFinite(speedKmh) ? Math.max(0, speedKmh) : 0;

      if (state === 'paused') {
        if (speed >= resumeAt) {
          state = 'moving';
          holdingSince = null;
          return { state, paused: false, changed: true };
        }
        return { state, paused: true, changed: false };
      }

      if (speed >= pauseBelow) {
        holdingSince = null;
        const changed = state !== 'moving';
        state = 'moving';
        return { state, paused: false, changed };
      }

      if (holdingSince === null) holdingSince = time;
      if (time - holdingSince >= holdMs) {
        holdingSince = null;
        state = 'paused';
        return { state, paused: true, changed: true };
      }

      const changed = state !== 'holding';
      state = 'holding';
      return { state, paused: false, changed };
    },
    reset() {
      state = 'moving';
      holdingSince = null;
      lastTime = Number.NEGATIVE_INFINITY;
    },
  };
}

function toFix(point: AcceptedPoint): GpsFix {
  return {
    lng: point.lng,
    lat: point.lat,
    accuracy: point.accuracy,
    altitude: point.ele,
    speed: point.speed,
    time: point.time,
  };
}

/**
 * Accuracy gate → stale check → gap-safe spike rejection → speed →
 * accuracy-weighted EMA → elevation smoothing.
 *
 * The speed is derived even when the position is later rejected, because
 * auto-pause must still see that a stationary phone is stationary and that it
 * started moving again.
 */
export function createGpsFilter(activityType: ActivityType = 'cycling'): GpsFilter {
  let currentType = activityType;
  let accepted: AcceptedPoint[] = [];
  let lastAcceptedRaw: GpsFix | null = null;
  /** Plausible fixes of the last few seconds, used for the fallback speed. */
  let recentRaw: GpsFix[] = [];
  let speedKmh = 0;
  let elevationWindow: number[] = [];

  /** Reported Doppler speed, or the net displacement when it is missing/zero. */
  const displacementSpeedKmh = (
    from: Pick<GpsFix, 'lng' | 'lat' | 'time'>,
    fix: Pick<GpsFix, 'lng' | 'lat' | 'time'>,
  ): number | null => {
    const seconds = (fix.time - from.time) / 1000;
    if (!(seconds > 0)) return null;
    return (metersBetween(from, fix) / seconds) * 3.6;
  };

  const instantSpeedKmh = (fix: GpsFix): number | null => {
    if (fix.speed !== null && Number.isFinite(fix.speed) && fix.speed > 0) {
      return fix.speed * 3.6;
    }

    // Android reports 0 both when the athlete stands still and when the Doppler
    // reading is missing, so measure the net displacement instead. The shorter
    // window reacts at once, the longer one cancels jitter; the smaller of the
    // two wins, which is what makes "stopped" and "moving again" both instant
    // without ever inventing speed out of GPS noise.
    const candidates = recentRaw.filter((past) => {
      const age = fix.time - past.time;
      return age > 0 && age <= NET_SPEED_WINDOW_MS;
    });
    if (candidates.length === 0) return null;

    const short = displacementSpeedKmh(candidates[candidates.length - 1], fix);

    let reference = candidates[0];
    for (const past of candidates) {
      if (fix.time - past.time >= NET_SPEED_MIN_WINDOW_MS) {
        reference = past;
        break;
      }
    }
    const long = displacementSpeedKmh(reference, fix);

    if (short === null) return long;
    if (long === null) return short;
    return Math.min(short, long);
  };

  const rememberRaw = (fix: GpsFix): void => {
    recentRaw.push(fix);
    while (recentRaw.length > 1 && fix.time - recentRaw[0].time > NET_SPEED_WINDOW_MS) {
      recentRaw.shift();
    }
  };

  /**
   * A fix that is far and fast away from the only point recorded so far is a
   * cold-start jump: that point is a cached position from the previous ride and
   * this fix is the real start.
   */
  const isColdStartJump = (anchor: GpsFix, fix: GpsFix): boolean => {
    const moved = metersBetween(anchor, fix);
    if (moved <= COLD_START_JUMP_MIN_METERS) return false;
    const seconds = (fix.time - anchor.time) / 1000;
    if (!(seconds > 0)) return true;
    const implied = (moved / seconds) * 3.6;
    return implied > COLD_START_JUMP_MIN_KMH || implied > spikeSpeedLimitKmh(currentType);
  };

  /** A fix that agrees with `reference`: nearby, or a speed the sport can do. */
  const agreesWith = (reference: GpsFix, fix: GpsFix): boolean => {
    const moved = metersBetween(reference, fix);
    if (moved <= COLD_START_CONFIRM_METERS) return true;
    const seconds = (fix.time - reference.time) / 1000;
    if (!(seconds > 0)) return false;
    return (moved / seconds) * 3.6 <= spikeSpeedLimitKmh(currentType);
  };

  /** A fix held while the very first point is still unconfirmed. */
  let coldStartCandidate: GpsFix | null = null;

  /**
   * Gate-free tail of `push`: speed, smoothing, elevation and append.
   * `forceAnchor` accepts the fix as the new first point of the track.
   */
  const acceptFix = (
    fix: GpsFix,
    forceAnchor: boolean,
    reject: (reason: GpsFilterReason) => GpsFilterResult,
  ): GpsFilterResult => {
    // A long gap means the signal was lost, not that the athlete teleported.
    // The first valid fix afterwards is accepted untouched as the new reference,
    // so one tunnel or one pocket cannot blind the rest of the ride.
    let gapReset = false;
    if (!forceAnchor && lastAcceptedRaw) {
      const seconds = (fix.time - lastAcceptedRaw.time) / 1000;
      gapReset = seconds > GPS_SPIKE_MAX_GAP_SECONDS;
      const moved = metersBetween(lastAcceptedRaw, fix);

      if (!gapReset) {
        const spikeLimit = spikeSpeedLimitKmh(currentType);

        // Compare over the elapsed time with a one-second floor, so a burst of
        // fixes a few hundred milliseconds apart is not read as a rocket.
        const implied = (moved / Math.max(seconds, 1)) * 3.6;
        // A jump inside the spike window must also fit the distance the sport
        // can physically cover in that time, even when timestamps are close.
        const tooFar = seconds * 1000 <= SPIKE_WINDOW_MS && moved > (spikeLimit / 3.6) * 2;
        if (implied > spikeLimit || tooFar) {
          // A spike next to the only point may mean that point is a cached
          // position: hold it so the next agreeing fix can re-anchor the start.
          if (accepted.length === 1 && moved > COLD_START_JUMP_MIN_METERS) {
            coldStartCandidate = fix;
            recentRaw = [];
          }
          return reject('spike');
        }
      } else if (accepted.length === 1 && isColdStartJump(lastAcceptedRaw, fix)) {
        coldStartCandidate = fix;
        recentRaw = [];
        return reject('cold-start');
      }
    }

    // Past the gates the fix is a plausible position, so it becomes the
    // reference for the next speed reading.
    const instant = instantSpeedKmh(fix);
    if (instant !== null) {
      speedKmh =
        speedKmh === 0 || gapReset
          ? instant
          : speedKmh * (1 - SPEED_SMOOTHING) + instant * SPEED_SMOOTHING;
    }
    rememberRaw(fix);

    const previous = accepted[accepted.length - 1];
    let lng = fix.lng;
    let lat = fix.lat;

    if (previous && !gapReset) {
      const alpha = smoothingAlpha(metersBetween(previous, fix), fix.accuracy);
      lng = previous.lng + alpha * (fix.lng - previous.lng);
      lat = previous.lat + alpha * (fix.lat - previous.lat);
    }

    let ele: number | null = null;
    if (fix.altitude !== null && Number.isFinite(fix.altitude)) {
      elevationWindow.push(fix.altitude);
      if (elevationWindow.length > ELEVATION_WINDOW) elevationWindow.shift();
      const sum = elevationWindow.reduce((total, value) => total + value, 0);
      ele = Math.round((sum / elevationWindow.length) * 10) / 10;
    }

    const point: AcceptedPoint = {
      lng,
      lat,
      ele,
      time: fix.time,
      accuracy: fix.accuracy,
      speed: fix.speed,
    };
    accepted.push(point);
    lastAcceptedRaw = fix;

    return { accepted: true, reason: null, point, speedKmh, instantSpeedKmh: instant };
  };

  const push = (fix: GpsFix, options?: GpsPushOptions): GpsFilterResult => {
    const backfill = options?.backfill === true;
    /** Latest measured speed of this fix, shared with the rejection results. */
    let measuredKmh: number | null = null;

    const reject = (reason: GpsFilterReason): GpsFilterResult => ({
      accepted: false,
      reason,
      point: null,
      speedKmh,
      instantSpeedKmh: measuredKmh,
    });

    // Pocket-friendly accuracy gate: only a real cell/Wi-Fi position (worse
    // than the shared 100 m limit) is refused. A 50–85 m fix from inside a
    // jacket is recorded.
    if (!Number.isFinite(fix.accuracy) || fix.accuracy > GPS_ACCURACY_LIMIT_METERS) {
      return reject('accuracy');
    }
    if (lastAcceptedRaw && fix.time <= lastAcceptedRaw.time) {
      if (!backfill) return reject('stale');
      // A live fix can reach the filter before the native buffer that holds the
      // fixes leading up to it. Insert the historical fix at its chronological
      // position instead of dropping it, otherwise the whole screen-off stretch
      // collapses into one straight line from the last live point to this one.
      if (accepted.some((point) => point.time === fix.time)) return reject('stale');

      let index = accepted.length;
      while (index > 0 && accepted[index - 1].time > fix.time) index -= 1;
      const before = index > 0 ? accepted[index - 1] : null;

      const point: AcceptedPoint = {
        lng: fix.lng,
        lat: fix.lat,
        ele:
          fix.altitude !== null && Number.isFinite(fix.altitude)
            ? Math.round(fix.altitude * 10) / 10
            : null,
        time: fix.time,
        accuracy: fix.accuracy,
        speed: fix.speed,
      };
      accepted.splice(index, 0, point);
      // The historical point never moves the newest reference or the smoothed
      // live speed, but its own displacement still feeds auto-pause.
      if (before) measuredKmh = displacementSpeedKmh(before, fix);
      return { accepted: true, reason: null, point, speedKmh, instantSpeedKmh: measuredKmh };
    }

    // A held cold-start candidate is resolved before any other gate: it is the
    // fix that disagreed with point #1, and the next fixes decide which of the
    // two is the real start.
    if (coldStartCandidate) {
      const candidate = coldStartCandidate;
      if (agreesWith(candidate, fix)) {
        coldStartCandidate = null;
        // Point #1 was the cached position. Drop it and re-anchor on the
        // confirmed fix so the jump never reaches the track or the distance.
        accepted = [];
        lastAcceptedRaw = null;
        recentRaw = [];
        speedKmh = 0;
        elevationWindow = [];
        acceptFix(candidate, true, reject);
      } else if (lastAcceptedRaw && agreesWith(lastAcceptedRaw, fix)) {
        // Point #1 was real after all; the held fix was the outlier.
        coldStartCandidate = null;
      } else {
        coldStartCandidate = fix;
        recentRaw = [];
        return reject('cold-start');
      }
    }

    return acceptFix(fix, false, reject);
  };

  const reset = (points: AcceptedPoint[] = []): void => {
    accepted = points.map((point) => ({ ...point }));
    lastAcceptedRaw = accepted.length ? toFix(accepted[accepted.length - 1]) : null;
    recentRaw = [];
    coldStartCandidate = null;
    speedKmh = 0;
    elevationWindow = accepted
      .slice(-ELEVATION_WINDOW)
      .map((point) => point.ele)
      .filter((value): value is number => value !== null && Number.isFinite(value));
  };

  return {
    get activityType() {
      return currentType;
    },
    get points() {
      return accepted;
    },
    get speedKmh() {
      return speedKmh;
    },
    get elevationGainMeters() {
      return smoothedElevationGain(
        accepted
          .map((point) => point.ele)
          .filter((value): value is number => value !== null && Number.isFinite(value)),
      );
    },
    setActivityType(type) {
      currentType = type;
    },
    reset,
    push,
  };
}

/** Perpendicular distance in a local metre plane. */
function perpendicularMeters(
  point: { east: number; north: number },
  a: { east: number; north: number },
  b: { east: number; north: number },
): number {
  const dx = b.east - a.east;
  const dy = b.north - a.north;
  const length = Math.hypot(dx, dy);
  if (length < 1e-9) return Math.hypot(point.east - a.east, point.north - a.north);
  return Math.abs((point.east - a.east) * dy - (point.north - a.north) * dx) / length;
}

/**
 * Ramer–Douglas–Peucker simplification in metres.
 *
 * Only points that sit within `toleranceMeters` of the chord are dropped, so a
 * real corner (which deviates by far more than a metre) is always kept.
 *
 * `maxGapMs` adds a temporal floor on top of the geometric tolerance: the
 * result keeps at least one point every `maxGapMs`, because the video HUD reads
 * speed from consecutive vertices and a purely geometric pass would collapse a
 * straight road into its two endpoints (constant speed for the whole clip).
 */
export function simplifyTrack<T extends { lng: number; lat: number; time?: number }>(
  points: T[],
  toleranceMeters = POLYLINE_CLEANUP_TOLERANCE_METERS,
  options: { maxGapMs?: number } = {},
): T[] {
  if (points.length <= 2) return [...points];

  const origin = points[0];
  const metersPerDegLng = METERS_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180);
  const plane = points.map((point) => ({
    east: (point.lng - origin.lng) * metersPerDegLng,
    north: (point.lat - origin.lat) * METERS_PER_DEG_LAT,
  }));

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop() as [number, number];
    let worst = 0;
    let worstIndex = -1;
    for (let index = first + 1; index < last; index += 1) {
      const distance = perpendicularMeters(plane[index], plane[first], plane[last]);
      if (distance > worst) {
        worst = distance;
        worstIndex = index;
      }
    }
    if (worstIndex !== -1 && worst > toleranceMeters) {
      keep[worstIndex] = 1;
      stack.push([first, worstIndex], [worstIndex, last]);
    }
  }

  const maxGapMs = options.maxGapMs ?? 0;
  if (maxGapMs > 0 && points.some((point) => typeof point.time === 'number')) {
    let lastKept = 0;
    for (let index = 1; index < points.length - 1; index += 1) {
      const keptTime = points[lastKept].time;
      const time = points[index].time;
      if (keep[index] === 1) {
        lastKept = index;
      } else if (
        typeof keptTime === 'number' &&
        typeof time === 'number' &&
        time - keptTime >= maxGapMs
      ) {
        keep[index] = 1;
        lastKept = index;
      }
    }
  }

  return points.filter((_, index) => keep[index] === 1);
}

/**
 * Drops the micro zig-zag a stationary phone records at the end of a ride.
 *
 * When the last 45 seconds stay inside a 12 m cluster the athlete has stopped,
 * so those points are replaced by the final one. Real corners are untouched,
 * and neither is real slow movement: a 12 m cluster inside eight seconds is a
 * 5 km/h walk, not a stop, so the implied tail speed must stay under
 * `TAIL_MAX_SPEED_KMH` before the tail is collapsed.
 */
function collapseStationaryTail(points: AcceptedPoint[]): AcceptedPoint[] {
  if (points.length < 5) return points;
  const last = points[points.length - 1];

  let startIndex = points.length - 1;
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (last.time - points[index].time > TAIL_WINDOW_MS) break;
    if (metersBetween(points[index], last) > TAIL_CLUSTER_METERS) break;
    startIndex = index;
  }

  if (points.length - startIndex < 4) return points;

  const tailSeconds = (last.time - points[startIndex].time) / 1000;
  const tailMeters = metersBetween(points[startIndex], last);
  const impliedKmh = tailSeconds > 0 ? (tailMeters / tailSeconds) * 3.6 : 0;
  if (impliedKmh > TAIL_MAX_SPEED_KMH) return points;

  return [...points.slice(0, startIndex + 1), last];
}

/**
 * Safety net for a track that still starts with a cached position.
 *
 * When point #1 is a long, fast jump away from point #2 and points #2 and #3
 * agree with each other, point #1 is the outlier and is dropped so it cannot
 * inflate the distance or the average speed.
 */
export function dropColdStartOutlier<T extends { lng: number; lat: number; time: number }>(
  points: T[],
): T[] {
  if (points.length < 3) return points;

  const [first, second, third] = points;
  const jump = metersBetween(first, second);
  if (jump <= COLD_START_JUMP_MIN_METERS) return points;

  const seconds = (second.time - first.time) / 1000;
  const implied = seconds > 0 ? (jump / seconds) * 3.6 : Number.POSITIVE_INFINITY;
  if (implied <= COLD_START_JUMP_MIN_KMH) return points;

  const confirm = metersBetween(second, third);
  const confirmSeconds = (third.time - second.time) / 1000;
  const confirmImplied =
    confirmSeconds > 0 ? (confirm / confirmSeconds) * 3.6 : Number.POSITIVE_INFINITY;
  if (confirm > COLD_START_CONFIRM_METERS && confirmImplied > COLD_START_JUMP_MIN_KMH) {
    return points;
  }

  return points.slice(1);
}

/**
 * Final polish applied when the athlete taps *Selesai & Simpan*: a cached first
 * point is dropped, the trailing stationary cluster is collapsed and collinear
 * points are dropped. The first (real) and last point are always kept so the
 * start time and the finish stay exact.
 */
export function cleanupRecordedPolyline(points: AcceptedPoint[]): AcceptedPoint[] {
  if (points.length < 3) return points.map((point) => ({ ...point }));

  const anchored = dropColdStartOutlier(points);
  const collapsed = collapseStationaryTail(anchored);
  const simplified = simplifyTrack(collapsed, POLYLINE_CLEANUP_TOLERANCE_METERS, {
    maxGapMs: POLYLINE_CLEANUP_MAX_GAP_MS,
  });
  if (simplified.length < 2) return points.map((point) => ({ ...point }));
  return simplified;
}

/** Only a recording longer than this can be judged as "holes in the track". */
export const TRACK_GAP_WARNING_MIN_DURATION_SECONDS = 120;
/** This many points or fewer for a multi-minute recording means the GPS died. */
const TRACK_GAP_WARNING_MAX_POINTS = 3;
/** A single jump this long can only be a lost signal, never real movement. */
export const TRACK_GAP_WARNING_MAX_GAP_METERS = 1500;

/**
 * Short, user-facing warning for a track that clearly lost its GPS signal: a
 * multi-minute recording with almost no points, or a single jump of more than
 * 1.5 km between consecutive points (which renders as a straight line).
 * Returns null for a normal recording.
 */
export function trackGapWarning(
  points: Array<{ lng: number; lat: number }>,
  durationSeconds: number,
): string | null {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= TRACK_GAP_WARNING_MIN_DURATION_SECONDS) {
    return null;
  }

  if (points.length <= TRACK_GAP_WARNING_MAX_POINTS) {
    return `Hanya ${points.length} titik GPS terekam. Sinyal kemungkinan terputus saat layar mati, sehingga rute tampak lurus.`;
  }

  let worst = 0;
  for (let index = 1; index < points.length; index += 1) {
    worst = Math.max(worst, metersBetween(points[index - 1], points[index]));
  }

  if (worst > TRACK_GAP_WARNING_MAX_GAP_METERS) {
    const km = (worst / 1000).toFixed(1).replace('.', ',');
    return `Ada celah GPS sekitar ${km} km antar titik. Sinyal sempat terputus total, jadi rute bisa tampak lurus di bagian itu.`;
  }

  return null;
}
