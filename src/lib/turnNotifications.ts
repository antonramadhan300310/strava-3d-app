import type { ActivityType } from './valhalla';
import {
  formatGuideDistance,
  turnArrow,
  turnDirectionLabel,
  type RouteTurn,
} from './guideRoute';

/**
 * Turn-by-turn alerts on the phone notification panel.
 *
 * Android mirrors a HIGH-importance notification to every paired wearable
 * (Wear OS, Garmin, Amazfit, Huawei, Mi Band, …), so one notification channel
 * and one fixed notification id are all the smartwatch integration needs — the
 * watch app itself never has to be installed or configured.
 *
 * The whole module is a graceful no-op on the web: no plugin, no notification.
 */

export const TURN_NOTIFICATION_CHANNEL_ID = 'allmova_navigation_turns';
export const TURN_NOTIFICATION_CHANNEL_NAME = 'Navigasi Belokan';
/** Fixed id: a new maneuver replaces the previous card instead of stacking. */
export const TURN_NOTIFICATION_ID = 44001;

export type TurnTrigger = { approach: number; execute: number };

/** A bike covers 150 m in ~20 s; on foot the junction is already visible at 50 m. */
export const TURN_TRIGGER_METERS: Record<ActivityType, TurnTrigger> = {
  cycling: { approach: 150, execute: 30 },
  run: { approach: 50, execute: 15 },
  walking: { approach: 50, execute: 15 },
  hike: { approach: 50, execute: 15 },
};

export type TurnTriggerStage = 'approach' | 'execute';

export function turnTriggerFor(activityType: ActivityType | string | null | undefined): TurnTrigger {
  if (
    activityType === 'cycling' ||
    activityType === 'run' ||
    activityType === 'walking' ||
    activityType === 'hike'
  ) {
    return TURN_TRIGGER_METERS[activityType];
  }
  return TURN_TRIGGER_METERS.cycling;
}

/** `approach` at the lead distance, `execute` right before the maneuver. */
export function turnTriggerStage(
  distanceMeters: number | null | undefined,
  activityType: ActivityType | string | null | undefined,
): TurnTriggerStage | null {
  if (typeof distanceMeters !== 'number' || !Number.isFinite(distanceMeters)) return null;
  if (distanceMeters < 0) return null;
  const trigger = turnTriggerFor(activityType);
  if (distanceMeters <= trigger.execute) return 'execute';
  if (distanceMeters <= trigger.approach) return 'approach';
  return null;
}

export type TurnNotificationEvent =
  | {
      kind: 'turn';
      stage: TurnTriggerStage;
      turnIndex: number;
      turn: RouteTurn;
      distanceMeters: number;
      remainingMeters: number;
    }
  | { kind: 'off-route'; remainingMeters: number }
  | { kind: 'back-on-route'; remainingMeters: number };

export type TurnTrackerState = {
  /** Highest stage already announced per turn key. */
  announced: Record<string, TurnTriggerStage>;
  offRoute: boolean;
  /** `null` until the first off-route alert of the session. */
  lastOffRouteAtMs: number | null;
};

/** Standing at a junction must not buzz the wrist once a second. */
export const TURN_OFF_ROUTE_COOLDOWN_MS = 60_000;

export function createTurnTrackerState(): TurnTrackerState {
  return { announced: {}, offRoute: false, lastOffRouteAtMs: null };
}

export type TurnTrackerInput = {
  activityType: ActivityType | string | null;
  nextTurnIndex: number | null;
  nextTurn: RouteTurn | null;
  distanceToNextTurnMeters: number | null;
  offRoute: boolean;
  remainingMeters: number;
  nowMs: number;
};

const STAGE_RANK: Record<TurnTriggerStage, number> = { approach: 1, execute: 2 };

export function turnTrackerKey(turnIndex: number, turn: RouteTurn): string {
  return `${turnIndex}@${Math.round(turn.alongMeters)}`;
}

