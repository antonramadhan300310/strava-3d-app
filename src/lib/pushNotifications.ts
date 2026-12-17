import { requestOtaCheck, requestTabNavigation, type AppTab } from './appEvents';
import { getSupabaseClientOrNull } from './supabase';
import { readUserStorage, removeUserStorage, writeUserStorage } from './userStorage';

/**
 * FCM push for admin announcements.
 *
 * The Edge Function (`supabase/functions/send-announcement-push`) publishes the
 * notification; this module registers the device, stores the token and turns a
 * tap into the same in-app intent the notification bell uses.
 */

export const PUSH_CHANNEL_ID = 'allmova_general';
export const PUSH_CHANNEL_NAME = 'Notifikasi ALLMOVA';
export const PUSH_TOKEN_STORAGE_KEY = 'allmova_push_token_v1';

const PUSH_TABLE = 'user_push_tokens';
const PUSH_PLATFORMS = ['android', 'ios'] as const;

export type PushPlatform = (typeof PUSH_PLATFORMS)[number];
export type PushActionType = 'ota_check' | 'url' | 'tab';

export type PushTokenRow = {
  user_id: string;
  token: string;
  platform: PushPlatform;
  updated_at: string;
};

export type PushAction = {
  actionType: PushActionType | null;
  /** http(s) URL for `url`, tab key for `tab`, null otherwise. */
  actionUrl: string | null;
  tab: AppTab | null;
};

export type AnnouncementPushPayload = {
  title: string;
  body: string;
  data: Record<string, string>;
};

const TABS: AppTab[] = ['routes', 'record', 'activities'];
const ACTION_TYPES: PushActionType[] = ['ota_check', 'url', 'tab'];

/** FCM tokens are long opaque strings; anything with whitespace is malformed. */
export function isPushToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 20 &&
    value.length <= 4096 &&
    !/\s/.test(value)
  );
}

export function isSafePushUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\/[^\s]+$/i.test(value.trim());
}

