/**
 * Pure "Garasi Gear" domain: bikes and shoes, mileage, wear and defaults.
 *
 * Nothing here touches Supabase, localStorage or the DOM, so the same maths
 * feeds the garage sheet, the record save screen and the activity detail card.
 */

export type GearCategory = 'bike' | 'shoes';
export type GearSportType = 'cycling' | 'running' | 'hiking';
export type GearWearStatus = 'ok' | 'warning' | 'replace';

export type GearItem = {
  id: string;
  name: string;
  category: GearCategory;
  sportType: GearSportType;
  brand?: string;
  /** Kilometres logged before the gear was added to ALLMOVA. */
  initialDistanceKm: number;
  /** Service/replacement target; a bike defaults to 3000 km, shoes to 700 km. */
  maxDistanceKm: number;
  /** Auto-selected for the matching sport when a recording is saved. */
  isDefault: boolean;
  retired: boolean;
  notes?: string;
  createdAt: string;
};

/** Structural subset of `ActivityRecord` the stats need. */
export type GearActivityLike = {
  distanceMeters?: number | null;
  isPlannedRoute?: boolean | null;
  geojson?: { properties?: Record<string, unknown> | null } | null;
};

export type GearStat = {
  gear: GearItem;
  /** Initial mileage plus every linked recorded activity, in kilometres. */
  distanceKm: number;
  /** Only the activity part of `distanceKm`. */
  activityDistanceKm: number;
  sessionCount: number;
  wearPercent: number;
  status: GearWearStatus;
};

export type GearStatusMeta = {
  label: string;
  color: string;
  trackClass: string;
  badgeClass: string;
};

export const GEAR_WEAR_WARNING_PERCENT = 80;
export const GEAR_WEAR_REPLACE_PERCENT = 100;

export const DEFAULT_GEAR_MAX_KM: Record<GearCategory, number> = {
  bike: 3000,
  shoes: 700,
};

export const GEAR_CATEGORY_META: Record<GearCategory, { label: string }> = {
  bike: { label: 'Sepeda' },
  shoes: { label: 'Sepatu' },
};

export const GEAR_SPORT_META: Record<GearSportType, { label: string; category: GearCategory }> = {
  cycling: { label: 'Sepeda', category: 'bike' },
  running: { label: 'Lari', category: 'shoes' },
  hiking: { label: 'Hiking', category: 'shoes' },
};

const GEAR_STATUS_META: Record<GearWearStatus, GearStatusMeta> = {
  ok: {
    label: 'Aman',
    color: '#A3E635',
    trackClass: 'bg-[#A3E635]',
    badgeClass: 'border-[#A3E635]/30 bg-[#A3E635]/10 text-[#A3E635]',
  },
  warning: {
    label: 'Perlu Cek',
    color: '#FACC15',
    trackClass: 'bg-amber-400',
    badgeClass: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  },
  replace: {
    label: 'Waktunya Ganti/Servis',
    color: '#FB7185',
    trackClass: 'bg-rose-500',
    badgeClass: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
  },
};

export function isGearCategory(value: unknown): value is GearCategory {
  return value === 'bike' || value === 'shoes';
}

export function isGearSportType(value: unknown): value is GearSportType {
  return value === 'cycling' || value === 'running' || value === 'hiking';
}

export function gearCategoryForSport(sportType: GearSportType): GearCategory {
  return GEAR_SPORT_META[sportType].category;
}

/** Activity type (`run`, `walking`, …) → the gear sport it consumes. */
export function gearSportForActivityType(activityType: string | null | undefined): GearSportType {
  switch (activityType) {
    case 'cycling':
    case 'ride':
      return 'cycling';
    case 'hike':
    case 'hiking':
      return 'hiking';
    default:
      return 'running';
  }
}

