/**
 * Cloud persistence for the gear garage with a safe local fallback.
 *
 * The `user_gear` table is optional: until the SQL migration is applied the
 * PostgREST answer is a missing-table error, and offline the request never
 * leaves the device. Both cases fall back to per-account localStorage so the
 * garage keeps working instead of throwing.
 */

import { getSupabaseClientOrNull } from './supabase';
import {
  createGearId,
  normalizeGearItem,
  withDefaultGear,
  type GearItem,
} from './gearGarage';
import {
  readUserStorage,
  removeUserStorage,
  USER_STORAGE_KEYS,
  writeUserStorage,
} from './userStorage';

export type GearStorageKind = 'cloud' | 'local';

export type GearWriteResult = {
  item: GearItem;
  storage: GearStorageKind;
};

const GEAR_TABLE = 'user_gear';
const GEAR_KEY = USER_STORAGE_KEYS.gearGarage;

type GearRow = {
  id?: unknown;
  name?: unknown;
  category?: unknown;
  sport_type?: unknown;
  sportType?: unknown;
  brand?: unknown;
  initial_distance_km?: unknown;
  initialDistanceKm?: unknown;
  max_distance_km?: unknown;
  maxDistanceKm?: unknown;
  is_default?: unknown;
  isDefault?: unknown;
  retired?: unknown;
  notes?: unknown;
  created_at?: unknown;
  createdAt?: unknown;
};

function parseLocalGear(userId: string | null): GearItem[] {
  if (!userId) return [];
  try {
    const raw = readUserStorage(GEAR_KEY, userId);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeGearItem)
      .filter((item): item is GearItem => item !== null);
  } catch {
    return [];
  }
}

function writeLocalGear(userId: string | null, items: GearItem[]): void {
  if (!userId) return;
  if (items.length === 0) {
    removeUserStorage(GEAR_KEY, userId);
    return;
  }
  writeUserStorage(GEAR_KEY, userId, JSON.stringify(items));
}

function upsertLocal(userId: string | null, item: GearItem): GearItem[] {
  const current = parseLocalGear(userId);
  const next = current.some((gear) => gear.id === item.id)
    ? current.map((gear) => (gear.id === item.id ? item : gear))
    : [...current, item];
  const reconciled = item.isDefault ? withDefaultGear(next, item.id) : next;
  writeLocalGear(userId, reconciled);
  return reconciled;
}

function rowToGearItem(row: GearRow): GearItem | null {
  return normalizeGearItem({
    id: row.id,
    name: row.name,
    category: row.category,
    sportType: row.sport_type ?? row.sportType,
    brand: row.brand,
    initialDistanceKm: row.initial_distance_km ?? row.initialDistanceKm,
    maxDistanceKm: row.max_distance_km ?? row.maxDistanceKm,
    isDefault: row.is_default ?? row.isDefault,
    retired: row.retired,
    notes: row.notes,
    createdAt: row.created_at ?? row.createdAt,
  });
}

function gearToRow(userId: string, item: GearItem) {
  return {
    id: item.id,
    user_id: userId,
    name: item.name,
    category: item.category,
    sport_type: item.sportType,
    brand: item.brand ?? null,
    initial_distance_km: item.initialDistanceKm,
    max_distance_km: item.maxDistanceKm,
    is_default: item.isDefault,
    retired: item.retired,
    notes: item.notes ?? null,
    created_at: item.createdAt,
  };
}


export async function loadGearItems(userId: string | null): Promise<GearItem[]> {
  const local = parseLocalGear(userId);
  if (!userId) return local;

  const supabase = getSupabaseClientOrNull();
  if (!supabase) return local;

  try {
    const { data, error } = await supabase
      .from(GEAR_TABLE)
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });

    if (error) return local;
    if (!Array.isArray(data)) return local;

    const items = (data as GearRow[])
      .map(rowToGearItem)
      .filter((item): item is GearItem => item !== null);
    // The cloud row set is authoritative once it is readable; the local copy
    // only serves the offline window, so it is replaced rather than merged.
    writeLocalGear(userId, items);
    return items;
  } catch {
    return local;
  }
}

/**
 * Creates or updates one gear item. The local cache is always written first,
 * so the UI survives a dropped connection, then the cloud row is attempted.
 */
export async function saveGearItem(
  userId: string | null,
  item: GearItem,
): Promise<GearWriteResult> {
  const normalized =
    normalizeGearItem({ ...item, id: item.id || createGearId() }) ?? item;
  upsertLocal(userId, normalized);
  if (!userId) return { item: normalized, storage: 'local' };

  const supabase = getSupabaseClientOrNull();
  if (!supabase) return { item: normalized, storage: 'local' };

  try {
    const { error } = await supabase
      .from(GEAR_TABLE)
      .upsert(gearToRow(userId, normalized), { onConflict: 'id' });
    if (error) return { item: normalized, storage: 'local' };

    if (normalized.isDefault) {
      // Best effort: a failed cleanup still resolves through resolveDefaultGear,
      // which picks the first active default for the sport.
      await supabase
        .from(GEAR_TABLE)
        .update({ is_default: false })
        .eq('user_id', userId)
        .eq('sport_type', normalized.sportType)
        .neq('id', normalized.id);
    }
    return { item: normalized, storage: 'cloud' };
  } catch {
    return { item: normalized, storage: 'local' };
  }
}

/** Deletes one gear item locally and, when reachable, in the cloud. */
export async function deleteGearItem(
  userId: string | null,
  gearId: string,
): Promise<GearStorageKind> {
  if (!userId) return 'local';
  writeLocalGear(
    userId,
    parseLocalGear(userId).filter((gear) => gear.id !== gearId),
  );

  const supabase = getSupabaseClientOrNull();
  if (!supabase) return 'local';

  try {
    const { error } = await supabase
      .from(GEAR_TABLE)
      .delete()
      .eq('id', gearId)
      .eq('user_id', userId);
    return error ? 'local' : 'cloud';
  } catch {
    return 'local';
  }
}

