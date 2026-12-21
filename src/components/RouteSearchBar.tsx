'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ClipboardPaste, Loader2, MapPin, RotateCw, Search, X } from 'lucide-react';
import { resolveShortMapLink, searchPlaces, type PlaceSuggestion } from '@/lib/geocoding';
import {
  extractGoogleMapsUrl,
  formatDistanceMeters,
  haversineMeters,
  isShortMapsLink,
  resolvePlaceInput,
  type ResolvedPlaceInput,
} from '@/lib/placeSearch';
import type { LngLat } from '@/lib/polyline';

const MIN_QUERY_LENGTH = 3;
const DEBOUNCE_MS = 300;
const PLACEHOLDER = 'Cari tempat, alamat, koordinat, atau link Google Maps...';
const SHORT_LINK_HINT = 'buka di Google Maps lalu salin koordinatnya';

function shortLinkErrorMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return `Gagal membaca link pendek—${SHORT_LINK_HINT}`;
  if (/buka di Google Maps lalu salin/i.test(trimmed)) return trimmed;
  return `${trimmed}—${SHORT_LINK_HINT}`;
}

type InstantPick = Extract<ResolvedPlaceInput, { kind: 'coordinates' }>;
type InputNotice = Extract<ResolvedPlaceInput, { kind: 'notice' }>;
type ShortLinkError = { message: string; retryable: boolean };
type Anchor = { top: number; left: number; width: number; maxHeight: number };

type Props = {
  onSelect: (coords: LngLat) => void;
  getBiasCenter: () => LngLat | null;
};

