'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BEACON_LOGIN_REQUIRED_MESSAGE,
  BEACON_START_FAILED_MESSAGE,
  BEACON_UPDATE_INTERVAL_MS,
  createBeaconToken,
  downsampleLatLngPoints,
  downsamplePlannedRoute,
  finishBeaconSession,
  readBatteryPercent,
  startBeaconSession,
  updateBeaconSession,
  type BeaconLatLng,
  type BeaconStatus,
} from '@/lib/beaconService';
import type { ActivityType } from '@/lib/valhalla';

export type BeaconPhase = 'idle' | 'recording' | 'paused' | 'auto-paused' | 'finishing';

type BeaconPoint = { lat: number; lng: number };

export type UseBeaconInput = {
  userId: string | null;
  displayName?: string | null;
  activityType: ActivityType;
  phase: BeaconPhase;
  points: readonly BeaconPoint[];
  livePosition: BeaconPoint | null;
  distanceMeters: number;
  durationSeconds: number;
  speedKmh: number;
  /** Non-null once the recorder has finished polishing the track. */
  finished: boolean;
  plannedRoute?: readonly BeaconLatLng[] | null;
};

export type BeaconSession = {
  token: string;
  shareUrl: string;
  status: BeaconStatus;
  startedAt: number;
};

const BATTERY_CACHE_MS = 30000;

function finite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function statusForPhase(phase: BeaconPhase): BeaconStatus {
  return phase === 'paused' || phase === 'auto-paused' ? 'paused' : 'active';
}

/**
 * ALLMOVA Beacon for the Record screen.
 *
 * Updates ride on the GPS callback (`livePosition` changes) instead of a second
 * timer, and are throttled to one write per 18 s. Each write carries the whole
 * track, so a lost signal never leaves a hole: when the network comes back the
 * next write catches up automatically.
 */
