import { getSupabaseClientOrNull } from './supabase';
import { parseTimestamp } from './subscription';
import { readUserStorage, writeUserStorage, USER_STORAGE_KEYS } from './userStorage';

/**
 * Announcements are written by the admin panel (`allmova-landing`) and read
 * here. `select('*')` plus flexible column names keep the app working when the
 * editorial panel uses `message` instead of `body`, or `published_at` instead
 * of `created_at`.
 */
export type AnnouncementKind = 'info' | 'warning' | 'success' | 'promo' | 'ota';

/**
 * Optional call to action on a card:
 * - `ota_check` runs the in-app OTA check (Android only).
 * - `url` opens an external http(s) page.
 * - `tab` switches to an internal tab (`routes` / `record` / `activities`).
 */
export type AnnouncementActionType = 'ota_check' | 'url' | 'tab';

export type AnnouncementTab = 'routes' | 'record' | 'activities';

export type Announcement = {
  id: string;
  title: string;
  body: string;
  /** Epoch milliseconds of publication, or null when the row has no date. */
  createdAtMs: number | null;
  kind: AnnouncementKind;
  /** Null for a plain announcement with no CTA. */
  actionType: AnnouncementActionType | null;
  /** External URL for `url`, tab key for `tab`, null otherwise. */
  actionUrl: string | null;
  /** Custom CTA text; the UI falls back to a per-type default. */
  actionLabel: string | null;
};

export type AnnouncementRow = Record<string, unknown>;

/** The bell only shows the newest handful; the panel keeps the rest. */
export const ANNOUNCEMENT_LIMIT = 20;

const KINDS: AnnouncementKind[] = ['info', 'warning', 'success', 'promo', 'ota'];
const ACTION_TYPES: AnnouncementActionType[] = ['ota_check', 'url', 'tab'];
const TABS: AnnouncementTab[] = ['routes', 'record', 'activities'];

const DEFAULT_ACTION_LABELS: Record<AnnouncementActionType, string> = {
  ota_check: 'Cek Pembaruan',
  url: 'Buka Tautan',
  tab: 'Buka',
};

function readText(row: AnnouncementRow, keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return '';
}