/**
 * Pure anti-spam state machine: every turn fires at most twice (approach then
 * execute), a stage already announced is never repeated, and an off-route
 * alert is throttled by `TURN_OFF_ROUTE_COOLDOWN_MS`. Returning the next state
 * instead of mutating it keeps the caller (a React hook) in control of resets.
 */
export function advanceTurnNotifications(
  state: TurnTrackerState,
  input: TurnTrackerInput,
): { state: TurnTrackerState; events: TurnNotificationEvent[] } {
  const events: TurnNotificationEvent[] = [];
  const announced = { ...state.announced };

  const stage =
    input.nextTurn && input.nextTurnIndex !== null
      ? turnTriggerStage(input.distanceToNextTurnMeters, input.activityType)
      : null;

  if (stage && input.nextTurn && input.nextTurnIndex !== null) {
    const key = turnTrackerKey(input.nextTurnIndex, input.nextTurn);
    const announcedRank = announced[key] ? STAGE_RANK[announced[key]] : 0;
    if (announcedRank < STAGE_RANK[stage]) {
      announced[key] = stage;
      events.push({
        kind: 'turn',
        stage,
        turnIndex: input.nextTurnIndex,
        turn: input.nextTurn,
        distanceMeters: Math.max(0, input.distanceToNextTurnMeters ?? 0),
        remainingMeters: input.remainingMeters,
      });
    }
  }

  let lastOffRouteAtMs = state.lastOffRouteAtMs;
  if (input.offRoute && !state.offRoute) {
    const cooledDown =
      lastOffRouteAtMs === null || input.nowMs - lastOffRouteAtMs >= TURN_OFF_ROUTE_COOLDOWN_MS;
    if (cooledDown) {
      lastOffRouteAtMs = input.nowMs;
      events.push({ kind: 'off-route', remainingMeters: input.remainingMeters });
    }
  } else if (!input.offRoute && state.offRoute) {
    events.push({ kind: 'back-on-route', remainingMeters: input.remainingMeters });
  }

  return { state: { announced, offRoute: input.offRoute, lastOffRouteAtMs }, events };
}

/** `150m` — no space so the whole title fits a watch face. */
export function formatTurnNotificationDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '--';
  return `${Math.max(0, Math.round(meters))}m`;
}

export type TurnNotificationContent = { title: string; body: string };

export function buildTurnNotificationContent(
  event: TurnNotificationEvent,
): TurnNotificationContent {
  if (event.kind === 'off-route') {
    return {
      title: '⚠️ Keluar Jalur',
      body: `Kembali ke rute • Sisa ${formatGuideDistance(event.remainingMeters)}`,
    };
  }
  if (event.kind === 'back-on-route') {
    return { title: '✓ Kembali ke Rute', body: `Sisa ${formatGuideDistance(event.remainingMeters)}` };
  }

  const { turn, distanceMeters, remainingMeters } = event;
  const remaining = `Sisa ${formatGuideDistance(remainingMeters)}`;
  return {
    title: `${turnArrow(turn.direction)} ${formatTurnNotificationDistance(distanceMeters)} • ${turnDirectionLabel(turn.direction)}`,
    body: turn.streetName ? `${turn.streetName} • ${remaining}` : remaining,
  };
}

export const SMARTWATCH_TURNS_STORAGE_KEY = 'allmova_smartwatch_turns';

/** On unless the rider turned it off; guiding is the only consumer. */
export function loadSmartwatchTurnsEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(SMARTWATCH_TURNS_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setSmartwatchTurnsEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SMARTWATCH_TURNS_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Private mode without storage: the in-memory toggle still works.
  }
}

type LocalNotificationsPlugin = typeof import('@capacitor/local-notifications').LocalNotifications;

async function getLocalNotifications(): Promise<LocalNotificationsPlugin | null> {
  if (typeof window === 'undefined') return null;
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return null;
    const { LocalNotifications } = await import('@capacitor/local-notifications');
    return LocalNotifications;
  } catch {
    return null;
  }
}

/** Capacitor rejects with an Error whose `message` is the native reason. */
function describeNotificationError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'Kesalahan tidak diketahui.';
}

