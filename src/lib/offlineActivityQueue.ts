import { enrichRecordedTrack, type ActivityType, type ElevationSource } from './valhalla';
import type { ActivityWeather } from './weatherService';
import { parseHikeWaypoints, type HikeWaypoint } from './hikeWaypoints';
import type { LngLatEle } from './polyline';
import { saveRecordedActivity, type RecordedActivity } from './supabase';
import {
  readUserStorage,
  removeUserStorage,
  USER_STORAGE_KEYS,
  writeUserStorage,
} from './userStorage';

/**
 * Offline recordings waiting for a connection.
 *
 * The queue key is scoped to the active account and every item carries the
 * `user_id` that created it, so a recording made by one account can never be
 * uploaded into another account after a switch.
 */
export type QueuedActivity = {
  id: string;
  /** Owner captured when the recording was saved offline. */
  user_id: string;
  title: string;
  activity_type: ActivityType;
  distance_meters: number;
  elevation_gain: number;
  /** Where the profile came from; absent on items queued before this marker. */
  elevation_source?: ElevationSource | null;
  duration_seconds: number;
  coordinates: LngLatEle[];
  weather: ActivityWeather | null;
  rpe: number | null;
  /** Hike "Tandai Pos" pins; absent on items queued before this feature. */
  waypoints?: HikeWaypoint[];
  /** Gear garage id linked when the recording was saved offline. */
  gear_id?: string | null;
  queued_at: number;
};

const QUEUE_KEY = USER_STORAGE_KEYS.offlineActivities;
const flushing = new Set<string>();

function isQueuedActivity(value: unknown): value is QueuedActivity {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<QueuedActivity>;
  return (
    typeof item.id === 'string' &&
    typeof item.user_id === 'string' &&
    item.user_id.length > 0 &&
    typeof item.title === 'string' &&
    Array.isArray(item.coordinates) &&
    item.coordinates.length >= 2
  );
}

function readQueueItems(userId: string | null): QueuedActivity[] {
  if (!userId) return [];
  try {
    const raw = readUserStorage(QUEUE_KEY, userId);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQueuedActivity);
  } catch {
    return [];
  }
}

export function readOfflineQueue(userId: string | null): QueuedActivity[] {
  return readQueueItems(userId).filter((item) => item.user_id === userId);
}

function writeOfflineQueue(userId: string, items: QueuedActivity[]): void {
  if (items.length === 0) {
    removeUserStorage(QUEUE_KEY, userId);
    return;
  }
  writeUserStorage(QUEUE_KEY, userId, JSON.stringify(items));
}

export function enqueueOfflineActivity(
  userId: string,
  activity: Omit<RecordedActivity, 'userId'>,
): QueuedActivity {
  if (!userId) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');

  const item: QueuedActivity = {
    id: `${userId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    user_id: userId,
    title: activity.title,
    activity_type: activity.activityType,
    distance_meters: activity.distanceMeters,
    elevation_gain: activity.elevationGain,
    elevation_source: activity.elevationSource ?? null,
    duration_seconds: activity.durationSeconds,
    coordinates: activity.coordinates,
    weather: activity.weather ?? null,
    rpe: activity.rpe ?? null,
    waypoints: parseHikeWaypoints(activity.waypoints),
    gear_id: typeof activity.gearId === 'string' ? activity.gearId : null,
    queued_at: Date.now(),
  };

  writeOfflineQueue(userId, [...readQueueItems(userId), item]);
  return item;
}

export function offlineQueueSize(userId: string | null): number {
  return readOfflineQueue(userId).length;
}

/**
 * Recomputes a queued recording's elevation before upload.
 *
 * A recording made while offline may have been queued with `0 m` because the
 * DEM request failed; the reconnect is the second chance to fetch the ground
 * profile. The geometry is untouched, so a failed request simply keeps the
 * queued values and the upload still happens.
 */
export async function prepareQueuedActivityForUpload(
  item: QueuedActivity,
): Promise<QueuedActivity> {
  if (item.elevation_gain && item.elevation_source !== 'unavailable') return item;
  try {
    const enriched = await enrichRecordedTrack(item.coordinates);
    return {
      ...item,
      coordinates: enriched.coordinates,
      distance_meters: enriched.distanceMeters,
      elevation_gain: enriched.elevationGainMeters,
      elevation_source: enriched.elevationSource,
    };
  } catch {
    return item;
  }
}

/**
 * Uploads only the items owned by `userId`. Returns how many rows were saved;
 * failed items stay queued for the next reconnect.
 */
export async function flushOfflineActivityQueue(userId: string | null): Promise<number> {
  if (!userId || flushing.has(userId)) return 0;

  const queue = readQueueItems(userId);
  const mine = queue.filter((item) => item.user_id === userId);
  if (mine.length === 0) return 0;

  flushing.add(userId);
  const remaining = queue.filter((item) => item.user_id !== userId);
  let saved = 0;

  try {
    for (const item of mine) {
      try {
        const prepared = await prepareQueuedActivityForUpload(item);
        await saveRecordedActivity({
          userId: prepared.user_id,
          title: prepared.title,
          activityType: prepared.activity_type,
          distanceMeters: prepared.distance_meters,
          elevationGain: prepared.elevation_gain,
          elevationSource: prepared.elevation_source ?? null,
          durationSeconds: prepared.duration_seconds,
          coordinates: prepared.coordinates,
          weather: prepared.weather,
          rpe: prepared.rpe,
          waypoints: parseHikeWaypoints(prepared.waypoints),
          gearId: prepared.gear_id ?? null,
        });
        saved += 1;
      } catch {
        remaining.push(item);
      }
    }
  } finally {
    writeOfflineQueue(userId, remaining);
    flushing.delete(userId);
  }

  return saved;
}