function readDate(row: AnnouncementRow, keys: string[]): number | null {
  for (const key of keys) {
    const parsed = parseTimestamp(row[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function readKind(row: AnnouncementRow): AnnouncementKind {
  const raw = readText(row, ['kind', 'level', 'severity', 'type']).toLowerCase();
  return (KINDS as string[]).includes(raw) ? (raw as AnnouncementKind) : 'info';
}

/** Only http(s) links are rendered: a `javascript:` CTA must never become a tap target. */
export function isSafeAnnouncementUrl(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  return /^https?:\/\/[^\s]+$/i.test(value.trim());
}

/** `routes`, `/routes`, `#/routes` and `tab:routes` all resolve to the same tab. */
export function resolveAnnouncementTab(value: string | null | undefined): AnnouncementTab | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^#\/?/, '')
    .replace(/^tab:/, '')
    .replace(/^\/+/, '');
  return (TABS as string[]).includes(normalized) ? (normalized as AnnouncementTab) : null;
}

function readAction(row: AnnouncementRow): {
  actionType: AnnouncementActionType | null;
  actionUrl: string | null;
  actionLabel: string | null;
} {
  const rawType = readText(row, ['action_type', 'actionType', 'cta_type', 'cta']).toLowerCase();
  const rawUrl = readText(row, ['action_url', 'actionUrl', 'cta_url', 'link', 'url']);
  const rawLabel = readText(row, ['action_label', 'actionLabel', 'cta_label', 'button_label']);

  let actionType = (ACTION_TYPES as string[]).includes(rawType)
    ? (rawType as AnnouncementActionType)
    : null;
  // A panel that only fills `action_url` still gets a working link card.
  if (!actionType && isSafeAnnouncementUrl(rawUrl)) actionType = 'url';

  const actionUrl =
    actionType === 'url'
      ? isSafeAnnouncementUrl(rawUrl)
        ? rawUrl.trim()
        : null
      : actionType === 'tab'
        ? resolveAnnouncementTab(rawUrl)
        : null;

  // A CTA without a usable target is dropped instead of rendered dead.
  if (!actionType || (actionType === 'url' && !actionUrl) || (actionType === 'tab' && !actionUrl)) {
    return { actionType: null, actionUrl: null, actionLabel: null };
  }

  return { actionType, actionUrl, actionLabel: rawLabel || null };
}

/** CTA text shown on the card; `null` when the announcement has no action. */
export function announcementActionLabel(
  announcement: Pick<Announcement, 'actionType' | 'actionLabel'>,
): string | null {
  if (!announcement.actionType) return null;
  return announcement.actionLabel ?? DEFAULT_ACTION_LABELS[announcement.actionType];
}

function rowId(row: AnnouncementRow | null): string | null {
  if (!row) return null;
  const value = row.id;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

function sortNewestFirst(list: Announcement[]): Announcement[] {
  return [...list].sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
}

/** Returns null for rows that are inactive or carry no readable text. */
export function toAnnouncement(row: AnnouncementRow, index = 0): Announcement | null {
  if (!row || typeof row !== 'object') return null;
  if (row.is_active === false) return null;

  const title = readText(row, ['title', 'heading', 'name', 'subject']);
  const body = readText(row, ['body', 'message', 'content', 'description', 'text']);
  if (!title && !body) return null;

  const id =
    typeof row.id === 'string' || typeof row.id === 'number'
      ? String(row.id)
      : `announcement-${index}`;

  return {
    id,
    title: title || body.slice(0, 80),
    body,
    createdAtMs: readDate(row, ['created_at', 'published_at', 'starts_at', 'inserted_at']),
    kind: readKind(row),
    ...readAction(row),
  };
}

/** Newest first, so the badge and the list agree on what "latest" means. */
export function toAnnouncements(rows: unknown, limit = ANNOUNCEMENT_LIMIT): Announcement[] {
  if (!Array.isArray(rows)) return [];

  return sortNewestFirst(
    (rows as AnnouncementRow[])
      .map((row, index) => toAnnouncement(row, index))
      .filter((entry): entry is Announcement => entry !== null),
  ).slice(0, limit);
}

/** One Realtime `postgres_changes` payload, already narrowed by the caller. */
export type AnnouncementChangeEvent = {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  newRow: AnnouncementRow | null;
  oldRow: AnnouncementRow | null;
};

/**
 * Folds a Realtime event into the cached list. An UPDATE that deactivates or
 * empties a row removes it, exactly like the next `refresh()` would.
 */
export function applyAnnouncementChange(
  list: Announcement[],
  change: AnnouncementChangeEvent,
  limit = ANNOUNCEMENT_LIMIT,
): Announcement[] {
  const id = rowId(change.oldRow) ?? rowId(change.newRow);
  if (!id) return list;

  if (change.eventType === 'DELETE') {
    const next = list.filter((entry) => entry.id !== id);
    return next.length === list.length ? list : next;
  }

  const entry = change.newRow ? toAnnouncement(change.newRow) : null;
  const without = list.filter((candidate) => candidate.id !== id);
  if (!entry) return without.length === list.length ? list : without;

  return sortNewestFirst([entry, ...without]).slice(0, limit);
}

/**
 * Streams announcement changes so the bell badge updates without opening the
 * sheet. Returns an unsubscribe function; a failed subscription is a no-op so
 * an offline device keeps working from `refresh()`.
 */
export function subscribeToAnnouncementChanges(
  onChange: (change: AnnouncementChangeEvent) => void,
): () => void {
  const supabase = getSupabaseClientOrNull();
  if (!supabase) return () => undefined;

  try {
    const channel = supabase
      .channel('announcements-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'announcements' },
        (payload: unknown) => {
          const record = payload as {
            eventType?: unknown;
            new?: unknown;
            old?: unknown;
          } | null;
          const eventType = typeof record?.eventType === 'string' ? record.eventType : '';
          if (eventType !== 'INSERT' && eventType !== 'UPDATE' && eventType !== 'DELETE') return;

          const newRow =
            record?.new && typeof record.new === 'object'
              ? (record.new as AnnouncementRow)
              : null;
          const oldRow =
            record?.old && typeof record.old === 'object'
              ? (record.old as AnnouncementRow)
              : null;
          onChange({ eventType, newRow, oldRow });
        },
      )
      .subscribe();

    return () => {
      try {
        void supabase.removeChannel(channel);
      } catch {
        // The socket may already be gone.
      }
    };
  } catch {
    return () => undefined;
  }
}

export async function fetchAnnouncements(): Promise<Announcement[]> {
  const supabase = getSupabaseClientOrNull();
  if (!supabase) return [];

  let data: unknown = null;
  let error: { message: string; code?: string } | null = null;
  try {
    const response = await supabase
      .from('announcements')
      .select('*')
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(ANNOUNCEMENT_LIMIT);
    data = response.data;
    error = response.error;
  } catch {
    throw new Error('Gagal memuat notifikasi. Periksa koneksi internetmu lalu coba lagi.');
  }

  // A project that has not run the migration yet has no announcements at all;
  // that is an empty inbox, not an error the user can act on.
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return [];
    throw new Error('Gagal memuat notifikasi. Periksa koneksi internetmu lalu coba lagi.');
  }

  return toAnnouncements(data);
}

/** How many announcements are newer than the last time the sheet was opened. */
export function countUnseen(announcements: Announcement[], lastSeenAt: number | null): number {
  if (lastSeenAt === null) return announcements.length;
  return announcements.filter(
    (entry) => entry.createdAtMs !== null && entry.createdAtMs > lastSeenAt,
  ).length;
}

export function newestAnnouncementAt(announcements: Announcement[]): number | null {
  let newest: number | null = null;
  for (const entry of announcements) {
    if (entry.createdAtMs === null) continue;
    if (newest === null || entry.createdAtMs > newest) newest = entry.createdAtMs;
  }
  return newest;
}

export function readLastSeenAnnouncementAt(userId: string | null): number | null {
  const raw = readUserStorage(USER_STORAGE_KEYS.lastSeenAnnouncement, userId);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function writeLastSeenAnnouncementAt(userId: string | null, epochMs: number): void {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return;
  writeUserStorage(USER_STORAGE_KEYS.lastSeenAnnouncement, userId, String(Math.round(epochMs)));
}

/** Short Indonesian relative time for the notification list. */
export function formatAnnouncementTime(epochMs: number | null, now = Date.now()): string {
  if (epochMs === null || !Number.isFinite(epochMs)) return '';
  const diffMs = now - epochMs;
  if (diffMs < 60_000) return 'Baru saja';

  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} menit lalu`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} jam lalu`;
  if (hours < 48) return 'Kemarin';

  return new Date(epochMs).toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}
