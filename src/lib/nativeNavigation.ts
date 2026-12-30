import { guideRouteTurns, type GuideRoute, type RouteTurnDirection } from './guideRoute';
import type { ActivityType } from './valhalla';

/**
 * Payload the web layer hands to the native screen-off navigation engine.
 *
 * The native service (`NavigationEngine.java`) owns the projection, the
 * off-route hysteresis and the maneuver triggers, so the payload only carries
 * geometry + preferences. Everything here is pure, which keeps the React hook
 * testable without a Capacitor bridge.
 */
export type NativeNavigationTurn = {
  alongMeters: number;
  direction: RouteTurnDirection;
  instruction: string;
  streetName?: string;
};

export type NativeNavigationPayload = {
  /** Guide polyline as `[lat, lng]` pairs, latitude first. */
  coordinates: [number, number][];
  turns: NativeNavigationTurn[];
  activityType: ActivityType;
  /** Watch-mirrored notification cards. */
  notificationsEnabled: boolean;
  /** Indonesian TTS cues from the native `TextToSpeech` engine. */
  voiceEnabled: boolean;
};

export const NATIVE_NAVIGATION_MIN_POINTS = 2;

export type NativeNavigationOptions = {
  activityType?: ActivityType;
  notificationsEnabled?: boolean;
  voiceEnabled?: boolean;
};

/**
 * Picks only the range-checked points and the maneuvers of a guide route.
 *
 * Returns `null` for a route with fewer than two usable points, which is the
 * signal for the caller to clear the native route instead of sending a payload
 * the service would reject.
 */
export function buildNativeNavigationPayload(
  route: GuideRoute | null,
  options: NativeNavigationOptions = {},
): NativeNavigationPayload | null {
  if (!route) return null;

  const coordinates: [number, number][] = [];
  for (const [lat, lng] of route.coordinates ?? []) {
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    coordinates.push([lat, lng]);
  }
  if (coordinates.length < NATIVE_NAVIGATION_MIN_POINTS) return null;

  const turns: NativeNavigationTurn[] = guideRouteTurns(route)
    .filter((turn) => turn && Number.isFinite(turn.alongMeters))
    .map((turn) => ({
      alongMeters: Math.round(turn.alongMeters),
      direction: turn.direction,
      instruction: turn.instruction,
      ...(turn.streetName ? { streetName: turn.streetName } : {}),
    }));

  return {
    coordinates,
    turns,
    activityType: options.activityType ?? 'cycling',
    notificationsEnabled: options.notificationsEnabled ?? true,
    voiceEnabled: options.voiceEnabled ?? true,
  };
}
