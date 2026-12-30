'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import {
  currentSpeedKmh,
  formatDistanceKm,
  formatDuration,
  formatPace,
  formatSpeed,
  averageSpeedKmh,
  paceSecondsPerKm,
  totalDistanceMeters,
  type AcceptedPoint,
} from '@/lib/metrics';
import {
  autoPauseSpeedKmh,
  cleanupRecordedPolyline,
  createAutoPauseTracker,
  createGpsFilter,
  isFixBeforeSessionStart,
  smoothedElevationGain,
  trackGapWarning,
  type AutoPauseTracker,
  type GpsFilter,
} from '@/lib/gpsFilter';
import { createRecordingClock, type RecordingClock } from '@/lib/recordingClock';
import { resolveRecordingDurations } from '@/lib/recordingDuration';
import { isAutoPauseEnabled, setAutoPauseEnabled as persistAutoPausePreference } from '@/lib/recorderSettings';
import {
  startLocationWatch,
  type LocationError,
  type LocationSample,
  type LocationWatch,
} from '@/lib/location';
import { clearSession, loadSession, saveSession, type SavedSession } from '@/lib/session';
import {
  enrichRecordedTrack,
  type ActivityType,
  type ElevationSource,
  type TrackCoordinate,
} from '@/lib/valhalla';
import { isSupabaseConfigured, saveRecordedActivity } from '@/lib/supabase';
import { invalidateHeatmapCache } from '@/lib/heatmapCache';
import { enqueueOfflineActivity } from '@/lib/offlineActivityQueue';
import { fetchActivityWeather } from '@/lib/weatherService';
import { timestampOf, type LngLat, type LngLatEle } from '@/lib/polyline';
import {
  addHikeWaypoint,
  createHikeWaypoint,
  parseHikeWaypoints,
  removeHikeWaypoint,
  renameHikeWaypoint,
  type HikeWaypoint,
  type HikeWaypointCategory,
  type WaypointDraft,
} from '@/lib/hikeWaypoints';
import {
  clearNativeGpsBuffer,
  hasNativeRecordingEngine,
  readNativeGpsBuffer,
  startNativeTrackingService,
  stopNativeTrackingService,
} from '@/lib/nativeTrackingService';
import { replayNativeFixBatch } from '@/lib/nativeBufferReplay';

export type SessionPhase = 'idle' | 'recording' | 'paused' | 'auto-paused' | 'finishing';

export type LiveMetrics = {
  activeSeconds: number;
  distanceMeters: number;
  currentSpeedKmh: number;
  averageSpeedKmh: number;
  currentPace: string;
  averagePace: string;
};

export type FinishResult = {
  coordinates: LngLatEle[];
  distanceMeters: number;
  elevationGainMeters: number;
  /** Wall-clock span minus manual pauses; auto-pause never shortens it. */
  durationSeconds: number;
  /** Time actually spent moving, derived from the GPS timestamps. */
  movingSeconds: number;
  usedGpsAltitude: boolean;
  /** Where the saved elevation profile came from; drives the UI hint. */
  elevationSource: ElevationSource;
  /** Set when the track clearly lost its GPS signal (see `trackGapWarning`). */
  trackWarning: string | null;
};

const TICK_MS = 1000;
/** How often the native fix buffer is drained while the app is visible. */
const NATIVE_DRAIN_MS = 5000;
/** Watcher callbacks can arrive out of order; ignore fixes older than this. */
const MAX_FIX_AGE_MS = 60000;

function formatSavedAt(epochMs: number): string {
  return new Date(epochMs).toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** A dropped connection is recoverable through the offline queue; a schema error is not. */
function isNetworkFailure(cause: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!(cause instanceof Error)) return false;
  const message = cause.message.toLowerCase();
  return (
    cause.name === 'TypeError' ||
    message.includes('failed to fetch') ||
    message.includes('network') ||
    message.includes('fetch')
  );
}

