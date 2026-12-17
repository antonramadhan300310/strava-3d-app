import type { PermissionState } from '@capacitor/core';
import { readUserStorage, writeUserStorage } from './userStorage';
import type { Weekday } from '@capacitor/local-notifications';

/**
 * Local weekly workout reminders (`@capacitor/local-notifications`).
 *
 * Everything is computed on the device: the schedule is handed to Android's
 * AlarmManager, so a reminder fires without a network connection and without
 * the app running. Preferences are per-account localStorage.
 */

export const WORKOUT_REMINDER_STORAGE_KEY = 'tracker3d_workout_reminder_v1';
/** Stable ids so re-scheduling replaces the previous alarms. */
export const REMINDER_NOTIFICATION_ID_BASE = 4310;
export const REMINDER_TEST_NOTIFICATION_ID = 99001;
export const REMINDER_TEST_DELAY_MS = 3000;
/**
 * A dedicated channel so Android cannot reuse the plugin's old, silent
 * `IMPORTANCE_DEFAULT` channel. `v2` also bypasses an already-created channel
 * whose importance the user may have lowered.
 */
export const WORKOUT_REMINDER_CHANNEL_ID = 'allmova_workout_reminder_v2';
export const WORKOUT_REMINDER_CHANNEL_NAME = 'Pengingat Olahraga';

export type WorkoutReminderSettings = {
  enabled: boolean;
  hour: number;
  minute: number;
  /** ISO weekdays: 1 = Monday … 7 = Sunday, sorted and unique. */
  weekdays: number[];
};

export const WORKOUT_REMINDER_DAYS: { value: number; short: string; label: string }[] = [
  { value: 1, short: 'Sen', label: 'Senin' },
  { value: 2, short: 'Sel', label: 'Selasa' },
  { value: 3, short: 'Rab', label: 'Rabu' },
  { value: 4, short: 'Kam', label: 'Kamis' },
  { value: 5, short: 'Jum', label: 'Jumat' },
  { value: 6, short: 'Sab', label: 'Sabtu' },
  { value: 7, short: 'Min', label: 'Minggu' },
];

export const DEFAULT_WORKOUT_REMINDER: WorkoutReminderSettings = {
  enabled: false,
  hour: 6,
  minute: 0,
  weekdays: [1, 2, 3, 4, 5],
};

export type ReminderNotification = {
  id: number;
  title: string;
  body: string;
  channelId: string;
  schedule: {
    on: { weekday: number; hour: number; minute: number };
    repeats: boolean;
    allowWhileIdle: boolean;
  };
};

export type TestReminderNotification = {
  id: number;
  title: string;
  body: string;
  channelId: string;
  /** No `allowWhileIdle`: on Android 12+ without exact-alarm access the plugin
   * would switch to the rate-limited `setAndAllowWhileIdle`, delaying a 3 s
   * test by up to 9 minutes. */
  schedule: { at: Date };
};

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === 'string' ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

/** Accepts `6:00`, `06:00` and `06.00`; anything else is rejected. */
export function parseReminderTime(value: unknown): { hour: number; minute: number } | null {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{1,2})[:.](\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

export function formatReminderTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function sanitizeWorkoutReminder(
  raw: unknown,
  fallback: WorkoutReminderSettings = DEFAULT_WORKOUT_REMINDER,
): WorkoutReminderSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback };
  const value = raw as Record<string, unknown>;

  const fromTime = parseReminderTime(value.time);
  const hour = fromTime?.hour ?? clampInteger(value.hour, 0, 23, fallback.hour);
  const minute = fromTime?.minute ?? clampInteger(value.minute, 0, 59, fallback.minute);

  let weekdays: number[] | null = null;
  if (Array.isArray(value.weekdays)) {
    weekdays = Array.from(
      new Set(
        value.weekdays
          .map((day) => (typeof day === 'string' ? Number(day.trim()) : day))
          .filter(
            (day): day is number =>
              typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 7,
          ),
      ),
    ).sort((a, b) => a - b);
  }

  return {
    enabled: value.enabled === true,
    hour,
    minute,
    weekdays: weekdays ?? [...fallback.weekdays],
  };
}

/** JS `getDay()` is 0 = Sunday; ISO weekday is 1 = Monday … 7 = Sunday. */
export function isoWeekday(date: Date): number {
  const day = date.getDay();
  return day === 0 ? 7 : day;
}