function positiveNumber(value: unknown, fallback: number, allowZero = false): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < 0) return fallback;
  if (parsed === 0 && !allowZero) return fallback;
  return parsed;
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createGearId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `gear-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Tolerant reader for stored/local rows. A row without a name is unusable, so
 * it is dropped; unknown categories fall back to the sport's own category.
 */
export function normalizeGearItem(value: unknown): GearItem | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<GearItem> & Record<string, unknown>;

  const name = optionalText(raw.name);
  if (!name) return null;

  const sportType: GearSportType = isGearSportType(raw.sportType)
    ? raw.sportType
    : isGearSportType(raw.sport_type)
      ? raw.sport_type
      : 'cycling';
  const category: GearCategory = isGearCategory(raw.category)
    ? raw.category
    : gearCategoryForSport(sportType);

  const id = optionalText(raw.id) ?? createGearId();

  return {
    id,
    name,
    category,
    sportType,
    brand: optionalText(raw.brand),
    initialDistanceKm: positiveNumber(
      raw.initialDistanceKm ?? raw.initial_distance_km,
      0,
      true,
    ),
    maxDistanceKm: positiveNumber(
      raw.maxDistanceKm ?? raw.max_distance_km,
      DEFAULT_GEAR_MAX_KM[category],
    ),
    isDefault: raw.isDefault === true || raw.is_default === true,
    retired: raw.retired === true,
    notes: optionalText(raw.notes),
    createdAt: optionalText(raw.createdAt ?? raw.created_at) ?? new Date().toISOString(),
  };
}

export type CreateGearInput = {
  name: string;
  category: GearCategory;
  sportType: GearSportType;
  brand?: string;
  initialDistanceKm?: number;
  maxDistanceKm?: number;
  isDefault?: boolean;
  notes?: string;
  id?: string;
  createdAt?: string;
};

export function createGearItem(input: CreateGearInput): GearItem | null {
  return normalizeGearItem({
    ...input,
    id: input.id ?? createGearId(),
    retired: false,
    createdAt: input.createdAt ?? new Date().toISOString(),
  });
}

/**
 * Reads the linked gear id from the activity's GeoJSON properties.
 *
 * `geojson` may arrive as a Feature object or a JSON string depending on the
 * column type, so both are accepted. An empty value means "no gear linked".
 */
export function getActivityGearId(activity: unknown): string | null {
  if (!activity || typeof activity !== 'object') return null;
  const record = activity as {
    geojson?: unknown;
    properties?: unknown;
    gearId?: unknown;
    gear_id?: unknown;
  };

  const direct = optionalText(record.gearId ?? record.gear_id);
  if (direct) return direct;

  let geojson = record.geojson;
  if (typeof geojson === 'string') {
    const trimmed = geojson.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      geojson = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!geojson || typeof geojson !== 'object') return null;
  const properties =
    (geojson as { properties?: unknown }).properties ?? record.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return null;
  const props = properties as Record<string, unknown>;
  return optionalText(props.gear_id ?? props.gearId) ?? null;
}

/**
 * Returns a copy of the GeoJSON properties with `gear_id` set (or removed when
 * `gearId` is null). Every other key — weather, RPE, waypoints, track_times —
 * is preserved, because the property write replaces the whole object.
 */
export function withGearProperties(
  properties: Record<string, unknown> | null | undefined,
  gearId: string | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(properties ?? {}) };
  const trimmed = typeof gearId === 'string' ? gearId.trim() : '';
  if (trimmed) next.gear_id = trimmed;
  else delete next.gear_id;
  return next;
}

export function gearStatusForPercent(wearPercent: number): GearWearStatus {
  if (!Number.isFinite(wearPercent)) return 'ok';
  if (wearPercent >= GEAR_WEAR_REPLACE_PERCENT) return 'replace';
  if (wearPercent >= GEAR_WEAR_WARNING_PERCENT) return 'warning';
  return 'ok';
}

export function gearStatusMeta(status: GearWearStatus): GearStatusMeta {
  return GEAR_STATUS_META[status];
}

function distanceKmOf(activity: GearActivityLike): number {
  const meters = typeof activity.distanceMeters === 'number' ? activity.distanceMeters : 0;
  return Number.isFinite(meters) && meters > 0 ? meters / 1000 : 0;
}

/**
 * Accumulates ridden/replaced kilometres per gear.
 *
 * Planned routes are skipped: a route the athlete has not ridden must not age
 * a pair of shoes. Sessions counted here are recorded activities only.
 */
export function computeGearStats(
  gearList: GearItem[],
  activities: GearActivityLike[],
): GearStat[] {
  const totals = new Map<string, { km: number; sessions: number }>();
  for (const gear of gearList) totals.set(gear.id, { km: 0, sessions: 0 });

  for (const activity of activities) {
    if (!activity || activity.isPlannedRoute === true) continue;
    const gearId = getActivityGearId(activity);
    if (!gearId) continue;
    const bucket = totals.get(gearId);
    if (!bucket) continue;
    bucket.km += distanceKmOf(activity);
    bucket.sessions += 1;
  }

  return gearList.map((gear) => {
    const bucket = totals.get(gear.id) ?? { km: 0, sessions: 0 };
    const activityDistanceKm = Math.round(bucket.km * 10) / 10;
    const distanceKm =
      Math.round((gear.initialDistanceKm + activityDistanceKm) * 10) / 10;
    const wearPercent =
      gear.maxDistanceKm > 0
        ? Math.round((distanceKm / gear.maxDistanceKm) * 1000) / 10
        : 0;
    return {
      gear,
      distanceKm,
      activityDistanceKm,
      sessionCount: bucket.sessions,
      wearPercent,
      status: gearStatusForPercent(wearPercent),
    };
  });
}

/** The active default gear for a sport, ignoring retired entries. */
export function resolveDefaultGear(
  gearList: GearItem[],
  sportType: GearSportType,
): GearItem | null {
  return (
    gearList.find(
      (gear) => !gear.retired && gear.isDefault && gear.sportType === sportType,
    ) ?? null
  );
}

/**
 * Marks `gearId` as the default and clears the flag from every other gear of
 * the same sport, so two defaults can never race during a save.
 */
export function withDefaultGear(gearList: GearItem[], gearId: string): GearItem[] {
  const target = gearList.find((gear) => gear.id === gearId);
  if (!target) return gearList;
  return gearList.map((gear) =>
    gear.id === gearId
      ? { ...gear, isDefault: true }
      : gear.sportType === target.sportType
        ? { ...gear, isDefault: false }
        : gear,
  );
}

/** Indonesian number formatting: `482`, `482,5`, `1.240`. */
export function formatGearKm(km: number): string {
  const value = Number.isFinite(km) && km > 0 ? km : 0;
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  if (Number.isInteger(rounded)) {
    return rounded.toLocaleString('id-ID');
  }
  return rounded.toFixed(1).replace('.', ',');
}

export function formatGearWearLine(distanceKm: number, maxDistanceKm: number): string {
  return `${formatGearKm(distanceKm)} / ${formatGearKm(maxDistanceKm)} km`;
}

export function formatGearSessions(count: number): string {
  return `${count} aktivitas`;
}

export function gearSportLabel(sportType: GearSportType): string {
  return GEAR_SPORT_META[sportType].label;
}

export function gearCategoryLabel(category: GearCategory): string {
  return GEAR_CATEGORY_META[category].label;
}
