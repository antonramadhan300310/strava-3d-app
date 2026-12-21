'use client';

import { useState } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import {
  formatWaypointDistance,
  formatWaypointElapsed,
  formatWaypointElevation,
  waypointCategoryMeta,
  type HikeWaypoint,
} from '@/lib/hikeWaypoints';
import WaypointIcon from '@/components/WaypointIcon';

/**
 * Waypoint rows used by the Save Activity dialog, the activity detail and the
 * live "pos" list. Rename and delete are optional: without handlers the list is
 * read-only (e.g. for a shared activity the account does not own).
 */
export default function WaypointList({
  waypoints,
  onRename,
  onDelete,
  emptyLabel = 'Belum ada pos yang ditandai.',
}: {
  waypoints: HikeWaypoint[];
  onRename?: (id: string, name: string) => void;
  onDelete?: (id: string) => void;
  emptyLabel?: string;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);

  if (waypoints.length === 0) {
    return (
      <p className="rounded-xl bg-[#1E2E16]/50 px-2.5 py-2 text-[10px] text-slate-400">
        {emptyLabel}
      </p>
    );
  }

  const startEditing = (waypoint: HikeWaypoint) => {
    setConfirmId(null);
    setEditingId(waypoint.id);
    setDraftName(waypoint.name);
  };

  const commit = () => {
    if (!editingId || !onRename) return;
    const trimmed = draftName.trim();
    if (trimmed.length > 0) onRename(editingId, trimmed);
    setEditingId(null);
  };

  return (
    <ul className="flex flex-col gap-1">
      {waypoints.map((waypoint) => {
        const meta = waypointCategoryMeta(waypoint.category);
        const elevation = formatWaypointElevation(waypoint.elevation);
        const metaLine = [
          meta.label,
          elevation,
          formatWaypointDistance(waypoint.distanceFromStart),
          formatWaypointElapsed(waypoint.elapsedSeconds),
        ]
          .filter((value): value is string => Boolean(value))
          .join(' • ');
        const editing = editingId === waypoint.id;
        const confirming = confirmId === waypoint.id;

        return (
          <li
            key={waypoint.id}
            className="rounded-xl border border-white/10 bg-[#1E2E16]/50 px-2 py-1.5"
          >
            <div className="flex items-center gap-2">
              <span
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
                style={{ backgroundColor: `${meta.accent}22`, color: meta.accent }}
              >
                <WaypointIcon category={waypoint.category} size={15} />
              </span>

              <div className="min-w-0 flex-1">
                {editing ? (
                  <input
                    value={draftName}
                    onChange={(event) => setDraftName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commit();
                      if (event.key === 'Escape') setEditingId(null);
                    }}
                    autoFocus
                    aria-label={`Nama ${waypoint.name}`}
                    className="w-full rounded-lg border border-[#2A3538] bg-[#0D1112] px-2 py-1 text-[11px] font-semibold text-slate-100 outline-none focus:border-[#B9F51E]"
                  />
                ) : (
                  <p className="truncate text-[11px] font-semibold text-slate-100">
                    {waypoint.name}
                  </p>
                )}
                <p className="truncate text-[9px] tabular-nums text-slate-400">{metaLine}</p>
              </div>

              {editing ? (
                <>
                  <button
                    type="button"
                    onClick={commit}
                    aria-label="Simpan nama pos"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#B9F51E] text-[#0D1112] active:scale-95"
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    aria-label="Batal ubah nama"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#2A3538]"
                  >
                    <X size={13} />
                  </button>
                </>
              ) : confirming ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      onDelete?.(waypoint.id);
                      setConfirmId(null);
                    }}
                    aria-label={`Hapus ${waypoint.name}`}
                    className="shrink-0 rounded-full bg-rose-500 px-2 py-1 text-[9px] font-bold text-white active:scale-95"
                  >
                    Hapus
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmId(null)}
                    aria-label="Batal hapus"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#2A3538]"
                  >
                    <X size={13} />
                  </button>
                </>
              ) : (
                <>
                  {onRename && (
                    <button
                      type="button"
                      onClick={() => startEditing(waypoint)}
                      aria-label={`Ubah nama ${waypoint.name}`}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#2A3538]"
                    >
                      <Pencil size={13} />
                    </button>
                  )}
                  {onDelete && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(null);
                        setConfirmId(waypoint.id);
                      }}
                      aria-label={`Hapus ${waypoint.name}`}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#2A3538]"
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