/** Capacitor's `weekday` follows `Date.getDay()`: 1 = Sunday … 7 = Saturday. */
export function capacitorWeekday(isoDay: number): number {
  return isoDay === 7 ? 1 : isoDay + 1;
}

export function reminderNotificationId(isoDay: number): number {
  return REMINDER_NOTIFICATION_ID_BASE + isoDay;
}

/**
 * One repeating weekly notification per selected day. Returns an empty list
 * when the reminder is off or no day is selected, so the caller only has to
 * cancel the old alarms.
 */
export function buildReminderSchedule(
  settings: WorkoutReminderSettings,
): ReminderNotification[] {
  const safe = sanitizeWorkoutReminder(settings);
  if (!safe.enabled) return [];

  return safe.weekdays.map((isoDay) => ({
    id: reminderNotificationId(isoDay),
    title: 'Waktunya Olahraga 💪',
    body: 'Pengingat ALLMOVA: luangkan waktu untuk bergerak hari ini.',
    channelId: WORKOUT_REMINDER_CHANNEL_ID,
    schedule: {
      on: {
        weekday: capacitorWeekday(isoDay),
        hour: safe.hour,
        minute: safe.minute,
      },
      repeats: true,
      allowWhileIdle: true,
    },
  }));
}

/** Next occurrence in local time, or null when the reminder is off. */
export function nextReminderAt(
  settings: WorkoutReminderSettings,
  now: Date = new Date(),
): number | null {
  const safe = sanitizeWorkoutReminder(settings);
  if (!safe.enabled || safe.weekdays.length === 0) return null;

  const currentIso = isoWeekday(now);
  let best: number | null = null;
  for (const isoDay of safe.weekdays) {
    const delta = (isoDay - currentIso + 7) % 7;
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + delta,
      safe.hour,
      safe.minute,
      0,
      0,
    );
    if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 7);
    const time = candidate.getTime();
    if (best === null || time < best) best = time;
  }
  return best;
}

/** "Setiap hari", "Sen–Jum" or "Sen, Rab, Jum". */
export function formatReminderDays(weekdays: number[]): string {
  const days = Array.from(new Set(weekdays.filter((day) => day >= 1 && day <= 7))).sort(
    (a, b) => a - b,
  );
  if (days.length === 0) return 'Belum ada hari dipilih';
  if (days.length === 7) return 'Setiap hari';
  if (days.join(',') === '1,2,3,4,5') return 'Senin–Jumat';

  return days
    .map((day) => WORKOUT_REMINDER_DAYS.find((entry) => entry.value === day)?.short ?? '')
    .filter(Boolean)
    .join(', ');
}

/** Fires in ~3 s so the user can verify the notification actually rings. */
export function buildTestReminder(
  now: number = Date.now(),
  delayMs: number = REMINDER_TEST_DELAY_MS,
): TestReminderNotification {
  return {
    id: REMINDER_TEST_NOTIFICATION_ID,
    title: 'Tes Pengingat ALLMOVA',
    body: 'Pengingat olahraga berfungsi. Notifikasi seperti ini akan muncul sesuai jadwalmu.',
    channelId: WORKOUT_REMINDER_CHANNEL_ID,
    schedule: { at: new Date(now + delayMs) },
  };
}

export function loadWorkoutReminder(userId: string | null): WorkoutReminderSettings {
  const raw = readUserStorage(WORKOUT_REMINDER_STORAGE_KEY, userId);
  if (!raw) return { ...DEFAULT_WORKOUT_REMINDER, weekdays: [...DEFAULT_WORKOUT_REMINDER.weekdays] };
  try {
    return sanitizeWorkoutReminder(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WORKOUT_REMINDER, weekdays: [...DEFAULT_WORKOUT_REMINDER.weekdays] };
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
export function describeReminderError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return 'Kesalahan tidak diketahui.';
}

/**
 * Android 8+ only shows a heads-up banner for a channel with IMPORTANCE_HIGH
 * or above. The plugin creates its own `IMPORTANCE_DEFAULT` channel, so the
 * reminder must register a dedicated channel *before* scheduling.
 * `ready` is false on iOS and Android < 8 (both use the system default);
 * `error` carries the original native message when registration really failed.
 */
export type ReminderChannelOutcome = { ready: boolean; error: string | null };

export async function ensureWorkoutReminderChannel(
  plugin: LocalNotificationsPlugin,
): Promise<ReminderChannelOutcome> {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return { ready: false, error: null };
    await plugin.createChannel({
      id: WORKOUT_REMINDER_CHANNEL_ID,
      name: WORKOUT_REMINDER_CHANNEL_NAME,
      description: 'Pengingat jadwal olahraga ALLMOVA',
      importance: 4,
      visibility: 1,
      sound: 'default',
      vibration: true,
      lights: true,
      lightColor: '#B9F51E',
    });
    return { ready: true, error: null };
  } catch (error) {
    const message = describeReminderError(error);
    // Android < 8 and iOS have no channels; the system default is used.
    return { ready: false, error: /not available/i.test(message) ? null : message };
  }
}