export function useBeacon(input: UseBeaconInput) {
  const [session, setSession] = useState<BeaconSession | null>(null);
  const [starting, setStarting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const sessionRef = useRef<BeaconSession | null>(null);
  const lastSentAtRef = useRef(0);
  const inFlightRef = useRef(false);
  /** A forced status write that arrived while another write was in flight. */
  const pendingStatusRef = useRef<BeaconStatus | null>(null);
  const sendRef = useRef<(status: BeaconStatus, force?: boolean) => Promise<boolean>>(
    async () => false,
  );
  const finishedRef = useRef(false);
  const batteryRef = useRef<{ value: number | null; at: number }>({ value: null, at: 0 });

  const snapshotRef = useRef({
    lat: null as number | null,
    lng: null as number | null,
    speedKmh: 0,
    distanceM: 0,
    durationSec: 0,
    trackPoints: [] as BeaconLatLng[],
    plannedRoute: null as BeaconLatLng[] | null,
    activityType: input.activityType,
    displayName: input.displayName ?? null,
    userId: input.userId,
  });

  const lastPoint = input.points[input.points.length - 1] ?? null;
  const lat = finite(lastPoint?.lat) ?? finite(input.livePosition?.lat);
  const lng = finite(lastPoint?.lng) ?? finite(input.livePosition?.lng);

  snapshotRef.current = {
    lat,
    lng,
    speedKmh: finite(input.speedKmh) ?? 0,
    distanceM: finite(input.distanceMeters) ?? 0,
    durationSec: finite(input.durationSeconds) ?? 0,
    trackPoints: downsampleLatLngPoints(input.points.map((point) => [point.lat, point.lng])),
    plannedRoute: input.plannedRoute ? downsamplePlannedRoute(input.plannedRoute) : null,
    activityType: input.activityType,
    displayName: input.displayName ?? null,
    userId: input.userId,
  };

  const publish = useCallback((next: BeaconSession | null) => {
    sessionRef.current = next;
    setSession(next);
  }, []);

  const readBattery = useCallback(async (): Promise<number | null> => {
    const cached = batteryRef.current;
    const now = Date.now();
    if (now - cached.at < BATTERY_CACHE_MS) return cached.value;
    const value = await readBatteryPercent();
    batteryRef.current = { value, at: now };
    return value;
  }, []);

  const sendUpdate = useCallback(
    async (status: BeaconStatus, force = false): Promise<boolean> => {
      const current = sessionRef.current;
      if (!current || current.status === 'finished') return false;
      const now = Date.now();
      // Throttle on every attempt, successful or not: while offline there is no
      // point hammering Supabase, and the next allowed write carries everything.
      if (!force && now - lastSentAtRef.current < BEACON_UPDATE_INTERVAL_MS) return false;
      if (inFlightRef.current) {
        if (force) pendingStatusRef.current = status;
        return false;
      }

      lastSentAtRef.current = now;
      inFlightRef.current = true;
      setSyncing(true);
      const snapshot = snapshotRef.current;
      try {
        const batteryPct = await readBattery();
        const result = await updateBeaconSession(current.token, {
          lat: snapshot.lat,
          lng: snapshot.lng,
          speedKmh: snapshot.speedKmh,
          distanceM: snapshot.distanceM,
          durationSec: snapshot.durationSec,
          batteryPct,
          trackPoints: snapshot.trackPoints,
          status,
        });
        if (result.ok) setLastSyncAt(Date.now());
        if (current.status !== status) {
          const next = { ...current, status };
          sessionRef.current = next;
          setSession(next);
        }
        return result.ok;
      } finally {
        inFlightRef.current = false;
        setSyncing(false);
        const pending = pendingStatusRef.current;
        pendingStatusRef.current = null;
        // A Pause/Resume that landed mid-write must not wait for the next fix.
        if (pending && pending !== sessionRef.current?.status) {
          void sendRef.current(pending, true);
        }
      }
    },
    [readBattery],
  );

  sendRef.current = sendUpdate;

  const finish = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    if (!current || finishedRef.current) return;
    finishedRef.current = true;
    const snapshot = snapshotRef.current;
    const batteryPct = await readBattery();
    await finishBeaconSession(current.token, {
      lat: snapshot.lat,
      lng: snapshot.lng,
      speedKmh: 0,
      distanceM: snapshot.distanceM,
      durationSec: snapshot.durationSec,
      batteryPct,
      trackPoints: snapshot.trackPoints,
    });
    const next = { ...current, status: 'finished' as const };
    sessionRef.current = next;
    setSession(next);
    setNotice('Beacon dihentikan. Link terakhir tetap bisa dibuka selama 24 jam.');
  }, [readBattery]);

  const start = useCallback(async (): Promise<void> => {
    if (sessionRef.current && sessionRef.current.status !== 'finished') return;
    const userId = snapshotRef.current.userId;
    if (!userId) {
      setNotice(BEACON_LOGIN_REQUIRED_MESSAGE);
      return;
    }

    setStarting(true);
    setNotice(null);
    finishedRef.current = false;
    lastSentAtRef.current = 0;

    const snapshot = snapshotRef.current;
    const token = createBeaconToken();
    try {
      const batteryPct = await readBattery();
      // The row is created here, with the position known at Start: the link
      // the user shares is readable before the first GPS update.
      const started = await startBeaconSession({
        token,
        userId,
        displayName: snapshot.displayName,
        activityType: snapshot.activityType,
        plannedRoute: snapshot.plannedRoute,
        position: {
          lat: snapshot.lat,
          lng: snapshot.lng,
          speedKmh: snapshot.speedKmh,
          distanceM: snapshot.distanceM,
          durationSec: snapshot.durationSec,
          batteryPct,
          trackPoints: snapshot.trackPoints,
        },
      });
      if (started.error || !started.created) {
        // Stay off: a link without a row would show an empty map forever.
        publish(null);
        setNotice(started.error ?? BEACON_START_FAILED_MESSAGE);
        return;
      }
      publish({
        token: started.token,
        shareUrl: started.shareUrl,
        status: 'active',
        startedAt: Date.now(),
      });
      // Later writes follow the GPS callback at the throttled interval.
      await sendUpdate('active', true);
    } catch {
      publish(null);
      setNotice(BEACON_START_FAILED_MESSAGE);
    } finally {
      setStarting(false);
    }
  }, [publish, readBattery, sendUpdate]);

  const stop = useCallback(async (): Promise<void> => {
    await finish();
  }, [finish]);

  const dismiss = useCallback((): void => {
    const current = sessionRef.current;
    if (current && current.status !== 'finished') void finishBeaconSession(current.token, {});
    finishedRef.current = false;
    lastSentAtRef.current = 0;
    setLastSyncAt(null);
    setNotice(null);
    publish(null);
  }, [publish]);

  // A GPS fix is the clock: throttled writes mean no extra timer and no extra
  // battery cost. `livePosition` gets a new identity for every fix.
  const prevLiveRef = useRef(input.livePosition);
  useEffect(() => {
    if (!sessionRef.current) return;
    if (input.livePosition === prevLiveRef.current) return;
    prevLiveRef.current = input.livePosition;
    void sendUpdate(statusForPhase(input.phase));
  }, [input.livePosition, input.phase, sendUpdate]);

  // Pause / resume / finish are immediate: the family should see the state
  // change without waiting for the throttled position write.
  useEffect(() => {
    const current = sessionRef.current;
    if (!current) return;
    if (input.finished) {
      void finish();
      return;
    }
    const desired = statusForPhase(input.phase);
    if (desired !== current.status) void sendUpdate(desired, true);
  }, [input.phase, input.finished, finish, sendUpdate]);

  // Signal returning or the app coming back to the foreground: catch up now
  // with the newest position plus every point collected while offline.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const catchUp = () => {
      if (!sessionRef.current) return;
      void sendUpdate(statusForPhase(input.phase), true);
    };
    const onVisible = () => {
      if (document.visibilityState === 'hidden') return;
      catchUp();
    };
    window.addEventListener('online', catchUp);
    window.addEventListener('focus', catchUp);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', catchUp);
      window.removeEventListener('focus', catchUp);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [input.phase, sendUpdate]);

  // Signing out (or an account switch) must not leave a beacon running for the
  // previous user.
  useEffect(() => {
    if (input.userId) return;
    const current = sessionRef.current;
    if (!current) return;
    void finishBeaconSession(current.token, {});
    finishedRef.current = false;
    publish(null);
  }, [input.userId, publish]);

  return {
    session,
    starting,
    syncing,
    lastSyncAt,
    notice,
    isActive: session !== null && session.status !== 'finished',
    isFinished: session?.status === 'finished',
    isPaused: session?.status === 'paused',
    start,
    stop,
    dismiss,
    clearNotice: useCallback(() => setNotice(null), []),
  };
}

export type BeaconState = ReturnType<typeof useBeacon>;
