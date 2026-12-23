'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Clapperboard,
  Download,
  Layers,
  Loader2,
  MoreHorizontal,
  Navigation,
  Video,
  Wand2,
} from 'lucide-react';
import type { FlyoverMapStyle } from '@/components/FlyoverMap';

export type OfflineRouteStatus = {
  downloading: boolean;
  /** Coarse percentage (0–100) while a download runs. */
  percent: number;
  /** A route region with this activity's name already exists on the device. */
  saved: boolean;
};

type Props = {
  hidden: boolean;
  isPro: boolean;
  mapStyle: FlyoverMapStyle;
  snapping: boolean;
  /** Planned routes get the "Ikuti Rute" circle. */
  showFollowRoute: boolean;
  /** Recorded tracks can be re-snapped to the road network. */
  showSnap: boolean;
  /** Hidden when the activity has no polyline to store offline. */
  showOffline: boolean;
  exportBusy: boolean;
  hudBusy: boolean;
  offline: OfflineRouteStatus;
  onFollowRoute: () => void;
  onToggleMapStyle: () => void;
  onSnap: () => void;
  onExport: () => void;
  onHudSticker: () => void;
  onSaveOffline: () => void;
};

const CIRCLE =
  'pointer-events-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-full border shadow-xl backdrop-blur active:scale-95';
const CIRCLE_IDLE = 'border-white/15 bg-[#151B1D]/85 text-slate-100';
const CIRCLE_BUSY = 'border-[#B9F51E]/60 bg-[#1E2E16] text-[#B9F51E]';

/**
 * One expandable circular menu replaces the old floating pills. The row is
 * horizontal and anchored to the top-right corner so it can never reach the
 * summary card below the HUD, on any phone height.
 */