/**
 * Diagnostic only. `checkExactNotificationSetting()` exists in plugin 6.x but
 * not in older APKs, so it is feature-detected and never requested. The app
 * must not send the user to a settings page that may not exist.
 */
export async function readExactAlarmStatus(
  plugin: LocalNotificationsPlugin,
): Promise<PermissionState | null> {
  const check = (plugin as Partial<LocalNotificationsPlugin>).checkExactNotificationSetting;
  if (typeof check !== 'function') return null;
  try {
    const status = await check.call(plugin);
    const value = status?.exact_alarm;
    return value === 'granted' ||
      value === 'denied' ||
      value === 'prompt' ||
      value === 'prompt-with-rationale'
      ? value
      : null;
  } catch {
    return null;
  }
}

type PermissionOutcome = { granted: boolean; error: string | null };

async function ensurePermission(plugin: LocalNotificationsPlugin): Promise<PermissionOutcome> {
  try {
    const current = await plugin.checkPermissions();
    if (current.display === 'granted') return { granted: true, error: null };
    const requested = await plugin.requestPermissions();
    if (requested.display === 'granted') return { granted: true, error: null };
    return { granted: false, error: 'Izin notifikasi ditolak.' };
  } catch (error) {
    return { granted: false, error: describeReminderError(error) };
  }
}

export async function cancelWorkoutReminders(): Promise<void> {
  const plugin = await getLocalNotifications();
  if (!plugin) return;
  const ids = [REMINDER_TEST_NOTIFICATION_ID];
  for (const day of WORKOUT_REMINDER_DAYS) ids.push(reminderNotificationId(day.value));
  try {
    await plugin.cancel({ notifications: ids.map((id) => ({ id })) });
  } catch {
    // Nothing scheduled is the normal case.
  }
}

export type ReminderApplyResult = {
  scheduled: number;
  permission: boolean;
  channelReady: boolean;
  exactAlarm: PermissionState | null;
  /** Original `createChannel` message when the channel could not be created. */
  channelError: string | null;
  /** Original plugin/native message when scheduling failed. */
  error: string | null;
};

/**
 * Replaces the previous alarms with the new schedule. Returns the number of
 * notifications actually registered so the UI can warn when Android denied
 * the permission.
 */
export async function applyWorkoutReminder(
  settings: WorkoutReminderSettings,
): Promise<ReminderApplyResult> {
  const safe = sanitizeWorkoutReminder(settings);
  const schedule = buildReminderSchedule(safe);
  await cancelWorkoutReminders();
  if (schedule.length === 0) {
    return {
      scheduled: 0,
      permission: true,
      channelReady: false,
      exactAlarm: null,
      channelError: null,
      error: null,
    };
  }

  const plugin = await getLocalNotifications();
  if (!plugin) {
    return {
      scheduled: 0,
      permission: false,
      channelReady: false,
      exactAlarm: null,
      channelError: null,
      error: null,
    };
  }

  const channel = await ensureWorkoutReminderChannel(plugin);
  const permission = await ensurePermission(plugin);
  const exactAlarm = await readExactAlarmStatus(plugin);
  if (!permission.granted) {
    return {
      scheduled: 0,
      permission: false,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: permission.error,
    };
  }

  try {
    await plugin.schedule({
      notifications: schedule.map((entry) => ({
        id: entry.id,
        title: entry.title,
        body: entry.body,
        // Without a registered channel Android 8+ silently drops the
        // notification, so fall back to the plugin's default channel.
        ...(channel.ready ? { channelId: WORKOUT_REMINDER_CHANNEL_ID } : {}),
        schedule: {
          ...entry.schedule,
          on: {
            ...entry.schedule.on,
            weekday: entry.schedule.on.weekday as Weekday,
          },
        },
      })),
    });
    return {
      scheduled: schedule.length,
      permission: true,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: null,
    };
  } catch (error) {
    return {
      scheduled: 0,
      permission: true,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: describeReminderError(error),
    };
  }
}