export default function RouteSearchBar({ onSelect, getBiasCenter }: Props) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [canPaste, setCanPaste] = useState(false);
  const [shortLinkPlace, setShortLinkPlace] = useState<InstantPick | null>(null);
  const [shortLinkError, setShortLinkError] = useState<ShortLinkError | null>(null);
  const [shortLinkRetry, setShortLinkRetry] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const keepFocusRef = useRef(false);

  const resolved = useMemo(() => resolvePlaceInput(query), [query]);
  const shortLinkUrl = useMemo(() => {
    const url = extractGoogleMapsUrl(query);
    return url && isShortMapsLink(url) ? url : null;
  }, [query]);
  const shortLinkPending = Boolean(shortLinkUrl) && !shortLinkPlace && !shortLinkError;
  const instant: InstantPick | null =
    resolved.kind === 'coordinates' ? resolved : shortLinkPlace;
  const notice: InputNotice | null =
    resolved.kind === 'notice' && !shortLinkUrl ? resolved : null;
  const searchQuery = resolved.kind === 'query' ? resolved.query : '';

  useEffect(() => {
    setShortLinkPlace(null);
    setShortLinkError(null);
    if (!shortLinkUrl) return;

    const controller = new AbortController();
    void resolveShortMapLink(shortLinkUrl, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          setShortLinkError({ message: result.message, retryable: result.retryable });
        }
        return;
      }
      setShortLinkPlace({ kind: 'coordinates', ...result.place });
      setOpen(true);
    });

    return () => controller.abort();
  }, [shortLinkUrl, shortLinkRetry]);

  const distanceLabelFor = useCallback(
    (lat: number, lng: number): string | null => {
      const center = getBiasCenter();
      if (!center) return null;
      return formatDistanceMeters(haversineMeters({ lat: center[1], lng: center[0] }, { lat, lng }));
    },
    [getBiasCenter],
  );
  const instantDistanceLabel = instant ? distanceLabelFor(instant.lat, instant.lng) : null;

  useEffect(() => {
    setCanPaste(
      typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function',
    );
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    if (searchQuery.length < MIN_QUERY_LENGTH) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);

    const timer = window.setTimeout(() => {
      const center = getBiasCenter();
      searchPlaces(
        searchQuery,
        center ? { lat: center[1], lng: center[0] } : undefined,
        controller.signal,
      )
        .then((found) => {
          if (controller.signal.aborted) return;
          setResults(found);
          setOpen(true);
          if (found.length === 0) setError('Alamat tidak ditemukan.');
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setResults([]);
          setOpen(true);
          setError(
            cause instanceof Error ? cause.message : 'Pencarian alamat butuh koneksi internet',
          );
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, getBiasCenter]);

  const showDropdown = Boolean(
    open &&
      anchor &&
      (instant ||
        notice ||
        shortLinkPending ||
        shortLinkError ||
        loading ||
        results.length > 0 ||
        error),
  );

  const measure = useCallback(() => {
    const element = wrapperRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const available = viewportHeight - rect.bottom - 24;
    setAnchor({
      top: rect.bottom + 6,
      left: rect.left,
      width: rect.width,
      maxHeight: Math.max(140, Math.min(288, available)),
    });
  }, []);

  useEffect(() => {
    if (!open) {
      setAnchor(null);
      return;
    }
    measure();
    const viewport = window.visualViewport;
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
    };
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    // Covers taps that never move focus (map, blank space), where blur alone
    // would leave the portal dropdown stuck open.
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (dropdownRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  const updateQuery = useCallback((value: string) => {
    setQuery(value);
    setOpen(value.trim().length > 0);
  }, []);

  const clear = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setQuery('');
    setResults([]);
    setError(null);
    setOpen(false);
    setLoading(false);
    setShortLinkPlace(null);
    setShortLinkError(null);
  }, []);

  const retryShortLink = useCallback(() => {
    setShortLinkError(null);
    setShortLinkPlace(null);
    setOpen(true);
    setShortLinkRetry((value) => value + 1);
  }, []);

  const choose = useCallback(
    (coords: LngLat) => {
      onSelect(coords);
      clear();
    },
    [onSelect, clear],
  );

  const choosePlace = useCallback(
    (place: PlaceSuggestion) => {
      choose(place.coords);
    },
    [choose],
  );

  const paste = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      const trimmed = text?.trim() ?? '';
      if (!trimmed) {
        setOpen(true);
        setError('Clipboard kosong.');
        return;
      }
      updateQuery(trimmed);
    } catch {
      setOpen(true);
      setError('Tidak dapat membaca clipboard. Tempel manual dengan menekan lama di kolom pencarian.');
    }
  }, [updateQuery]);

  const handleBlur = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (keepFocusRef.current) return;
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
  }, []);

  const keepFocus = useCallback(() => {
    keepFocusRef.current = true;
    window.setTimeout(() => {
      keepFocusRef.current = false;
    }, 300);
  }, []);

  const dropdown =
    showDropdown && anchor && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={dropdownRef}
            role="listbox"
            aria-label="Hasil pencarian tempat"
            onMouseDown={keepFocus}
            onTouchStart={keepFocus}
            style={{
              top: anchor.top,
              left: anchor.left,
              width: anchor.width,
              maxHeight: anchor.maxHeight,
            }}
            className="fixed z-[9998] overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-[#0F1517] shadow-2xl ring-1 ring-black/40"
          >
            {instant && (
              <button
                type="button"
                role="option"
                aria-selected="false"
                onClick={() => choose(instant.coords)}
                className="flex w-full items-start gap-2 border-b border-white/10 bg-[#B9F51E]/10 px-3 py-2.5 text-left active:bg-[#B9F51E]/20"
              >
                <MapPin size={16} className="mt-0.5 shrink-0 text-[#B9F51E]" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm font-semibold text-white">
                      {instant.label}
                    </span>
                    <span className="shrink-0 rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[10px] font-bold text-[#0D1112]">
                      Koordinat / Link Maps
                    </span>
                    {instant.approximate && (
                      <span className="shrink-0 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-zinc-950">
                        Perkiraan lokasi
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block truncate text-[11px] text-slate-300">
                    {instant.approximate
                      ? 'Perkiraan dari nama tempat di link Google Maps'
                      : instant.source === 'google-maps'
                        ? 'Titik dari link Google Maps'
                        : 'Koordinat tempel'}
                  </span>
                </span>
                {instantDistanceLabel && (
                  <span className="shrink-0 whitespace-nowrap pt-0.5 text-[11px] tabular-nums text-slate-300">
                    {instantDistanceLabel}
                  </span>
                )}
              </button>
            )}

            {shortLinkPending && (
              <p className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5 text-xs text-slate-300">
                <Loader2 size={13} className="shrink-0 animate-spin text-[#B9F51E]" aria-hidden="true" />
                Membaca link Google Maps...
              </p>
            )}

            {shortLinkError && (
              <div className="border-b border-white/10 px-3 py-2.5">
                <p className="text-xs leading-relaxed text-amber-200">
                  {shortLinkErrorMessage(shortLinkError.message)}
                </p>
                <button
                  type="button"
                  onClick={retryShortLink}
                  title={
                    shortLinkError.retryable
                      ? 'Kesalahan sementara—aman untuk dicoba lagi'
                      : 'Ulangi pembacaan link'
                  }
                  className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-[#B9F51E]/60 px-2.5 py-1 text-[11px] font-semibold text-[#B9F51E] active:bg-[#B9F51E]/15"
                >
                  <RotateCw size={12} aria-hidden="true" />
                  Coba lagi
                </button>
              </div>
            )}

            {notice && (
              <p className="border-b border-white/10 px-3 py-2.5 text-xs leading-relaxed text-amber-200">
                {notice.message}
              </p>
            )}

            {loading && results.length === 0 && !instant && (
              <p className="px-3 py-2.5 text-xs text-slate-300">Mencari lokasi…</p>
            )}

            {error && !loading && (
              <p className="border-b border-white/10 px-3 py-2.5 text-xs text-rose-300" role="status">
                {error}
              </p>
            )}

            {results.map((place) => (
              <button
                key={place.id}
                type="button"
                role="option"
                aria-selected="false"
                onClick={() => choosePlace(place)}
                className="flex w-full items-start gap-2 border-b border-white/5 px-3 py-2 text-left last:border-b-0 active:bg-[#1E2E16]"
              >
                <MapPin size={15} className="mt-0.5 shrink-0 text-[#B9F51E]" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-50">
                    {place.name}
                  </span>
                  {place.subtitle && (
                    <span className="block truncate text-[11px] text-slate-400">
                      {place.subtitle}
                    </span>
                  )}
                </span>
                {place.distanceLabel && (
                  <span className="shrink-0 whitespace-nowrap pt-0.5 text-[11px] tabular-nums text-slate-300">
                    {place.distanceLabel}
                  </span>
                )}
              </button>
            ))}
          </div>,
          document.body,
        )
      : null;

  return (
    <div ref={wrapperRef} className="relative z-30" onBlur={handleBlur}>
      <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-[#151B1D]/95 px-3 py-2 shadow-2xl backdrop-blur">
        <Search size={16} className="shrink-0 text-slate-400" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => updateQuery(event.target.value)}
          onFocus={() => {
            if (query.trim()) setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
          }}
          placeholder={PLACEHOLDER}
          aria-label="Cari tempat, alamat, koordinat, atau link Google Maps"
          aria-expanded={showDropdown}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent text-sm text-slate-100 outline-none placeholder:text-slate-500"
        />
        {(loading || shortLinkPending) && (
          <Loader2 size={15} className="shrink-0 animate-spin text-[#B9F51E]" />
        )}
        {query.length > 0 ? (
          <button
            type="button"
            onClick={clear}
            aria-label="Hapus pencarian"
            className="shrink-0 rounded-full p-1 text-slate-400 active:bg-[#1E2E16]"
          >
            <X size={15} />
          </button>
        ) : (
          canPaste && (
            <button
              type="button"
              onClick={() => void paste()}
              aria-label="Tempel dari clipboard"
              title="Tempel koordinat atau link Google Maps"
              className="shrink-0 rounded-full p-1 text-slate-300 active:bg-[#1E2E16]"
            >
              <ClipboardPaste size={15} />
            </button>
          )
        )}
      </div>

      {dropdown}
    </div>
  );
}
