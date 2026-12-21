'use client';

import { useMemo, useState } from 'react';
import { Check, MapPin, X } from 'lucide-react';
import {
  HIKE_WAYPOINT_CATEGORIES,
  formatWaypointDistance,
  formatWaypointElapsed,
  formatWaypointElevation,
  nextWaypointName,
  type HikeWaypoint,
  type HikeWaypointCategory,
  type WaypointDraft,
} from '@/lib/hikeWaypoints';
import WaypointIcon from '@/components/WaypointIcon';
import WaypointList from '@/components/WaypointList';

/**
 * Bottom sheet opened by "+ Tandai Pos". The GPS fix, elevation, distance and
 * elapsed time were locked the moment the button was tapped (`draft`), so the
 * athlete can pick a category and type a name without the recording stopping.
 */
export function HikeWaypointCaptureSheet({
  draft,
  waypoints,
  onSave,
  onClose,
}: {
  draft: WaypointDraft;
  waypoints: HikeWaypoint[];
  onSave: (input: { name: string; category: HikeWaypointCategory }) => void;
  onClose: () => void;
}) {
  const [category, setCategory] = useState<HikeWaypointCategory>('pos');
  const [name, setName] = useState(() => nextWaypointName('pos', waypoints));
  const [touched, setTouched] = useState(false);

  const suggestion = useMemo(
    () => nextWaypointName(category, waypoints),
    [category, waypoints],
  );
  const elevation = formatWaypointElevation(draft.elevation);
  const shownName = touched ? name : suggestion;

  const selectCategory = (next: HikeWaypointCategory) => {
    // Only follow the auto-numbering while the athlete has not typed a name.
    if (!touched || name === suggestion) setName(nextWaypointName(next, waypoints));
    setCategory(next);
  };

  return (
    <div className="absolute inset-0 z-[60] flex items-end justify-center bg-[#0D1112]/70 backdrop-blur-sm">
      <div
        role="dialog"
        aria-label="Tandai Pos"
        className="w-full max-w-md rounded-t-2xl border border-white/10 bg-[#151B1D] p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] shadow-2xl"
      >
        <div className="mb-2 flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
              <MapPin size={15} className="text-[#B9F51E]" />
              Tandai Pos
            </h2>
            <p className="mt-0.5 text-[10px] text-slate-400">
              Koordinat dikunci saat tombol diketuk. Rekaman GPS tetap berjalan.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup"
            className="rounded-full p-1 text-slate-400 active:bg-[#1E2E16]"
          >
            <X size={18} />
          </button>
        </div>

        <div className="mb-3 grid grid-cols-3 gap-1.5 rounded-xl bg-[#1E2E16]/70 px-3 py-2 text-center">
          <LockedMetric label="Elevasi" value={elevation ?? '—'} />
          <LockedMetric label="Jarak" value={formatWaypointDistance(draft.distanceFromStart)} />
          <LockedMetric label="Waktu" value={formatWaypointElapsed(draft.elapsedSeconds)} />
        </div>

        <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Kategori pos">
          {HIKE_WAYPOINT_CATEGORIES.map((meta) => {
            const selected = meta.key === category;
            return (
              <button
                key={meta.key}
                type="button"
                onClick={() => selectCategory(meta.key)}
                aria-pressed={selected}
                className={`flex flex-col items-center gap-1 rounded-xl border px-1 py-2 text-[10px] font-semibold transition active:scale-95 ${
                  selected
                    ? 'border-[#B9F51E] bg-[#B9F51E]/15 text-[#B9F51E]'
                    : 'border-white/10 bg-[#1E2E16]/60 text-slate-300'
                }`}
              >
                <WaypointIcon category={meta.key} size={18} />
                {meta.label}
              </button>
            );
          })}
        </div>

        <label htmlFor="waypoint-name" className="mb-1 mt-3 block text-xs text-slate-400">
          Nama pos
        </label>
        <input
          id="waypoint-name"
          value={shownName}
          onChange={(event) => {
            setTouched(true);
            setName(event.target.value);
          }}
          placeholder={suggestion}
          className="mb-3 w-full rounded-xl border border-[#2A3538] bg-[#1E2E16] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-[#B9F51E]"
        />
        <p className="mb-3 -mt-2 text-[10px] text-slate-500">
          Saran otomatis: {suggestion}. Tambahkan nama di belakangnya, mis. “{suggestion} Salikur”.
        </p>

        <button
          type="button"
          onClick={() => onSave({ name: shownName.trim() || suggestion, category })}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#B9F51E] py-3 text-sm font-semibold text-[#0D1112] transition active:scale-[0.98] hover:bg-[#A5E012]"
        >
          <Check size={16} />
          Simpan Pos
        </button>
      </div>
    </div>
  );
}

function LockedMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col">
      <span className="text-[9px] uppercase tracking-wide text-slate-400">{label}</span>
      <span className="text-xs font-semibold tabular-nums text-slate-100">{value}</span>
    </div>
  );
}

/** Quick "view / delete" list for a mis-tapped pin while the recording runs. */
export function HikeWaypointQuickList({
  waypoints,
  onDelete,
  onRename,
  onClose,
}: {
  waypoints: HikeWaypoint[];
  onDelete: (id: string) => void;
  onRename?: (id: string, name: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="absolute inset-0 z-[60] flex items-end justify-center bg-[#0D1112]/70 backdrop-blur-sm">
      <div
        role="dialog"
        aria-label="Pos yang sudah ditandai"
        className="flex max-h-[70vh] w-full max-w-md flex-col rounded-t-2xl border border-white/10 bg-[#151B1D] p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] shadow-2xl"
      >
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-100">
            Pos Ditandai ({waypoints.length})
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup"
            className="rounded-full p-1 text-slate-400 active:bg-[#1E2E16]"
          >
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <WaypointList
            waypoints={waypoints}
            onRename={onRename}
            onDelete={onDelete}
            emptyLabel="Belum ada pos. Ketuk + Tandai Pos saat melewati pos atau sumber air."
          />
        </div>
      </div>
    </div>
  );
}