export default function FlyoverQuickActions({
  hidden,
  isPro,
  mapStyle,
  snapping,
  showFollowRoute,
  showSnap,
  showOffline,
  exportBusy,
  hudBusy,
  offline,
  onFollowRoute,
  onToggleMapStyle,
  onSnap,
  onExport,
  onHudSticker,
  onSaveOffline,
}: Props) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  const busy = exportBusy || hudBusy || offline.downloading;

  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // A tap outside the FAB or its popover closes the menu.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const node = wrapperRef.current;
      if (node && event.target instanceof Node && node.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const runExport = () => {
    setOpen(false);
    onExport();
  };

  const runHudSticker = () => {
    setOpen(false);
    onHudSticker();
  };

  const runSaveOffline = () => {
    setOpen(false);
    onSaveOffline();
  };

  return (
    <div
      className={`pointer-events-none absolute right-3 top-[calc(env(safe-area-inset-top)+9.25rem)] z-40 flex flex-row-reverse items-center gap-2 transition-opacity duration-300 ${
        hidden ? 'pointer-events-none opacity-0' : 'opacity-100'
      }`}
    >
      <div ref={wrapperRef} className="pointer-events-auto relative z-50">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-label="Menu aksi flyover"
          aria-haspopup="menu"
          aria-expanded={open}
          title="Aksi Flyover"
          className={`relative ${CIRCLE} ${busy ? CIRCLE_BUSY : CIRCLE_IDLE}`}
        >
          {busy ? <Loader2 size={18} className="animate-spin" /> : <MoreHorizontal size={20} />}
          {busy && (
            <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border border-[#0D1112] bg-[#B9F51E]" />
          )}
        </button>

        {open && (
          <div
            role="menu"
            aria-label="Aksi flyover"
            className="absolute right-0 top-12 w-[16.5rem] overflow-hidden rounded-2xl border border-white/10 bg-[#0D1112]/95 p-1.5 text-slate-100 shadow-2xl backdrop-blur-xl"
          >
            <p className="px-2 pb-1 pt-0.5 text-[9px] font-semibold uppercase tracking-wide text-slate-500">
              Aksi Flyover
            </p>

            <button
              type="button"
              role="menuitem"
              onClick={runExport}
              className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition active:scale-[0.99] active:bg-white/10"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#B9F51E]/15 text-[#B9F51E]">
                {exportBusy ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Video size={16} />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[12px] font-bold text-slate-100">
                  Export Video (MP4)
                  {!isPro && (
                    <span className="rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[8px] font-bold text-[#0D1112]">
                      PRO
                    </span>
                  )}
                </span>
                <span
                  className={`block truncate text-[10px] ${
                    exportBusy ? 'text-[#B9F51E]' : 'text-slate-400'
                  }`}
                >
                  {exportBusy ? 'Merender video…' : 'Render 3D Flyover ke MP4'}
                </span>
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={runHudSticker}
              className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition active:scale-[0.99] active:bg-white/10"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-fuchsia-500/15 text-fuchsia-300">
                {hudBusy ? (
                  <Loader2 size={16} className="animate-spin" />
                ) : (
                  <Clapperboard size={16} />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[12px] font-bold text-slate-100">
                  Stiker Video HUD
                  {!isPro && (
                    <span className="rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[8px] font-bold text-[#0D1112]">
                      PRO
                    </span>
                  )}
                </span>
                <span
                  className={`block truncate text-[10px] ${
                    hudBusy ? 'text-fuchsia-200' : 'text-slate-400'
                  }`}
                >
                  {hudBusy ? 'Merender stiker…' : 'HUD hitam / green screen ≤ 30 dtk'}
                </span>
              </span>
            </button>

            {showOffline && (
              <button
                type="button"
                role="menuitem"
                onClick={runSaveOffline}
                className="flex w-full items-center gap-2.5 rounded-xl px-2 py-2 text-left transition active:scale-[0.99] active:bg-white/10"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-300">
                  {offline.downloading ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : offline.saved ? (
                    <Check size={16} />
                  ) : (
                    <Download size={16} />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-[12px] font-bold text-slate-100">
                    Simpan Peta Offline
                    {!isPro && (
                      <span className="rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[8px] font-bold text-[#0D1112]">
                        PRO
                      </span>
                    )}
                  </span>
                  <span
                    className={`block truncate text-[10px] ${
                      offline.downloading
                        ? 'text-sky-200'
                        : offline.saved
                          ? 'text-[#B9F51E]'
                          : 'text-slate-400'
                    }`}
                  >
                    {offline.downloading
                      ? `Mengunduh ${offline.percent}%…`
                      : offline.saved
                        ? 'Tersimpan di perangkat'
                        : 'Simpan koridor rute ini'}
                  </span>
                </span>
              </button>
            )}
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={onToggleMapStyle}
        aria-label={mapStyle === 'outdoor' ? 'Ganti ke gaya satelit' : 'Ganti ke gaya outdoor'}
        title="Layer"
        className={`${CIRCLE} ${CIRCLE_IDLE}`}
      >
        <Layers size={18} />
      </button>

      {showSnap && (
        <button
          type="button"
          onClick={onSnap}
          disabled={snapping}
          aria-label="Rapikan rute ke jalan"
          aria-busy={snapping}
          title="Rapikan ke Jalan"
          className={`${CIRCLE} ${CIRCLE_IDLE} text-[#B9F51E] disabled:opacity-60`}
        >
          {snapping ? <Loader2 size={18} className="animate-spin" /> : <Wand2 size={18} />}
        </button>
      )}

      {showFollowRoute && (
        <button
          type="button"
          onClick={onFollowRoute}
          aria-label="Ikuti rute ini"
          title="Ikuti Rute"
          className={`${CIRCLE} ${CIRCLE_IDLE}`}
        >
          <Navigation size={18} />
        </button>
      )}

      {/* Narrow phones keep only the spinner on the FAB. */}
      {busy && (
        <span
          className="pointer-events-none hidden items-center gap-1.5 rounded-full border border-sky-400/30 bg-[#0D1112]/90 px-2.5 py-1 text-[10px] font-semibold text-sky-200 shadow-xl backdrop-blur min-[360px]:flex"
          role="status"
        >
          <Loader2 size={12} className="animate-spin" />
          {hudBusy
            ? 'Merender stiker…'
            : exportBusy
              ? 'Merender video…'
              : `Mengunduh peta ${offline.percent}%`}
        </span>
      )}
    </div>
  );
}