export type TurnChannelOutcome = { ready: boolean; error: string | null };

/**
 * Android 8+ only mirrors a notification to a watch when its channel is
 * IMPORTANCE_HIGH, so the navigation channel is registered before the first
 * alert. iOS and Android < 8 have no channels and use the system default.
 */
export async function ensureTurnNotificationChannel(
  plugin: LocalNotificationsPlugin,
): Promise<TurnChannelOutcome> {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return { ready: false, error: null };
    await plugin.createChannel({
      id: TURN_NOTIFICATION_CHANNEL_ID,
      name: TURN_NOTIFICATION_CHANNEL_NAME,
      description: 'Belokan navigasi Follow Route ALLMOVA (mirror ke smartwatch)',
      importance: 4,
      visibility: 1,
      sound: 'default',
      vibration: true,
      lights: true,
      lightColor: '#B9F51E',
    });
    return { ready: true, error: null };
  } catch (error) {
    const message = describeNotificationError(error);
    return { ready: false, error: /not available/i.test(message) ? null : message };
  }
}

let readyPromise: Promise<boolean> | null = null;

async function prepareTurnNotifications(): Promise<boolean> {
  const plugin = await getLocalNotifications();
  if (!plugin) return false;
  await ensureTurnNotificationChannel(plugin);
  try {
    const current = await plugin.checkPermissions();
    if (current.display === 'granted') return true;
    const requested = await plugin.requestPermissions();
    return requested.display === 'granted';
  } catch {
    return false;
  }
}

/** Channel + permission, resolved once per guiding session. */
export async function ensureTurnNotificationReady(): Promise<boolean> {
  if (!readyPromise) readyPromise = prepareTurnNotifications();
  return readyPromise;
}

/** Re-arms the permission check when a new guide session starts. */
export function resetTurnNotificationReady(): void {
  readyPromise = null;
}

export type TurnPermissionResult = { supported: boolean; granted: boolean; error: string | null };

/** Explicit request behind the HUD toggle, so the dialog is user-initiated. */
export async function requestTurnNotificationPermission(): Promise<TurnPermissionResult> {
  const plugin = await getLocalNotifications();
  if (!plugin) return { supported: false, granted: false, error: null };

  await ensureTurnNotificationChannel(plugin);
  try {
    const current = await plugin.checkPermissions();
    if (current.display === 'granted') {
      readyPromise = Promise.resolve(true);
      return { supported: true, granted: true, error: null };
    }
    const requested = await plugin.requestPermissions();
    const granted = requested.display === 'granted';
    readyPromise = Promise.resolve(granted);
    return {
      supported: true,
      granted,
      error: granted ? null : 'Izin notifikasi ditolak.',
    };
  } catch (error) {
    return { supported: true, granted: false, error: describeNotificationError(error) };
  }
}

/** One card at a time: the new maneuver replaces the previous notification. */
export async function postTurnNotification(event: TurnNotificationEvent): Promise<boolean> {
  const plugin = await getLocalNotifications();
  if (!plugin) return false;
  if (!(await ensureTurnNotificationReady())) return false;

  const content = buildTurnNotificationContent(event);
  try {
    await plugin.cancel({ notifications: [{ id: TURN_NOTIFICATION_ID }] });
    await plugin.schedule({
      notifications: [
        {
          id: TURN_NOTIFICATION_ID,
          title: content.title,
          body: content.body,
          channelId: TURN_NOTIFICATION_CHANNEL_ID,
          autoCancel: true,
          ongoing: false,
        },
      ],
    });
    return true;
  } catch {
    // A dropped notification must never interrupt the ride.
    return false;
  }
}

/** Removes the lingering watch card when guiding stops. */
export async function clearTurnNotification(): Promise<void> {
  const plugin = await getLocalNotifications();
  if (!plugin) return;
  try {
    await plugin.cancel({ notifications: [{ id: TURN_NOTIFICATION_ID }] });
  } catch {
    // Nothing posted is the normal case.
  }
}
