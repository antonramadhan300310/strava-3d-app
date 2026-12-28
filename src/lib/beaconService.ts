import type { ActivityType } from './valhalla';
import { getSupabaseClientOrNull } from './supabase';

/**
 * ALLMOVA Beacon — live location sharing.
 *
 * A beacon is one row in `public.live_beacons`, addressed by an unguessable
 * token that also forms the public viewer link (`<base>?t=<token>`). The phone
 * rewrites the same row from the GPS callback, so the family link follows the
 * rider without any per-viewer request.
 *
 * Position writes are best-effort: a blank spot in the mountains must never
 * throw into the recording pipeline. A failed write keeps the in-memory
 * session, and the next interval sends the newest position together with the
 * whole track collected so far (auto catch-up).
 *
 * The initial INSERT is different: it is the moment the shared link starts
 * working, so it returns the real error instead of a token that points at
 * nothing. The UI only goes LIVE once that row exists.
 */

export const BEACON_DEFAULT_BASE_URL = 'https://allmova.vercel.app/beacon';
/** Minimum gap between two position writes; driven by the GPS callback. */
export const BEACON_UPDATE_INTERVAL_MS = 18000;
/** A session outlives its last write by 24 h, so a shared link stays readable. */
export const BEACON_TTL_MS = 24 * 60 * 60 * 1000;
/** Track and planned-route payloads are capped to keep the row a few KB. */
export const BEACON_MAX_POINTS = 150;
export const BEACON_MIN_TOKEN_LENGTH = 16;
export const BEACON_MAX_TOKEN_LENGTH = 20;
export const BEACON_TOKEN_LENGTH = 18;

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Largest multiple of 62 that fits a byte; above it a byte is rejected. */
const TOKEN_BYTE_LIMIT = 248;

export type BeaconLatLng = [number, number];
export type BeaconStatus = 'active' | 'paused' | 'finished';
export type BeaconRandomBytes = (size: number) => Uint8Array;

export type BeaconSession = {
  token: string;
  shareUrl: string;
  /** True only when the row really exists in `public.live_beacons`. */
  created: boolean;
  /** Set when the row could not be created; the UI must stay offline. */
  error?: string;
};

/** Position known at Start, so the shared link is never an empty map. */
export type BeaconStartPosition = {
  lat?: number | null;
  lng?: number | null;
  speedKmh?: number | null;
  distanceM?: number | null;
  durationSec?: number | null;
  batteryPct?: number | null;
  trackPoints?: readonly BeaconLatLng[] | null;
};

export type BeaconStartInput = {
  userId: string;
  displayName?: string | null;
  activityType: ActivityType;
  plannedRoute?: readonly BeaconLatLng[] | null;
  /** Lets the caller reuse a token (retry, tests). */
  token?: string;
  /** Current fix + stats, written by the INSERT itself. */
  position?: BeaconStartPosition;
};

/** Shown when `live_beacons` cannot be written as the signed-in account. */
export const BEACON_LOGIN_REQUIRED_MESSAGE =
  'Silakan login terlebih dahulu untuk mengaktifkan Beacon';

export const BEACON_UNCONFIGURED_MESSAGE =
  'Layanan Beacon belum dikonfigurasi. Hubungi admin aplikasi.';

export const BEACON_START_FAILED_MESSAGE = 'Gagal mengaktifkan Beacon. Coba lagi.';

export type BeaconUpdatePayload = {
  lat?: number | null;
  lng?: number | null;
  speedKmh?: number | null;
  distanceM?: number | null;
  durationSec?: number | null;
  batteryPct?: number | null;
  trackPoints?: readonly BeaconLatLng[] | null;
  status?: BeaconStatus;
};

export type BeaconWriteResult = {
  ok: boolean;
  /** True when the write had to create the row because the start was offline. */
  created?: boolean;
  reason?: 'unconfigured' | 'offline' | 'rejected';
};

