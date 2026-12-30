'use client';

import { useEffect, useRef, useState } from 'react';
import { computeGuideProgress, type GuideProgress, type GuideRoute } from '@/lib/guideRoute';
import { buildNativeNavigationPayload } from '@/lib/nativeNavigation';
import {
  clearNativeNavigationRoute,
  hasNativeNavigation,
  setNativeNavigationRoute,
  updateNativeNavigationPrefs,
} from '@/lib/nativeTrackingService';
import { announceRouteEvent, announceTurnCue, resetRouteVoiceSession } from '@/lib/routeVoice';
import {
  advanceTurnNotifications,
  clearTurnNotification,
  createTurnTrackerState,
  ensureTurnNotificationReady,
  postTurnNotification,
  resetTurnNotificationReady,
} from '@/lib/turnNotifications';
import type { ActivityType } from '@/lib/valhalla';

export const OFF_ROUTE_ENTER_METERS = 45;
export const OFF_ROUTE_EXIT_METERS = 35;
export const ARRIVAL_RADIUS_METERS = 30;

export type GuideProgressState = GuideProgress & { offRoute: boolean };

export type GuideProgressOptions = {
  /** Picks the turn lead distance: 150/30 m cycling, 50/15 m on foot. */
  activityType?: ActivityType;
  /** The HUD "Notifikasi Jam" toggle; off means no watch card is posted. */
  smartwatchEnabled?: boolean;
};

/**
 * Tracks the rider against the guide polyline. Off-route uses hysteresis
 * (enter at 45 m, leave at 35 m) so the pill does not flicker on GPS noise.
 *
 * Turn alerts run through the pure `advanceTurnNotifications` state machine, so
 * each maneuver fires at most twice and an off-route ping is throttled to once
 * per minute.
 *
 * On an APK that ships the native screen-off engine (`hasNativeNavigation()`)
 * the foreground service owns the notifications and the voice, because a frozen
 * WebView cannot keep guiding with the screen off. The route and both toggles
 * are pushed to the service and the JS alerts stay silent, so a phone with the
 * screen on never buzzes or speaks twice. The returned state is unchanged, so
 * `GuideHud` keeps updating from the JS progress.
 */
export function useGuideProgress(
  route: GuideRoute | null,
  position: { lat: number; lng: number } | null,
  active: boolean,
  voiceEnabled: boolean,
  options: GuideProgressOptions = {},
): GuideProgressState | null {
  const { activityType = 'cycling', smartwatchEnabled = false } = options;
  const [state, setState] = useState<GuideProgressState | null>(null);
  const offRouteRef = useRef(false);
  const arrivedRef = useRef(false);
  const trackerRef = useRef(createTurnTrackerState());
  /** The capability cannot change while the bundle is loaded. */
  const [nativeEngine, setNativeEngine] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void hasNativeNavigation().then((available) => {
      if (!cancelled) setNativeEngine(available);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    offRouteRef.current = false;
    arrivedRef.current = false;
    trackerRef.current = createTurnTrackerState();
    setState(null);
    resetRouteVoiceSession();
    resetTurnNotificationReady();
    void clearTurnNotification();
  }, [route?.id, active]);

  // Prime the channel + permission before the first maneuver, not at it.
  useEffect(() => {
    if (!active || !route || !smartwatchEnabled || nativeEngine) return;
    void ensureTurnNotificationReady();
  }, [active, route, smartwatchEnabled, nativeEngine]);

  // Fase B: hand the session to the native engine, and drop it on a route
  // change, on stop or on unmount so the service never guides a stale road.
  useEffect(() => {
    if (!nativeEngine) return;

    if (!active || !route) {
      void clearNativeNavigationRoute();
      return;
    }

    const payload = buildNativeNavigationPayload(route, {
      activityType,
      notificationsEnabled: smartwatchEnabled,
      voiceEnabled,
    });
    if (!payload) {
      void clearNativeNavigationRoute();
      return;
    }
    void setNativeNavigationRoute(payload);
  }, [nativeEngine, active, route, activityType, smartwatchEnabled, voiceEnabled]);

  // The toggles also change on their own (HUD "Suara"/"Notifikasi Jam"), so the
  // preferences get their own lightweight pass.
  useEffect(() => {
    if (!nativeEngine || !active || !route) return;
    void updateNativeNavigationPrefs({ notificationsEnabled: smartwatchEnabled, voiceEnabled });
  }, [nativeEngine, active, route, smartwatchEnabled, voiceEnabled]);

  useEffect(() => {
    if (!nativeEngine) return;
    return () => {
      void clearNativeNavigationRoute();
    };
  }, [nativeEngine]);

  useEffect(() => {
    if (!route || !position || !active) {
      setState(null);
      return;
    }

    const progress = computeGuideProgress(route, position);
    if (!progress) return;

    const wasOff = offRouteRef.current;
    let offRoute = wasOff;
    if (!wasOff && progress.distanceToRouteMeters > OFF_ROUTE_ENTER_METERS) offRoute = true;
    else if (wasOff && progress.distanceToRouteMeters <= OFF_ROUTE_EXIT_METERS) offRoute = false;
    offRouteRef.current = offRoute;

    if (voiceEnabled && !nativeEngine) {
      if (!wasOff && offRoute) announceRouteEvent('off-route');
      else if (wasOff && !offRoute) announceRouteEvent('back-on-route');
    }

    if (
      !arrivedRef.current &&
      progress.progress > 0.05 &&
      progress.distanceToFinishMeters <= ARRIVAL_RADIUS_METERS
    ) {
      arrivedRef.current = true;
      if (voiceEnabled && !nativeEngine) announceRouteEvent('arrived');
    }

    // A turn alert while off the route would only confirm the wrong road: the
    // off-route ping speaks instead, and the turn re-arms once back on the line.
    const advanced = advanceTurnNotifications(trackerRef.current, {
      activityType,
      nextTurnIndex: offRoute ? null : progress.nextTurnIndex,
      nextTurn: offRoute ? null : progress.nextTurn,
      distanceToNextTurnMeters: offRoute ? null : progress.distanceToNextTurnMeters,
      offRoute,
      remainingMeters: progress.remainingMeters,
      nowMs: Date.now(),
    });
    trackerRef.current = advanced.state;

    // The native service already posted/spoke these; re-firing them here would
    // double every alert while the screen is on.
    if (!nativeEngine) {
      for (const event of advanced.events) {
        if (smartwatchEnabled) void postTurnNotification(event);
        if (voiceEnabled && event.kind === 'turn') {
          announceTurnCue({
            direction: event.turn.direction,
            stage: event.stage,
            distanceMeters: event.distanceMeters,
            streetName: event.turn.streetName,
          });
        }
      }
    }

    setState({ ...progress, offRoute });
  }, [route, position, active, voiceEnabled, activityType, smartwatchEnabled, nativeEngine]);

  return state;
}