export type TestReminderResult = {
  /** True only when the notification is registered in `getPending()`. */
  ok: boolean;
  pending: boolean;
  permission: boolean;
  channelReady: boolean;
  exactAlarm: PermissionState | null;
  /** Original `createChannel` message when the channel could not be created. */
  channelError: string | null;
  /** Original plugin/native message when scheduling or verification failed. */
  error: string | null;
};

export async function sendTestWorkoutReminder(): Promise<TestReminderResult> {
  const plugin = await getLocalNotifications();
  if (!plugin) {
    return {
      ok: false,
      pending: false,
      permission: false,
      channelReady: false,
      exactAlarm: null,
      channelError: null,
      error: null,
    };
  }

  const channel = await ensureWorkoutReminderChannel(plugin);
  const permission = await ensurePermission(plugin);
  const exactAlarm = await readExactAlarmStatus(plugin);
  if (!permission.granted) {
    return {
      ok: false,
      pending: false,
      permission: false,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: permission.error,
    };
  }

  const test = buildTestReminder();
  try {
    await plugin.cancel({ notifications: [{ id: test.id }] });
    await plugin.schedule({
      notifications: [
        {
          id: test.id,
          title: test.title,
          body: test.body,
          ...(channel.ready ? { channelId: WORKOUT_REMINDER_CHANNEL_ID } : {}),
          schedule: test.schedule,
        },
      ],
    });
  } catch (error) {
    return {
      ok: false,
      pending: false,
      permission: true,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: describeReminderError(error),
    };
  }

  try {
    const pendingResult = await plugin.getPending();
    const pending = pendingResult.notifications.some((entry) => entry.id === test.id);
    return {
      ok: pending,
      pending,
      permission: true,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: pending ? null : 'Notifikasi tidak terdaftar di getPending().',
    };
  } catch (error) {
    return {
      ok: false,
      pending: false,
      permission: true,
      channelReady: channel.ready,
      exactAlarm,
      channelError: channel.error,
      error: describeReminderError(error),
    };
  }
}

export type ReminderNotice = { tone: 'ok' | 'error'; text: string };

export function describeTestReminderResult(result: TestReminderResult): ReminderNotice {
  if (!result.permission) {
    return {
      tone: 'error',
      text: result.error ?? 'Izin notifikasi ditolak. Aktifkan izin Notifikasi di pengaturan Android.',
    };
  }
  if (!result.ok) {
    const detail = result.error ? ` (${result.error})` : '';
    return { tone: 'error', text: `Tes pengingat gagal dijadwalkan${detail}.` };
  }
  const exact =
    result.exactAlarm === 'denied'
      ? ' Izin alarm presisi belum aktif, jadi Android bisa menunda tayangnya.'
      : result.exactAlarm === 'granted'
        ? ' Izin alarm presisi aktif.'
        : '';
  const channel = result.channelError
    ? ` Channel notifikasi gagal dibuat (${result.channelError}); banner mungkin tidak muncul.`
    : result.channelReady
      ? ''
      : ' Channel high-importance tidak tersedia; Android memakai channel default.';
  return {
    tone: 'ok',
    text: `Tes pengingat dijadwalkan dalam 3 detik — minimize aplikasi untuk melihat banner.${exact}${channel}`,
  };
}

/** Persists the settings and re-applies the alarms in one step. */
export async function saveWorkoutReminder(
  userId: string | null,
  settings: WorkoutReminderSettings,
): Promise<{ settings: WorkoutReminderSettings; result: ReminderApplyResult }> {
  const safe = sanitizeWorkoutReminder(settings);
  writeUserStorage(WORKOUT_REMINDER_STORAGE_KEY, userId, JSON.stringify(safe));
  const result = await applyWorkoutReminder(safe);
  return { settings: safe, result };
}