export function useActivityRecorder() {
  const { user } = useAuth();
  const [phase, setPhase] = useState<SessionPhase>('idle');
  const [activityType, setActivityType] = useState<ActivityType>('cycling');
  const [points, setPoints] = useState<AcceptedPoint[]>([]);
  const [livePosition, setLivePosition] = useState<LocationSample | null>(null);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<SavedSession | null>(null);
  const [finishResult, setFinishResult] = useState<FinishResult | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nativeTrackingActive, setNativeTrackingActive] = useState(false);
  const [autoPauseEnabled, setAutoPauseEnabledState] = useState(true);
  const [waypoints, setWaypoints] = useState<HikeWaypoint[]>([]);

  const watchRef = useRef<LocationWatch | null>(null);
  const pointsRef = useRef<AcceptedPoint[]>([]);
  /** Mirrors `waypoints` for the callbacks and for the draft that gets saved. */
  const waypointsRef = useRef<HikeWaypoint[]>([]);
  /** Newest fix, so "Tandai Pos" can lock a coordinate before the filter stores one. */
  const livePositionRef = useRef<LocationSample | null>(null);
  const phaseRef = useRef<SessionPhase>('idle');
  const activityRef = useRef<ActivityType>('cycling');
  const lastFixTimeRef = useRef<number | null>(null);
  /**
   * Exact wall-clock timestamp of the Start tap. A cached location from the
   * previous ride can be delivered right afterwards; its older timestamp is
   * what keeps it from becoming point #1 and drawing a straight line.
   */
  const recordingStartTimeRef = useRef(0);
  /** Newest fix timestamp already shown as the live dot, so a drained buffer never rewinds it. */
  const liveFixTimeRef = useRef<number>(0);
  /** `nextIndex` of the last native buffer drain. */
  const nativeBufferIndexRef = useRef(0);
  /**
   * Whether this APK ships the native recording engine. With the engine the
   * buffer is the chronological authority: a live fix may only move the HUD
   * forward, because the fixes leading up to it are still waiting in the buffer.
   */
  const nativeEngineRef = useRef(false);
  /**
   * Wall-clock duration model: `setInterval` is frozen while the screen is off,
   * so every duration is derived from `Date.now()` and the pause windows.
   */
  const clockRef = useRef<RecordingClock>(createRecordingClock());
  /**
   * Manual pause windows only. The wall-clock duration model also pauses for
   * auto-pause, but that is a live HUD convenience: a replayed buffer fix can
   * enter auto-pause long after the fact, and folding that into the saved
   * duration would turn a ten-minute pocket ride into thirty seconds.
   */
  const manualPauseRef = useRef<{ totalMs: number; startedAt: number | null }>({
    totalMs: 0,
    startedAt: null,
  });
  /** True while the Record tab is open, so the GPS badge has live data before Start. */
  const previewRef = useRef(false);
  const filterRef = useRef<GpsFilter | null>(null);
  const autoPauseRef = useRef<AutoPauseTracker | null>(null);
  const autoPauseEnabledRef = useRef(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  pointsRef.current = points;
  phaseRef.current = phase;
  activityRef.current = activityType;
  waypointsRef.current = waypoints;

  const currentActiveMs = useCallback(() => clockRef.current.activeMs(Date.now()), []);

  const getFilter = useCallback(() => {
    if (!filterRef.current) filterRef.current = createGpsFilter(activityRef.current);
    return filterRef.current;
  }, []);

  const getAutoPause = useCallback(() => {
    if (!autoPauseRef.current) autoPauseRef.current = createAutoPauseTracker(activityRef.current);
    return autoPauseRef.current;
  }, []);

  // The toggle is a device preference; it loads after hydration.
  useEffect(() => {
    const enabled = isAutoPauseEnabled();
    autoPauseEnabledRef.current = enabled;
    setAutoPauseEnabledState(enabled);
  }, []);

  const persist = useCallback(() => {
    if (pointsRef.current.length === 0) return;
    saveSession({
      activityType: activityRef.current,
      status: phaseRef.current === 'recording' ? 'recording' : 'paused',
      activeMs: currentActiveMs(),
      startedAt: clockRef.current.startedAt,
      points: pointsRef.current,
      waypoints: waypointsRef.current,
    });
  }, [currentActiveMs]);

  const startBackgroundService = useCallback(async () => {
    const started = await startNativeTrackingService();
    setNativeTrackingActive(started);
  }, []);

  const stopBackgroundService = useCallback(() => {
    setNativeTrackingActive(false);
    void stopNativeTrackingService();
  }, []);

  const stopWatch = useCallback(async () => {
    const watch = watchRef.current;
    watchRef.current = null;
    if (watch) await watch.stop();
  }, []);

  /**
   * Auto-pause keeps the watcher and the wake lock alive: the session has to
   * see the next fix to know the athlete started moving again.
   */
  const enterAutoPause = useCallback(() => {
    if (phaseRef.current !== 'recording') return;
    const now = Date.now();
    clockRef.current.pause(now);
    setPhase('auto-paused');
    phaseRef.current = 'auto-paused';
    setNowMs(now);
    persist();
  }, [persist]);

  const exitAutoPause = useCallback(() => {
    if (phaseRef.current !== 'auto-paused') return;
    const now = Date.now();
    clockRef.current.resume(now);
    setPhase('recording');
    phaseRef.current = 'recording';
    setNowMs(now);
  }, []);

  /**
   * Every fix, live or drained from the native buffer, goes through the same
   * path. `source === 'buffer'` is a replay of fixes recorded while the WebView
   * was frozen: they are inserted at their chronological position, never
   * rejected because a newer live fix already arrived, and they are kept even
   * while the session is auto-paused.
   */
  const handleSample = useCallback(
    (sample: LocationSample, source: 'live' | 'buffer' = 'live') => {
      const replay = source === 'buffer';
      const ageMs = Date.now() - sample.time;

      // A cached last-known location from the previous ride can reach the
      // watcher (or the native buffer) right after Start. Its timestamp is older
      // than the session, so it is refused before it can become point #1 and
      // drag a multi-kilometre straight line into the track.
      if (isFixBeforeSessionStart(sample.time, recordingStartTimeRef.current)) return;

      // A live fix older than the freshness window is either already in the
      // native buffer (the engine owns the track) or a background-plugin
      // backlog delivered after the screen woke up. Neither may be discarded.
      if (!replay && ageMs > MAX_FIX_AGE_MS) {
        if (nativeEngineRef.current) return;
        if (sample.time < clockRef.current.startedAt) return;
      }

      if (sample.time >= liveFixTimeRef.current) {
        liveFixTimeRef.current = sample.time;
        livePositionRef.current = sample;
        setLivePosition(sample);
        setGpsAccuracy(sample.accuracy);
      }

      const phase = phaseRef.current;
      // Preview fixes (Record tab open, no session) and a manual pause must not
      // touch the filter: the track would otherwise silently absorb the drift.
      // An auto-paused session must keep receiving fixes, otherwise nothing
      // would ever notice that the athlete started moving again.
      if (phase !== 'recording' && phase !== 'auto-paused') return;

      // Historical fixes are backfilled instead of being dropped as `stale`.
      const historical = replay || ageMs > MAX_FIX_AGE_MS;
      const backfill = historical;
      const result = getFilter().push(sample, { backfill });

      // Auto-pause reads the measured speed even when the fix itself is dropped:
      // a stationary phone's fixes fail the drift gate, but its speed still has
      // to reach the state machine so the timer can stop and start again. The
      // unsmoothed value is used so the first stationary fix pauses promptly and
      // the first moving fix resumes even when Android reports `speed = null`.
      //
      // Only a live fix may drive the pause state: a buffered/backlog fix is
      // replayed long after it was recorded, so `Date.now()` would pause the
      // wall clock at the replay moment and turn the whole pocket ride into a
      // pause. The saved duration ignores auto-pause entirely, and the HUD is
      // correct as soon as the next live fix arrives.
      if (autoPauseEnabledRef.current && !historical) {
        const measured = result.instantSpeedKmh ?? result.speedKmh;
        const update = getAutoPause().update(measured, sample.time);
        if (update.changed) {
          if (update.paused) enterAutoPause();
          else exitAutoPause();
        }
      }

      // A fix that just resumed the session is recorded immediately; while the
      // session stays auto-paused no live point is appended, so neither the
      // polyline nor the distance absorbs the drift. A replayed fix is always
      // kept: it is a real position from the buffer, not live drift.
      if (!replay && phaseRef.current !== 'recording') return;
      if (!result.accepted || !result.point) return;

      const accepted = result.point;
      // The buffer can backfill points older than the newest live one, so the
      // HUD clock reference never moves backwards.
      lastFixTimeRef.current = Math.max(lastFixTimeRef.current ?? 0, accepted.time);
      // Taken from the filter so a backfilled point lands in the right place
      // instead of being appended behind a newer live point.
      const next = [...getFilter().points];
      pointsRef.current = next;
      setPoints(next);
      setGpsError(null);
    },
    [enterAutoPause, exitAutoPause, getAutoPause, getFilter],
  );

  const handleSampleRef = useRef(handleSample);
  handleSampleRef.current = handleSample;

  /**
   * Replays the fixes the Android foreground service recorded natively.
   *
   * The bridge can be throttled or frozen while the screen is off, so this is
   * what keeps the track continuous across a locked screen: every buffered fix
   * is fed through the same filter, in chronological order, and duplicates
   * already delivered live are dropped by the filter's timestamp dedupe.
   *
   * The cursor advances only after the batch has been handled, so a batch that
   * throws is retried on the next drain instead of being skipped.
   */
  const drainNativeBuffer = useCallback(async () => {
    const drain = await readNativeGpsBuffer(nativeBufferIndexRef.current);
    if (!drain) return;

    const outcome = replayNativeFixBatch(
      drain.fixes,
      (fix) => {
        handleSampleRef.current(
          {
            lng: fix.lng,
            lat: fix.lat,
            accuracy: fix.accuracy,
            altitude: fix.altitude,
            speed: fix.speed,
            bearing: fix.bearing,
            time: fix.time,
          },
          'buffer',
        );
      },
      nativeBufferIndexRef.current,
      drain.nextIndex,
    );

    nativeBufferIndexRef.current = outcome.nextIndex;
    if (outcome.error) setGpsError('Sebagian titik GPS belum bisa diproses, mencoba lagi…');
  }, []);

  const handleError = useCallback((error: LocationError) => {
    setGpsError(error.message);
  }, []);

  const beginWatch = useCallback(async () => {
    if (watchRef.current) return;
    setGpsError(null);
    const watch = await startLocationWatch(handleSample, handleError);
    watchRef.current = watch;
  }, [handleSample, handleError]);

  /**
   * Watch that feeds the blue dot and signal badge while the Record tab is open
   * but no session is running. Accepted fixes are only appended while recording.
   */
  const startPreview = useCallback(async () => {
    previewRef.current = true;
    if (phaseRef.current !== 'finishing') await beginWatch();
  }, [beginWatch]);

  const stopPreview = useCallback(async () => {
    previewRef.current = false;
    // Only a running session (including auto-pause, which must keep sampling)
    // outlives the Record tab; a paused session restarts its watcher on return.
    if (phaseRef.current !== 'recording' && phaseRef.current !== 'auto-paused') {
      await stopWatch();
    }
  }, [stopWatch]);

  // The HUD repaint tick. It is a display refresh only: the duration itself is
  // derived from wall-clock timestamps, so a frozen interval cannot freeze the
  // timer (and cannot inflate the average speed) while the screen is off.
  useEffect(() => {
    if (phase !== 'recording') return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [phase]);

  // Coming back to the foreground: recompute the duration from the wall clock
  // and replay every fix the native service recorded while we were frozen.
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const refresh = () => {
      if (document.visibilityState === 'hidden') return;
      setNowMs(Date.now());
      void drainNativeBuffer();
    };

    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  }, [drainNativeBuffer]);

  // Safety net for a throttled (but not frozen) WebView: drain every few
  // seconds while a session runs so the buffer never grows unnecessarily.
  useEffect(() => {
    if (phase !== 'recording' && phase !== 'auto-paused') return;
    void drainNativeBuffer();
    const timer = setInterval(() => void drainNativeBuffer(), NATIVE_DRAIN_MS);
    return () => clearInterval(timer);
  }, [phase, drainNativeBuffer]);

  // Every accepted fix rewrites the backup so a force-close loses at most one point.
  useEffect(() => {
    if (points.length === 0) return;
    if (phase === 'idle' || phase === 'finishing') return;
    persist();
  }, [points, phase, persist]);

  useEffect(() => () => {
    // The WebView is going away, so the wake lock would outlive its watcher.
    void stopNativeTrackingService();
    void stopWatch();
  }, [stopWatch]);

  const start = useCallback(
    async (type: ActivityType) => {
      clearSession();
      setActivityType(type);
      activityRef.current = type;
      autoPauseRef.current = createAutoPauseTracker(type);
      setPoints([]);
      pointsRef.current = [];
      lastFixTimeRef.current = null;
      liveFixTimeRef.current = 0;
      const startedAt = Date.now();
      // The exact Start tap: every fix timestamped before it (a cached location
      // from the previous ride) is refused by `handleSample`.
      recordingStartTimeRef.current = startedAt;
      clockRef.current = createRecordingClock();
      clockRef.current.start(startedAt);
      manualPauseRef.current = { totalMs: 0, startedAt: null };
      setFinishResult(null);
      setNotice(null);
      setGpsError(null);
      setWaypoints([]);
      waypointsRef.current = [];
      // A fresh session must not inherit fixes from the previous ride: empty
      // the native buffer and rebuild the filter before the first sample of
      // this session is accepted.
      nativeBufferIndexRef.current = 0;
      nativeEngineRef.current = await hasNativeRecordingEngine();
      await clearNativeGpsBuffer();
      filterRef.current = createGpsFilter(type);
      setPhase('recording');
      phaseRef.current = 'recording';
      // Grab the wake lock before the location watcher starts so a screen lock
      // right after Start cannot suspend the first fixes.
      await startBackgroundService();
      await beginWatch();
    },
    [beginWatch, startBackgroundService],
  );

  const pause = useCallback(() => {
    if (phaseRef.current !== 'recording') return;
    const now = Date.now();
    clockRef.current.pause(now);
    manualPauseRef.current.startedAt = now;
    getAutoPause().reset();
    setPhase('paused');
    phaseRef.current = 'paused';
    // The HUD memo is keyed on the wall clock, so nudge it to show frozen values.
    setNowMs(now);
    persist();
    stopBackgroundService();
  }, [getAutoPause, persist, stopBackgroundService]);

  const resume = useCallback(async () => {
    if (phaseRef.current !== 'paused' && phaseRef.current !== 'auto-paused') return;
    const now = Date.now();
    getAutoPause().reset();
    const manual = manualPauseRef.current;
    if (manual.startedAt !== null) {
      manual.totalMs += Math.max(0, now - manual.startedAt);
      manual.startedAt = null;
    }
    clockRef.current.resume(now);
    setPhase('recording');
    phaseRef.current = 'recording';
    setNowMs(now);
    await startBackgroundService();
    await beginWatch();
  }, [beginWatch, getAutoPause, startBackgroundService]);

  const finish = useCallback(async (): Promise<FinishResult | null> => {
    if (phaseRef.current === 'idle' || phaseRef.current === 'finishing') return null;
    const stoppedAt = Date.now();
    clockRef.current.stop(stoppedAt);
    // Freeze the manual pause window at Finish too: the clock is stopped, so a
    // later Resume must fold this gap into the manual total instead of counting
    // it as recording time.
    const manual = manualPauseRef.current;
    if (manual.startedAt === null) {
      manual.startedAt = stoppedAt;
    } else {
      manual.totalMs += Math.max(0, stoppedAt - manual.startedAt);
      manual.startedAt = stoppedAt;
    }
    const manualPausedMs = manual.totalMs;
    // Replay everything the native service buffered *before* the service and
    // the watcher are stopped, then sweep once more afterwards so the fixes
    // recorded with the screen locked are never left behind. Both drains run
    // while the phase is still recording, so every fix is kept.
    await drainNativeBuffer();
    stopBackgroundService();
    await stopWatch();
    await drainNativeBuffer();
    setPhase('finishing');
    phaseRef.current = 'finishing';
    setNowMs(stoppedAt);

    const recorded = pointsRef.current;
    if (recorded.length < 2) {
      setPhase('paused');
      phaseRef.current = 'paused';
      setNotice('Rekaman terlalu pendek. Minimal 2 titik GPS yang sah diperlukan.');
      return null;
    }

    // Polish the trace before saving: the trailing stationary zig-zag is
    // collapsed and collinear points are dropped, real corners are untouched.
    // The cleaned GPS line is the final geometry; it is never re-routed, so a
    // flyover or an off-road trail keeps the path the athlete actually rode.
    const cleaned = cleanupRecordedPolyline(recorded);
    // A fix with no altitude keeps `null`: forcing it to `0` would read as sea
    // level and either erase a real climb or invent one at the next fix.
    const gpsTrack: TrackCoordinate[] = cleaned.map((point) => [
      point.lng,
      point.lat,
      point.ele !== null && Number.isFinite(point.ele) ? point.ele : null,
      point.time,
    ]);

    // Only the elevation profile and timestamps are added here; the horizontal
    // position of every point stays exactly as recorded.
    const enriched = await enrichRecordedTrack(gpsTrack);
    const coordinates = enriched.coordinates;

    // Phone altitude is noisy enough to invent hundreds of metres of climb; the
    // smoothed, deadbanded sum is only used when the DEM profile was unavailable.
    // Only fixes that actually carried an altitude feed the sum.
    const gpsAltitudes = cleaned
      .map((point) => point.ele)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const gpsAltitudeGain = smoothedElevationGain(gpsAltitudes);
    const elevationSource: ElevationSource =
      enriched.elevationSource === 'dem'
        ? 'dem'
        : gpsAltitudes.length >= 2
          ? 'gps'
          : 'unavailable';
    const usedGpsAltitude = elevationSource !== 'dem';

    const durationSeconds = resolveRecordingDurations({
      startedAt: clockRef.current.startedAt,
      stoppedAt,
      manualPausedMs,
      points: cleaned.map((point) => ({ lat: point.lat, lng: point.lng, time: point.time })),
    });

    const result: FinishResult = {
      coordinates,
      distanceMeters: enriched.distanceMeters,
      elevationGainMeters: usedGpsAltitude ? gpsAltitudeGain : enriched.elevationGainMeters,
      durationSeconds: durationSeconds.elapsedSeconds,
      movingSeconds: durationSeconds.movingSeconds,
      usedGpsAltitude,
      elevationSource,
      trackWarning: trackGapWarning(cleaned, durationSeconds.elapsedSeconds),
    };

    setFinishResult(result);
    setPhase('paused');
    phaseRef.current = 'paused';
    persist();
    setNotice(
      elevationSource === 'dem'
        ? 'Rekaman GPS asli disimpan dengan elevasi kontur.'
        : elevationSource === 'gps'
          ? 'Rekaman GPS asli disimpan. Elevasi kontur tidak tersedia, memakai elevasi GPS.'
          : 'Rekaman tersimpan tanpa data elevasi. Gunakan "Koreksi Elevasi" di detail aktivitas.',
    );
    return result;
  }, [drainNativeBuffer, stopWatch, persist, stopBackgroundService]);

  const resetAfterSave = useCallback(() => {
    stopBackgroundService();
    clearSession();
    void clearNativeGpsBuffer();
    nativeBufferIndexRef.current = 0;
    setPhase('idle');
    phaseRef.current = 'idle';
    setPoints([]);
    pointsRef.current = [];
    setWaypoints([]);
    waypointsRef.current = [];
    livePositionRef.current = null;
    filterRef.current = createGpsFilter(activityRef.current);
    autoPauseRef.current = createAutoPauseTracker(activityRef.current);
    setFinishResult(null);
    clockRef.current = createRecordingClock();
    lastFixTimeRef.current = null;
    liveFixTimeRef.current = 0;
    recordingStartTimeRef.current = 0;
    manualPauseRef.current = { totalMs: 0, startedAt: null };
  }, [stopBackgroundService]);

  const saveActivity = useCallback(async (title: string, rpe?: number | null, gearId?: string | null) => {
    if (!finishResult) throw new Error('Belum ada rekaman yang selesai diproses.');
    if (!isSupabaseConfigured) {
      throw new Error(
        'Server ALLMOVA belum dikonfigurasi. Hubungi admin aplikasi.',
      );
    }
    if (!user) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');

    const first = finishResult.coordinates[0];
    const startedAtEpoch = (first && timestampOf(first)) ?? clockRef.current.startedAt;
    const weather = first
      ? await fetchActivityWeather({
          latitude: first[1],
          longitude: first[0],
          startedAt: new Date(startedAtEpoch > 0 ? startedAtEpoch : Date.now()),
          timeoutMs: 3000,
        })
      : null;

    const payload = {
      title,
      activityType: activityRef.current,
      distanceMeters: finishResult.distanceMeters,
      elevationGain: finishResult.elevationGainMeters,
      elevationSource: finishResult.elevationSource,
      durationSeconds: finishResult.durationSeconds,
      coordinates: finishResult.coordinates,
      weather,
      rpe: rpe ?? null,
      waypoints: waypointsRef.current,
      gearId: gearId ?? null,
    };

    const queueForLater = () => {
      enqueueOfflineActivity(user.id, payload);
      invalidateHeatmapCache(user.id);
      resetAfterSave();
      setNotice(
        `Aktivitas "${title}" disimpan offline dan akan diunggah otomatis saat online.`,
      );
      if (previewRef.current) void beginWatch();
    };

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      queueForLater();
      return;
    }

    try {
      await saveRecordedActivity({ ...payload, userId: user.id });
      invalidateHeatmapCache(user.id);
      resetAfterSave();
      setNotice(`Aktivitas "${title}" tersimpan di Cloud ALLMOVA.`);
      if (previewRef.current) await beginWatch();
    } catch (cause) {
      if (isNetworkFailure(cause)) {
        queueForLater();
        return;
      }
      throw cause;
    }
  }, [finishResult, beginWatch, user, resetAfterSave]);

  const discardFinish = useCallback(() => {
    stopBackgroundService();
    setFinishResult(null);
    setNotice(null);
    setPhase('paused');
    phaseRef.current = 'paused';
    persist();
    // finish() stopped the watcher; restore the live dot for the paused session.
    if (previewRef.current) void beginWatch();
  }, [persist, beginWatch, stopBackgroundService]);

  // Offer a recovery whenever the Record tab mounts with a leftover backup.
  useEffect(() => {
    const saved = loadSession();
    if (saved) setPendingRestore(saved);
  }, []);

  const restoreSession = useCallback(async () => {
    const saved = pendingRestore;
    if (!saved) return;
    setPendingRestore(null);
    setActivityType(saved.activityType);
    activityRef.current = saved.activityType;
    setPoints(saved.points);
    pointsRef.current = saved.points;
    const restoredWaypoints = parseHikeWaypoints(saved.waypoints);
    setWaypoints(restoredWaypoints);
    waypointsRef.current = restoredWaypoints;
    const restoredAt = Date.now();
    clockRef.current = createRecordingClock();
    clockRef.current.restoreFrom({
      startedAt: saved.startedAt,
      activeMs: saved.activeMs,
      paused: saved.status !== 'recording',
      at: restoredAt,
    });
    // The stored session only knows its active total, so the wall-clock span
    // that was already excluded (auto-pause, app closed) becomes the manual
    // baseline. A recording session keeps counting from this moment on.
    const restoredElapsedMs = Math.max(0, restoredAt - saved.startedAt);
    manualPauseRef.current = {
      totalMs: Math.max(0, restoredElapsedMs - saved.activeMs),
      startedAt: saved.status === 'recording' ? null : restoredAt,
    };
    lastFixTimeRef.current = saved.points[saved.points.length - 1]?.time ?? null;
    liveFixTimeRef.current = 0;
    // The restored session starts at its own first point; anything older is a
    // leftover from another ride and must not be backfilled.
    recordingStartTimeRef.current = saved.startedAt;
    nativeEngineRef.current = await hasNativeRecordingEngine();
    filterRef.current = createGpsFilter(saved.activityType);
    filterRef.current.reset(saved.points);
    autoPauseRef.current = createAutoPauseTracker(saved.activityType);
    setFinishResult(null);
    setNotice(`Sesi dipulihkan (${saved.points.length} titik, tersimpan ${formatSavedAt(saved.savedAt)}).`);

    if (saved.status === 'recording') {
      setPhase('recording');
      phaseRef.current = 'recording';
      await startBackgroundService();
      await beginWatch();
    } else {
      setPhase('paused');
      phaseRef.current = 'paused';
    }
  }, [pendingRestore, beginWatch, startBackgroundService]);

  const dismissRestore = useCallback(() => {
    clearSession();
    setPendingRestore(null);
  }, []);

  const metrics = useMemo<LiveMetrics>(() => {
    const line: LngLat[] = points.map((point) => [point.lng, point.lat]);
    const distanceMeters = totalDistanceMeters(line);
    const activeSeconds = Math.floor(currentActiveMs() / 1000);
    const instant = currentSpeedKmh({
      points,
      lastFixTime: lastFixTimeRef.current,
      now: nowMs,
    });
    const average = averageSpeedKmh(distanceMeters, activeSeconds);

    return {
      activeSeconds,
      distanceMeters,
      currentSpeedKmh: instant,
      averageSpeedKmh: average,
      currentPace: formatPace(paceSecondsPerKm(instant)),
      averagePace: formatPace(paceSecondsPerKm(average)),
    };
  }, [points, nowMs, currentActiveMs]);

  const track = useMemo<LngLatEle[]>(
    () => points.map((point) => [point.lng, point.lat, point.ele ?? 0]),
    [points],
  );

  const formatted = useMemo(
    () => ({
      duration: formatDuration(metrics.activeSeconds),
      distance: formatDistanceKm(metrics.distanceMeters),
      currentSpeed: formatSpeed(metrics.currentSpeedKmh),
      averageSpeed: formatSpeed(metrics.averageSpeedKmh),
      currentPace: metrics.currentPace,
      averagePace: metrics.averagePace,
    }),
    [metrics],
  );

  const changeActivityType = useCallback(
    (type: ActivityType) => {
      setActivityType(type);
      activityRef.current = type;
      getFilter().setActivityType(type);
      // The pause/resume thresholds are per sport, so the tracker is rebuilt.
      autoPauseRef.current = createAutoPauseTracker(type);
    },
    [getFilter],
  );

  /**
   * Locks the current GPS fix for a new waypoint. The sheet opens with this
   * snapshot, so saving a few seconds later still records the spot the athlete
   * was standing on — and the recording never pauses while they type.
   */
  const captureWaypointDraft = useCallback((): WaypointDraft | null => {
    if (activityRef.current !== 'hike') return null;
    if (phaseRef.current !== 'recording' && phaseRef.current !== 'auto-paused') return null;

    const recorded = pointsRef.current;
    const last = recorded[recorded.length - 1] ?? null;
    const live = livePositionRef.current;
    const lat = last?.lat ?? live?.lat ?? null;
    const lng = last?.lng ?? live?.lng ?? null;
    if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return null;
    }

    const elevation = last?.ele ?? live?.altitude ?? null;
    return {
      lat,
      lng,
      elevation: elevation !== null && Number.isFinite(elevation) ? elevation : null,
      distanceFromStart: totalDistanceMeters(
        recorded.map((point) => [point.lng, point.lat] as LngLat),
      ),
      elapsedSeconds: Math.floor(clockRef.current.activeMs(Date.now()) / 1000),
    };
  }, []);

  const addWaypoint = useCallback(
    (input: WaypointDraft & { name: string; category: HikeWaypointCategory }) => {
      const waypoint = createHikeWaypoint(input);
      const next = addHikeWaypoint(waypointsRef.current, waypoint);
      waypointsRef.current = next;
      setWaypoints(next);
      persist();
      return waypoint;
    },
    [persist],
  );

  const renameWaypoint = useCallback(
    (id: string, name: string) => {
      const next = renameHikeWaypoint(waypointsRef.current, id, name);
      if (next === waypointsRef.current) return;
      waypointsRef.current = next;
      setWaypoints(next);
      persist();
    },
    [persist],
  );

  const deleteWaypoint = useCallback(
    (id: string) => {
      const next = removeHikeWaypoint(waypointsRef.current, id);
      if (next.length === waypointsRef.current.length) return;
      waypointsRef.current = next;
      setWaypoints(next);
      persist();
    },
    [persist],
  );

  const setAutoPauseEnabled = useCallback(
    (enabled: boolean) => {
      autoPauseEnabledRef.current = enabled;
      setAutoPauseEnabledState(enabled);
      persistAutoPausePreference(enabled);
      // Turning the option off while auto-paused would otherwise strand the
      // session, because nothing is left to notice the speed rising again.
      if (!enabled && phaseRef.current === 'auto-paused') {
        const now = Date.now();
        getAutoPause().reset();
        clockRef.current.resume(now);
        setPhase('recording');
        phaseRef.current = 'recording';
        setNowMs(now);
      }
    },
    [getAutoPause],
  );

  return {
    phase,
    isRecording: phase === 'recording',
    isPaused: phase === 'paused',
    isAutoPaused: phase === 'auto-paused',
    isFinishing: phase === 'finishing',
    activityType,
    points,
    track,
    metrics,
    formatted,
    livePosition,
    gpsAccuracy,
    gpsError,
    pendingRestore,
    finishResult,
    notice,
    nativeTrackingActive,
    autoPauseEnabled,
    waypoints,
    autoPauseThresholdKmh: autoPauseSpeedKmh(activityType),
    start,
    pause,
    resume,
    finish,
    saveActivity,
    discardFinish,
    restoreSession,
    dismissRestore,
    startPreview,
    stopPreview,
    changeActivityType,
    captureWaypointDraft,
    addWaypoint,
    renameWaypoint,
    deleteWaypoint,
    setAutoPauseEnabled,
    dismissNotice: useCallback(() => setNotice(null), []),
  };
}

export type ActivityRecorderState = ReturnType<typeof useActivityRecorder>;
