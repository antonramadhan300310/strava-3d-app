'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Globe2, Layers, Mountain } from 'lucide-react';
import { BASE_MAP_STYLE_LABELS, type BaseMapStyle } from '@/lib/mapStyle';

type Props = {
  value: BaseMapStyle;
  onChange: (style: BaseMapStyle) => void;
  /** Trigger classes; defaults to the 48 px floating button used by MapView. */
  triggerClassName?: string;
  iconSize?: number;
};

type LayerOption = {
  value: BaseMapStyle;
  description: string;
  hint?: string;
  icon: React.ReactNode;
};

const PANEL_WIDTH = 236;
/** Rough panel height, used to keep the popover inside a short viewport. */
const PANEL_HEIGHT = 208;

const OPTIONS: LayerOption[] = [
  {
    value: 'outdoor',
    description: 'Peta vektor + kontur 3D',
    icon: <Mountain size={16} />,
  },
  {
    value: 'satellite',
    description: 'Citra Esri World Imagery',
    hint: 'Butuh internet',
    icon: <Globe2 size={16} />,
  },
];

export default function MapLayerSwitcher({
  value,
  onChange,
  triggerClassName,
  iconSize = 20,
}: Props) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ top: number; left: number } | null>(null);

  const close = useCallback(() => setAnchor(null), []);

  const open = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const left = Math.min(
      Math.max(8, rect.right - PANEL_WIDTH),
      Math.max(8, window.innerWidth - PANEL_WIDTH - 8),
    );
    const top = Math.min(rect.bottom + 8, Math.max(8, window.innerHeight - PANEL_HEIGHT - 8));
    setAnchor({ top, left });
  }, []);

  useEffect(() => {
    if (!anchor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [anchor, close]);

  const select = (next: BaseMapStyle) => {
    close();
    if (next !== value) onChange(next);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (anchor ? close() : open())}
        aria-label={`Gaya peta: ${BASE_MAP_STYLE_LABELS[value]}`}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        title="Gaya peta"
        className={
          triggerClassName ??
          'flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-[#151B1D]/85 text-slate-100 shadow-xl backdrop-blur transition active:scale-95 active:bg-[#1E2E16]'
        }
      >
        <Layers size={iconSize} />
      </button>

      {anchor &&
        typeof document !== 'undefined' &&
        createPortal(
          <>
            <button
              type="button"
              aria-label="Tutup pilihan gaya peta"
              onClick={close}
              className="fixed inset-0 z-[9998] cursor-default bg-transparent"
            />
            <div
              role="menu"
              aria-label="Gaya peta"
              style={{ top: anchor.top, left: anchor.left, width: PANEL_WIDTH }}
              className="fixed z-[9999] rounded-2xl border border-white/10 bg-[#151B1D]/95 p-1.5 shadow-2xl backdrop-blur"
            >
              <p className="px-2 pb-1 pt-1 text-[9px] font-semibold uppercase tracking-[0.18em] text-slate-500">
                Gaya Peta
              </p>
              {OPTIONS.map((option) => {
                const selected = option.value === value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    onClick={() => select(option.value)}
                    className={`flex w-full items-start gap-2.5 rounded-xl px-2 py-2 text-left transition active:scale-[0.98] ${
                      selected ? 'bg-[#B9F51E]/10' : 'active:bg-[#1E2E16]/70'
                    }`}
                  >
                    <span
                      className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        selected
                          ? 'bg-[#B9F51E]/20 text-[#B9F51E]'
                          : 'bg-white/5 text-slate-300'
                      }`}
                    >
                      {option.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="text-[12px] font-semibold text-slate-100">
                          {BASE_MAP_STYLE_LABELS[option.value]}
                        </span>
                        {selected && <Check size={12} className="text-[#B9F51E]" />}
                      </span>
                      <span className="mt-0.5 block text-[10px] leading-snug text-slate-400">
                        {option.description}
                      </span>
                      {option.hint && (
                        <span className="mt-0.5 block text-[9px] leading-snug text-slate-500">
                          {option.hint}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}
