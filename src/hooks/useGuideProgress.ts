'use client';

import { useEffect, useRef, useState } from 'react';
import { computeGuideProgress, type GuideProgress, type GuideRoute } from '@/lib/guideRoute';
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
    if (!active || !route || !smartwatchEnabled) return;
    void ensureTurnNotificationReady();
  }, [active, route, smartwatchEnabled]);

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

    if (voiceEnabled) {
      if (!wasOff && offRoute) announceRouteEvent('off-route');
      else if (wasOff && !offRoute) announceRouteEvent('back-on-route');
    }

    if (
      !arrivedRef.current &&
      progress.progress > 0.05 &&
      progress.distanceToFinishMeters <= ARRIVAL_RADIUS_METERS
    ) {
      arrivedRef.current = true;
      if (voiceEnabled) announceRouteEvent('arrived');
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

    setState({ ...progress, offRoute });
  }, [route, position, active, voiceEnabled, activityType, smartwatchEnabled]);

  return state;
}