function readViteBaseUrl(): string | undefined {
  try {
    // Property access (not a bare `import.meta`) keeps webpack from warning.
    const value = (import.meta as ImportMeta & { env?: Record<string, string | undefined> })
      .env?.VITE_BEACON_BASE_URL;
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readNextEnv(): string | undefined {
  try {
    const value = process.env.NEXT_PUBLIC_BEACON_BASE_URL;
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/** `VITE_BEACON_BASE_URL` (as specified) with a Next-friendly fallback. */
export function resolveBeaconBaseUrl(): string {
  return stripTrailingSlashes(
    readViteBaseUrl() ?? readNextEnv() ?? BEACON_DEFAULT_BASE_URL,
  );
}

export const BEACON_BASE_URL = resolveBeaconBaseUrl();

export function buildBeaconShareUrl(token: string, baseUrl: string = BEACON_BASE_URL): string {
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  return `${stripTrailingSlashes(baseUrl)}?t=${encodeURIComponent(cleanToken)}`;
}

function defaultRandomBytes(size: number): Uint8Array {
  const buffer = new Uint8Array(size);
  const webCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    webCrypto.getRandomValues(buffer);
    return buffer;
  }
  for (let index = 0; index < size; index += 1) {
    buffer[index] = Math.floor(Math.random() * 256);
  }
  return buffer;
}

export function clampBeaconTokenLength(length: number): number {
  if (!Number.isFinite(length)) return BEACON_TOKEN_LENGTH;
  return Math.min(
    BEACON_MAX_TOKEN_LENGTH,
    Math.max(BEACON_MIN_TOKEN_LENGTH, Math.floor(length)),
  );
}

/**
 * Cryptographically random, URL-safe token (16–20 alphanumeric characters).
 * Rejection sampling keeps the distribution flat instead of biasing the first
 * six characters of the alphabet. A test can inject the random source.
 */
export function createBeaconToken(
  length: number = BEACON_TOKEN_LENGTH,
  randomBytes: BeaconRandomBytes = defaultRandomBytes,
): string {
  const size = clampBeaconTokenLength(length);
  let token = '';
  let buffer: Uint8Array = new Uint8Array(0);
  let cursor = 0;
  let attempts = 0;

  while (token.length < size && attempts < size * 64) {
    if (cursor >= buffer.length) {
      buffer = randomBytes(size * 2);
      cursor = 0;
      if (buffer.length === 0) break;
    }
    const byte = buffer[cursor];
    cursor += 1;
    attempts += 1;
    if (byte >= TOKEN_BYTE_LIMIT) continue;
    token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
  }

  // A broken random source must still yield a usable (if weaker) token.
  while (token.length < size) {
    token += TOKEN_ALPHABET[Math.floor(Math.random() * TOKEN_ALPHABET.length)];
  }
  return token;
}

function roundCoordinate(value: number): number {
  // 5 decimals ≈ 1.1 m, far finer than a share link needs and shorter on the wire.
  return Math.round(value * 1e5) / 1e5;
}

/**
 * Evenly spaced downsample that always keeps the first and the last point.
 * Invalid coordinates are dropped first, so a broken fix cannot shrink the
 * whole polyline. 150 points keep the JSON payload around 3 KB.
 */
export function downsampleLatLngPoints(
  points: readonly (readonly number[])[] | null | undefined,
  maxPoints: number = BEACON_MAX_POINTS,
): BeaconLatLng[] {
  if (!points || points.length === 0) return [];

  const valid: BeaconLatLng[] = [];
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const lat = Number(point[0]);
    const lng = Number(point[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    const next = [roundCoordinate(lat), roundCoordinate(lng)] as BeaconLatLng;
    const previous = valid[valid.length - 1];
    if (previous && previous[0] === next[0] && previous[1] === next[1]) continue;
    valid.push(next);
  }

  const limit = Math.max(2, Math.floor(Number.isFinite(maxPoints) ? maxPoints : BEACON_MAX_POINTS));
  if (valid.length <= limit) return valid;

  const sampled: BeaconLatLng[] = [];
  const step = (valid.length - 1) / (limit - 1);
  for (let index = 0; index < limit; index += 1) {
    sampled.push(valid[Math.round(index * step)]);
  }
  sampled[0] = valid[0];
  sampled[limit - 1] = valid[valid.length - 1];
  return sampled;
}

export function downsampleTrackPoints(
  points: readonly (readonly number[])[] | null | undefined,
): BeaconLatLng[] {
  return downsampleLatLngPoints(points, BEACON_MAX_POINTS);
}

export function downsamplePlannedRoute(
  points: readonly (readonly number[])[] | null | undefined,
): BeaconLatLng[] {
  return downsampleLatLngPoints(points, BEACON_MAX_POINTS);
}

/** Size of the JSON body that would be sent for a given payload. */
export function beaconPayloadSizeBytes(payload: unknown): number {
  const json = JSON.stringify(payload ?? null);
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(json).length;
  return json.length;
}

export function activityLabelForBeacon(activityType: ActivityType | null | undefined): string {
  switch (activityType) {
    case 'cycling':
      return 'bersepeda';
    case 'run':
      return 'berlari';
    case 'walking':
      return 'berjalan';
    case 'hike':
      return 'mendaki';
    default:
      return 'beraktivitas di luar';
  }
}

export function formatBeaconShareMessage({
  shareUrl,
  displayName,
  activityType,
}: {
  shareUrl: string;
  displayName?: string | null;
  activityType?: ActivityType | null;
}): string {
  const who = typeof displayName === 'string' && displayName.trim() ? displayName.trim() : 'Saya';
  return [
    `Halo! ${who} sedang ${activityLabelForBeacon(activityType)} dan membagikan lokasi langsung lewat ALLMOVA Beacon.`,
    'Pantau posisi terkini di sini:',
    shareUrl,
    '',
    'Link aktif 24 jam. Terima kasih sudah menemani!',
  ].join('\n');
}

export function buildBeaconWhatsAppUrl(message: string): string {
  return `https://wa.me/?text=${encodeURIComponent(message)}`;
}

type BatteryManagerLike = { level: number };

/** Battery level in percent, or `null` where the API is missing (most WebViews). */
export async function readBatteryPercent(): Promise<number | null> {
  try {
    if (typeof navigator === 'undefined') return null;
    const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryManagerLike> };
    if (typeof nav.getBattery !== 'function') return null;
    const manager = await nav.getBattery();
    if (!manager || typeof manager.level !== 'number' || !Number.isFinite(manager.level)) {
      return null;
    }
    return Math.min(100, Math.max(0, Math.round(manager.level * 100)));
  } catch {
    return null;
  }
}

type BeaconSessionContext = {
  userId: string;
  displayName: string | null;
  activityType: ActivityType;
  plannedRoute: BeaconLatLng[] | null;
  expiresAt: string;
  /** True once the row exists in Supabase, so updates can use a plain UPDATE. */
  created: boolean;
};

/** Start context per token, so an update can recreate a row after an offline start. */
const sessionContexts = new Map<string, BeaconSessionContext>();

/** Drops the cached contexts; used on sign-out and by the tests. */
export function resetBeaconSessions(): void {
  sessionContexts.clear();
}

function toIso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function payloadToRow(payload: BeaconUpdatePayload): Record<string, unknown> {
  const row: Record<string, unknown> = { updated_at: toIso(Date.now()) };
  const lat = finiteOrNull(payload.lat);
  const lng = finiteOrNull(payload.lng);
  if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    row.lat = lat;
    row.lng = lng;
  } else if (lat !== null) {
    row.lat = lat;
  } else if (lng !== null) {
    row.lng = lng;
  }

  const speed = finiteOrNull(payload.speedKmh);
  if (speed !== null) row.speed_kmh = Math.max(0, speed);
  const distance = finiteOrNull(payload.distanceM);
  if (distance !== null) row.distance_m = Math.max(0, distance);
  const duration = finiteOrNull(payload.durationSec);
  if (duration !== null) row.duration_sec = Math.max(0, Math.round(duration));
  const battery = finiteOrNull(payload.batteryPct);
  if (battery !== null) {
    row.battery_pct = Math.min(100, Math.max(0, Math.round(battery)));
  }
  if (payload.trackPoints) row.track_points = downsampleTrackPoints(payload.trackPoints);
  if (payload.status) row.status = payload.status;
  return row;
}

const TOKEN_PATTERN = /^[A-Za-z0-9]{16,20}$/;

/**
 * Creates the beacon row and resolves once Supabase has it.
 *
 * The account is read from `supabase.auth.getUser()` rather than from the
 * caller, because RLS only accepts `user_id = auth.uid()`: a stale profile id
 * made the INSERT fail with no visible reason. A failure is reported (never
 * swallowed) so the UI can stay on "Beacon off" instead of sharing a token
 * that points at no row.
 */
export async function startBeaconSession(input: BeaconStartInput): Promise<BeaconSession> {
  const token =
    typeof input.token === 'string' && TOKEN_PATTERN.test(input.token)
      ? input.token
      : createBeaconToken();
  const shareUrl = buildBeaconShareUrl(token);
  const now = Date.now();

  if (!input.userId) {
    return { token, shareUrl, created: false, error: BEACON_LOGIN_REQUIRED_MESSAGE };
  }

  const supabase = getSupabaseClientOrNull();
  if (!supabase) {
    return { token, shareUrl, created: false, error: BEACON_UNCONFIGURED_MESSAGE };
  }

  let userId: string;
  try {
    const { data, error } = await supabase.auth.getUser();
    const user = data?.user;
    if (error || !user || typeof user.id !== 'string' || user.id.length === 0) {
      return { token, shareUrl, created: false, error: BEACON_LOGIN_REQUIRED_MESSAGE };
    }
    userId = user.id;
  } catch {
    return { token, shareUrl, created: false, error: BEACON_LOGIN_REQUIRED_MESSAGE };
  }

  const context: BeaconSessionContext = {
    userId,
    displayName: input.displayName?.trim() ? input.displayName.trim() : null,
    activityType: input.activityType,
    plannedRoute: input.plannedRoute ? downsamplePlannedRoute(input.plannedRoute) : null,
    expiresAt: toIso(now + BEACON_TTL_MS),
    created: false,
  };
  sessionContexts.set(token, context);

  const position = payloadToRow({
    lat: input.position?.lat,
    lng: input.position?.lng,
    speedKmh: input.position?.speedKmh,
    distanceM: input.position?.distanceM,
    durationSec: input.position?.durationSec,
    batteryPct: input.position?.batteryPct,
    trackPoints: input.position?.trackPoints,
    status: 'active',
  });

  // Column names follow `20261228010000_live_beacons.sql` one for one.
  const row = {
    token,
    user_id: userId,
    display_name: context.displayName,
    activity_type: context.activityType,
    status: 'active',
    lat: position.lat ?? null,
    lng: position.lng ?? null,
    speed_kmh: position.speed_kmh ?? null,
    distance_m: position.distance_m ?? null,
    duration_sec: position.duration_sec ?? null,
    battery_pct: position.battery_pct ?? null,
    track_points: position.track_points ?? [],
    planned_route: context.plannedRoute,
    updated_at: toIso(now),
    expires_at: context.expiresAt,
  };

  try {
    const { error } = await supabase.from('live_beacons').insert(row);
    // 23505 = the row already exists (a retried start); the beacon is live.
    if (error && error.code !== '23505') {
      sessionContexts.delete(token);
      return {
        token,
        shareUrl,
        created: false,
        error: error.message || BEACON_START_FAILED_MESSAGE,
      };
    }
    context.created = true;
    return { token, shareUrl, created: true };
  } catch (thrown) {
    sessionContexts.delete(token);
    return {
      token,
      shareUrl,
      created: false,
      error: thrown instanceof Error && thrown.message ? thrown.message : BEACON_START_FAILED_MESSAGE,
    };
  }
}

/**
 * Writes the newest position. Never throws: a lost signal just means the next
 * interval retries with the whole track, which is the auto catch-up.
 */
export async function updateBeaconSession(
  token: string,
  payload: BeaconUpdatePayload,
): Promise<BeaconWriteResult> {
  if (!token) return { ok: false, reason: 'rejected' };
  try {
    const supabase = getSupabaseClientOrNull();
    if (!supabase) return { ok: false, reason: 'unconfigured' };

    const row = payloadToRow(payload);
    const context = sessionContexts.get(token);

    if (context?.created) {
      const { error } = await supabase.from('live_beacons').update(row).eq('token', token);
      if (!error) return { ok: true };
    }

    if (context) {
      // The row may be missing (offline start) or gone; recreate it with the
      // full session context, then keep updating normally.
      const { error } = await supabase.from('live_beacons').upsert(
        {
          token,
          user_id: context.userId,
          display_name: context.displayName,
          activity_type: context.activityType,
          planned_route: context.plannedRoute,
          expires_at: context.expiresAt,
          ...row,
        },
        { onConflict: 'token' },
      );
      if (!error) {
        context.created = true;
        return { ok: true, created: true };
      }
      return { ok: false, reason: 'rejected' };
    }

    const { error } = await supabase.from('live_beacons').update(row).eq('token', token);
    return error ? { ok: false, reason: 'rejected' } : { ok: true };
  } catch {
    return { ok: false, reason: 'offline' };
  }
}

/** Marks the session finished and keeps the final position readable for 24 h. */
export async function finishBeaconSession(
  token: string,
  finalPayload: BeaconUpdatePayload = {},
): Promise<BeaconWriteResult> {
  if (!token) return { ok: false, reason: 'rejected' };
  try {
    const supabase = getSupabaseClientOrNull();
    if (!supabase) {
      sessionContexts.delete(token);
      return { ok: false, reason: 'unconfigured' };
    }

    const context = sessionContexts.get(token);
    const expiresAt = toIso(Date.now() + BEACON_TTL_MS);
    const row = {
      ...payloadToRow({ ...finalPayload, status: 'finished' }),
      status: 'finished' as const,
      expires_at: expiresAt,
    };

    if (context?.created) {
      const { error } = await supabase.from('live_beacons').update(row).eq('token', token);
      if (!error) {
        sessionContexts.delete(token);
        return { ok: true };
      }
    }

    if (context) {
      const { error } = await supabase.from('live_beacons').upsert(
        {
          token,
          user_id: context.userId,
          display_name: context.displayName,
          activity_type: context.activityType,
          planned_route: context.plannedRoute,
          ...row,
        },
        { onConflict: 'token' },
      );
      sessionContexts.delete(token);
      return error ? { ok: false, reason: 'rejected' } : { ok: true, created: true };
    }

    const { error } = await supabase.from('live_beacons').update(row).eq('token', token);
    sessionContexts.delete(token);
    return error ? { ok: false, reason: 'rejected' } : { ok: true };
  } catch {
    sessionContexts.delete(token);
    return { ok: false, reason: 'offline' };
  }
}