/** `routes`, `/routes`, `#/routes` and `tab:routes` all resolve to the same tab. */
export function resolvePushTab(value: unknown): AppTab | null {
  if (typeof value !== 'string') return null;
  const normalised = value.trim().toLowerCase().replace(/^tab:/, '').replace(/^#?\/?/, '');
  return (TABS as string[]).includes(normalised) ? (normalised as AppTab) : null;
}

function readField(data: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

/**
 * Reads the `data` block of an FCM message. Unknown action types and unsafe
 * URLs are dropped so a malformed payload can never open an arbitrary scheme.
 */
export function parsePushActionData(
  data: Record<string, unknown> | null | undefined,
): PushAction {
  const empty: PushAction = { actionType: null, actionUrl: null, tab: null };
  if (!data || typeof data !== 'object') return empty;

  const rawType = readField(data, ['action_type', 'actionType']);
  const rawUrl = readField(data, ['action_url', 'actionUrl']);
  const type =
    typeof rawType === 'string' && (ACTION_TYPES as string[]).includes(rawType.trim().toLowerCase())
      ? (rawType.trim().toLowerCase() as PushActionType)
      : null;
  if (!type) return empty;

  if (type === 'ota_check') {
    return { actionType: type, actionUrl: null, tab: null };
  }
  if (type === 'url') {
    return isSafePushUrl(rawUrl)
      ? { actionType: type, actionUrl: rawUrl.trim(), tab: null }
      : empty;
  }
  const tab = resolvePushTab(rawUrl);
  return tab ? { actionType: type, actionUrl: tab, tab } : empty;
}

/**
 * The message body the Edge Function sends. Kept here so the client-side tests
 * and the function agree on field names (`action_type` / `action_url`).
 */
export function buildAnnouncementPushPayload(input: {
  title?: string | null;
  body?: string | null;
  actionType?: string | null;
  actionUrl?: string | null;
}): AnnouncementPushPayload | null {
  const title = (input.title ?? '').trim() || 'ALLMOVA';
  const body = (input.body ?? '').trim();
  if (!body) return null;

  const data: Record<string, string> = {};
  const type =
    typeof input.actionType === 'string' &&
    (ACTION_TYPES as string[]).includes(input.actionType.trim().toLowerCase())
      ? (input.actionType.trim().toLowerCase() as PushActionType)
      : null;

  if (type === 'ota_check') {
    data.action_type = 'ota_check';
  } else if (type === 'url' && isSafePushUrl(input.actionUrl)) {
    data.action_type = 'url';
    data.action_url = (input.actionUrl as string).trim();
  } else if (type === 'tab') {
    const tab = resolvePushTab(input.actionUrl);
    if (tab) {
      data.action_type = 'tab';
      data.action_url = tab;
    }
  }

  return { title, body, data };
}

/** FCM reports a dead device token as UNREGISTERED (or 404 NOT_FOUND). */
export function isUnregisteredTokenError(status: number, payload: unknown): boolean {
  if (status === 404) return true;
  try {
    return JSON.stringify(payload ?? '').includes('UNREGISTERED');
  } catch {
    return false;
  }
}

export function buildPushTokenRow(
  userId: string | null | undefined,
  token: unknown,
  platform: string = 'android',
  now: number = Date.now(),
): PushTokenRow | null {
  if (!userId || !isPushToken(token)) return null;
  const normalisedPlatform = (PUSH_PLATFORMS as readonly string[]).includes(platform)
    ? (platform as PushPlatform)
    : 'android';
  return {
    user_id: userId,
    token,
    platform: normalisedPlatform,
    updated_at: new Date(now).toISOString(),
  };
}

/**
 * Stores the device token for the signed-in account. `token` is globally
 * unique. A normal logout already deletes the row; the delete-then-insert retry
 * covers an APK update or a crashed session. RLS only lets the owner remove a
 * row, so a token still held by another account needs that account's logout.
 */
export async function savePushToken(
  userId: string | null | undefined,
  token: unknown,
): Promise<boolean> {
  const row = buildPushTokenRow(userId, token);
  if (!row) return false;
  const supabase = getSupabaseClientOrNull();
  if (!supabase) return false;

  try {
    const { error } = await supabase
      .from(PUSH_TABLE)
      .upsert(row, { onConflict: 'token' });
    if (!error) {
      writeUserStorage(PUSH_TOKEN_STORAGE_KEY, row.user_id, row.token);
      return true;
    }

    await supabase.from(PUSH_TABLE).delete().eq('token', row.token);
    const { error: insertError } = await supabase.from(PUSH_TABLE).insert(row);
    if (insertError) return false;
    writeUserStorage(PUSH_TOKEN_STORAGE_KEY, row.user_id, row.token);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes this device's token before the session ends. A network failure is
 * ignored: the account stays signed out locally and the server row is cleaned
 * up by the next registration (the token is unique) or by the Edge Function.
 */
export async function releasePushToken(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const token = readUserStorage(PUSH_TOKEN_STORAGE_KEY, userId);
  removeUserStorage(PUSH_TOKEN_STORAGE_KEY, userId);
  if (!isPushToken(token)) return;

  const supabase = getSupabaseClientOrNull();
  if (!supabase) return;
  try {
    await supabase.from(PUSH_TABLE).delete().eq('token', token).eq('user_id', userId);
  } catch {
    // Offline logout must still work.
  }
}

export async function handlePushActionData(
  data: Record<string, unknown> | null | undefined,
): Promise<void> {
  const action = parsePushActionData(data);
  if (action.actionType === 'ota_check') {
    requestOtaCheck();
    return;
  }
  if (action.actionType === 'url' && action.actionUrl) {
    const { openAnnouncementUrl } = await import('./announcementActions');
    await openAnnouncementUrl(action.actionUrl);
    return;
  }
  if (action.actionType === 'tab' && action.tab) {
    requestTabNavigation(action.tab);
  }
}

type PushNotificationsPlugin = typeof import('@capacitor/push-notifications').PushNotifications;

type AllmovaNotificationsPlugin = {
  isFirebaseConfigured(): Promise<{ configured?: boolean; reason?: string }>;
  /** Runs `PushNotifications.register()` inside a native try/catch. */
  registerForPush(): Promise<void>;
};

export type FirebaseStatus = {
  /** true = ready, false = known-unavailable, null = could not be determined. */
  configured: boolean | null;
  reason: string | null;
};

/**
 * Normalises the native readiness probe. A malformed or missing payload means
 * "unknown" (`configured: null`), which never enables registration.
 */
export function parseFirebaseStatus(result: unknown): FirebaseStatus {
  if (!result || typeof result !== 'object') return { configured: null, reason: null };
  const value = result as { configured?: unknown; reason?: unknown };
  const reason =
    typeof value.reason === 'string' && value.reason.trim() ? value.reason.trim() : null;
  if (value.configured === true) return { configured: true, reason: reason ?? 'ready' };
  if (value.configured === false) return { configured: false, reason: reason ?? 'not_configured' };
  return { configured: null, reason };
}

/**
 * FCM may only be registered when the APK was built with `google-services.json`.
 * Without it the native `register()` call throws
 * `Default FirebaseApp is not initialized` on Capacitor's plugin thread, which
 * force-closes the app and cannot be caught from JavaScript. Older APKs have no
 * guard plugin, so `null` means "unknown" and registration is skipped rather than
 * risking a crash.
 */
export function canRegisterForPush(
  isNativePlatform: boolean,
  firebaseConfigured: boolean | null,
): boolean {
  return isNativePlatform && firebaseConfigured === true;
}

async function readFirebaseStatus(): Promise<FirebaseStatus> {
  try {
    const { Capacitor, registerPlugin } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return { configured: false, reason: 'web' };
    const plugin = registerPlugin<AllmovaNotificationsPlugin>('AllmovaNotifications');
    return parseFirebaseStatus(await plugin.isFirebaseConfigured());
  } catch (cause) {
    console.warn('[push] pemeriksaan konfigurasi Firebase tidak tersedia', cause);
    return { configured: null, reason: null };
  }
}

async function ensureChannel(PushNotifications: PushNotificationsPlugin): Promise<void> {
  try {
    await PushNotifications.createChannel({
      id: PUSH_CHANNEL_ID,
      name: PUSH_CHANNEL_NAME,
      description: 'Pengumuman dan pembaruan dari admin ALLMOVA',
      importance: 4,
      visibility: 1,
      lights: true,
      lightColor: '#B9F51E',
    });
  } catch {
    // iOS has no channels; the notification still arrives.
  }
}

export type StartPushOptions = {
  userId: string;
  /** Called when a push arrives while the app is open (bell badge refresh). */
  onAnnouncementPush?: () => void;
};

/**
 * Native-only registration. Resolves with an unsubscribe function; on the web,
 * without an account or without permission it resolves to a no-op.
 */
export async function startPushNotifications(
  options: StartPushOptions,
): Promise<() => void> {
  const noop = () => undefined;
  if (!options.userId || typeof window === 'undefined') return noop;

  const handles: { remove: () => Promise<void> }[] = [];
  try {
    const { Capacitor, registerPlugin } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return noop;

    const status = await readFirebaseStatus();
    if (!canRegisterForPush(true, status.configured)) {
      console.warn(
        `[push] FCM dinonaktifkan (${status.reason ?? 'unknown'}): google-services.json tidak terpasang pada APK ini.`,
      );
      return noop;
    }

    const { PushNotifications } = await import('@capacitor/push-notifications');
    await ensureChannel(PushNotifications);

    const permission = await PushNotifications.requestPermissions();
    if (permission.receive !== 'granted') return noop;

    handles.push(
      await PushNotifications.addListener('registration', (token) => {
        void savePushToken(options.userId, token.value);
      }),
      await PushNotifications.addListener('registrationError', (error) => {
        console.warn('[push] registrasi FCM gagal', error);
      }),
      await PushNotifications.addListener('pushNotificationReceived', () => {
        options.onAnnouncementPush?.();
      }),
      await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
        void handlePushActionData(
          (action.notification?.data ?? null) as Record<string, unknown> | null,
        );
      }),
    );

    try {
      // `PushNotifications.register()` throws on Capacitor's plugin thread when
      // Firebase is missing, and the bridge rethrows that as an uncaught
      // RuntimeException. The native wrapper catches it and rejects instead.
      const guard = registerPlugin<AllmovaNotificationsPlugin>('AllmovaNotifications');
      await guard.registerForPush();
    } catch (cause) {
      console.warn('[push] registrasi FCM gagal', cause);
      for (const handle of handles) {
        try {
          void handle.remove();
        } catch {
          // Nothing left to clean up.
        }
      }
      return noop;
    }

    return () => {
      for (const handle of handles) {
        try {
          void handle.remove();
        } catch {
          // A listener removed by the plugin already is fine.
        }
      }
    };
  } catch (cause) {
    console.warn('[push] notifikasi push tidak tersedia', cause);
    for (const handle of handles) {
      try {
        void handle.remove();
      } catch {
        // Nothing left to clean up.
      }
    }
    return noop;
  }
}
