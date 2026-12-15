'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  HardDrive,
  Loader2,
  Lock,
  MapPin,
  Mountain,
  Route as RouteIcon,
  Trash2,
  X,
} from 'lucide-react';
import { useOfflineMaps } from '@/hooks/useOfflineMaps';
import type { MapProvider } from '@/lib/mapProvider';
import { canUseOfflineMaps, OFFLINE_MAP_PRO_REASON } from '@/lib/offlineAccess';
import { estimateAreaTiles, estimateRouteTiles } from '@/lib/offlineMaps';
import {
  DEFAULT_OFFLINE_ZOOM,
  formatMegabytes,
  estimateOfflineRegionSize,
  MAX_OFFLINE_TILES,
  ROUTE_CORRIDOR_BUFFER_METERS,
  TERRAIN_MAX_ZOOM,
  type Bounds,
  type LngLat,
} from '@/lib/tileMath';
import type { OfflineRegion } from '@/lib/offlineMapTypes';

export type OfflineRouteTarget = {
  name: string;
  coordinates: LngLat[];
};

type Props = {
  open: boolean;
  onClose: () => void;
  isPro: boolean;
  onRequirePro: (reason?: string) => void;
  provider: MapProvider;
  getBounds: () => Bounds | null;
  route?: OfflineRouteTarget | null;
  initialMode?: 'area' | 'route';
  onNotice?: (message: string) => void;
  /** Coarse download status so the activity action menu can show progress. */
  onDownloadStateChange?: (
    state: { downloading: boolean; percent: number } | null,
  ) => void;
};

type SheetTab = 'download' | 'saved';
type DownloadMode = 'area' | 'route';

export default function OfflineMapSheet({
  open,
  onClose,
  isPro,
  onRequirePro,
  provider,
  getBounds,
  route = null,
  initialMode = 'area',
  onNotice,
  onDownloadStateChange,
}: Props) {
  const maps = useOfflineMaps(open);
  const [mounted, setMounted] = useState(false);
  const [tab, setTab] = useState<SheetTab>('download');
  const [mode, setMode] = useState<DownloadMode>('area');
  const [areaBounds, setAreaBounds] = useState<Bounds | null>(null);
  const [name, setName] = useState('');
  const [includeTerrain, setIncludeTerrain] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const nameTouchedRef = useRef(false);
  const reportedStatusRef = useRef('idle');
  const allowed = canUseOfflineMaps({ isPro });

  useEffect(() => setMounted(true), []);

  // Rounded to 10% so the parent only re-renders a handful of times.
  useEffect(() => {
    const next = maps.downloading
      ? {
          downloading: true,
          percent: Math.min(100, Math.round((maps.progress?.percent ?? 0) / 10) * 10),
        }
      : null;
    const key = next ? `${next.percent}` : 'idle';
    if (reportedStatusRef.current === key) return;
    reportedStatusRef.current = key;
    onDownloadStateChange?.(next);
  }, [maps.downloading, maps.progress?.percent, onDownloadStateChange]);

  useEffect(() => {
    if (!open) return;
    nameTouchedRef.current = false;
    setTab('download');
    setMode(route && initialMode === 'route' ? 'route' : 'area');
    setIncludeTerrain(false);
    setConfirmDeleteId(null);
    setAreaBounds(getBounds());
  }, [open, route, initialMode, getBounds]);

  const defaultName = useMemo(() => {
    if (mode === 'route' && route) return route.name;
    if (areaBounds) {
      const lat = (areaBounds.south + areaBounds.north) / 2;
      const lng = (areaBounds.west + areaBounds.east) / 2;
      return `Area ${lat.toFixed(3)}, ${lng.toFixed(3)}`;
    }
    return 'Area Peta';
  }, [mode, route, areaBounds]);

  useEffect(() => {
    if (nameTouchedRef.current) return;
    setName(defaultName);
  }, [defaultName]);

  const estimateTiles = useMemo(() => {
    if (mode === 'route') {
      return estimateRouteTiles(
        route?.coordinates ?? null,
        ROUTE_CORRIDOR_BUFFER_METERS,
        DEFAULT_OFFLINE_ZOOM.minZoom,
        DEFAULT_OFFLINE_ZOOM.maxZoom,
      );
    }
    return estimateAreaTiles(
      areaBounds,
      DEFAULT_OFFLINE_ZOOM.minZoom,
      DEFAULT_OFFLINE_ZOOM.maxZoom,
    );
  }, [mode, route, areaBounds]);

  const effectiveTileCount = estimateTiles.truncated
    ? MAX_OFFLINE_TILES + 1
    : estimateTiles.total;

  const estimate = useMemo(() => {
    const terrainTiles = includeTerrain
      ? estimateTiles.tiles.filter((tile) => tile.z <= TERRAIN_MAX_ZOOM).length
      : 0;
    return estimateOfflineRegionSize({
      baseTileCount: effectiveTileCount,
      tileSourceCount: 1,
      terrainTileCount: terrainTiles,
      includeTerrain,
    });
  }, [effectiveTileCount, estimateTiles.tiles, includeTerrain]);

  const tooLarge = estimateTiles.truncated || estimate.exceedsLimit;
  const missingTarget =
    (mode === 'area' && !areaBounds) || (mode === 'route' && !route);

  const refreshArea = useCallback(() => {
    setAreaBounds(getBounds());
    onNotice?.('Area mengikuti posisi peta saat ini.');
  }, [getBounds, onNotice]);

  const handleDownload = async () => {
    if (!allowed) {
      onRequirePro(OFFLINE_MAP_PRO_REASON);
      return;
    }
    if (missingTarget) {
      onNotice?.(
        mode === 'area'
          ? 'Peta belum siap. Geser peta lalu coba lagi.'
          : 'Rute ini belum punya cukup titik untuk diunduh.',
      );
      return;
    }
    if (tooLarge) {
      onNotice?.('Area terlalu besar. Perkecil area atau turunkan zoom.');
      return;
    }

    const region = await maps.download({
      name: name.trim() || defaultName,
      provider,
      mode,
      bounds: mode === 'area' ? areaBounds : null,
      coordinates: mode === 'route' ? route?.coordinates ?? null : null,
      minZoom: DEFAULT_OFFLINE_ZOOM.minZoom,
      maxZoom: DEFAULT_OFFLINE_ZOOM.maxZoom,
      includeTerrain,
      bufferMeters: ROUTE_CORRIDOR_BUFFER_METERS,
    });
    if (region) {
      onNotice?.(
        region.failedRequests > 0
          ? `Peta offline "${region.name}" tersimpan dengan ${region.failedRequests} item gagal.`
          : `Peta offline "${region.name}" tersimpan.`,
      );
      setTab('saved');
    }
  };

  if (!open || !mounted) return null;

  const content = (
    <div className="fixed inset-0 z-[9999] flex items-end justify-center bg-[#0D1112]/80 backdrop-blur-sm sm:items-center">
      <button
        type="button"
        aria-label="Tutup Peta Offline"
        onClick={onClose}
        className="absolute inset-0 h-full w-full cursor-default"
      />

      <div className="relative flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-[#151B1D] shadow-2xl sm:mb-4 sm:rounded-2xl">
        <header className="shrink-0 border-b border-white/10 bg-gradient-to-br from-[#B9F51E]/10 via-[#151B1D] to-[#151B1D] px-4 pb-3 pt-[calc(env(safe-area-inset-top)+0.75rem)] sm:pt-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#B9F51E] text-[#0D1112] shadow-lg shadow-[#B9F51E]/25">
                <Download size={20} />
              </span>
              <div className="min-w-0">
                <h2 className="flex items-center gap-1.5 text-base font-bold leading-tight text-slate-100">
                  Peta Offline
                  {!allowed && (
                    <span className="flex items-center gap-0.5 rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[9px] font-bold text-[#0D1112]">
                      <Lock size={9} />
                      PRO
                    </span>
                  )}
                </h2>
                <p className="text-[11px] text-slate-400">
                  Simpan area atau koridor rute agar peta tetap jalan tanpa sinyal.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Tutup"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 active:bg-[#1E2E16]"
            >
              <X size={18} />
            </button>
          </div>

          <div
            className="mt-3 flex items-center gap-1 rounded-xl border border-white/10 bg-[#0D1112]/60 p-1"
            role="tablist"
            aria-label="Menu Peta Offline"
          >
            <SheetTabButton
              active={tab === 'download'}
              onClick={() => setTab('download')}
              label="Unduh Area Ini"
            />
            <SheetTabButton
              active={tab === 'saved'}
              onClick={() => setTab('saved')}
              label={`Area Tersimpan (${maps.regions.length})`}
            />
          </div>
        </header>

        <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-3">
          {tab === 'download' ? (
            <>
              <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-[#0D1112]/60 p-1">
                <ModeButton
                  active={mode === 'area'}
                  onClick={() => setMode('area')}
                  icon={<MapPin size={14} />}
                  label="Area Layar"
                />
                <ModeButton
                  active={mode === 'route'}
                  onClick={() => setMode('route')}
                  icon={<RouteIcon size={14} />}
                  label="Koridor Rute"
                  disabled={!route}
                />
              </div>

              <label htmlFor="offline-area-name" className="mb-1 block text-[11px] text-slate-400">
                Nama area
              </label>
              <input
                id="offline-area-name"
                value={name}
                onChange={(event) => {
                  nameTouchedRef.current = true;
                  setName(event.target.value);
                }}
                className="mb-3 w-full rounded-xl border border-[#2A3538] bg-[#1E2E16] px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-[#B9F51E]"
                placeholder="Contoh: Bukit Cinta"
              />

              {mode === 'route' && route ? (
                <div className="mb-3 rounded-xl border border-sky-400/25 bg-sky-500/10 px-3 py-2.5">
                  <p className="flex items-center gap-1.5 text-[11px] font-semibold text-sky-200">
                    <RouteIcon size={13} />
                    {route.name}
                  </p>
                  <p className="mt-0.5 text-[10px] text-slate-400">
                    Koridor ±{(ROUTE_CORRIDOR_BUFFER_METERS / 1000).toFixed(1)} km di kiri-kanan
                    rute • z{DEFAULT_OFFLINE_ZOOM.minZoom}–z{DEFAULT_OFFLINE_ZOOM.maxZoom}
                  </p>
                </div>
              ) : (
                <div className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0D1112]/60 px-3 py-2">
                  <p className="min-w-0 text-[10px] text-slate-400">
                    Area mengikuti batas peta aktif • z{DEFAULT_OFFLINE_ZOOM.minZoom}–z
                    {DEFAULT_OFFLINE_ZOOM.maxZoom}
                  </p>
                  <button
                    type="button"
                    onClick={refreshArea}
                    className="shrink-0 rounded-full border border-white/15 bg-[#151B1D] px-2.5 py-1 text-[10px] font-semibold text-slate-200 active:scale-95"
                  >
                    Perbarui
                  </button>
                </div>
              )}

              <button
                type="button"
                role="switch"
                aria-checked={includeTerrain}
                onClick={() => setIncludeTerrain((value) => !value)}
                className="mb-3 flex w-full items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0D1112]/60 px-3 py-2.5 text-left"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Mountain size={16} className="shrink-0 text-[#B9F51E]" />
                  <span className="min-w-0">
                    <span className="block text-[12px] font-semibold text-slate-100">
                      Sertakan Kontur 3D
                    </span>
                    <span className="block text-[10px] text-slate-400">
                      DEM terrain sampai z{TERRAIN_MAX_ZOOM} agar relief tetap tampil offline.
                    </span>
                  </span>
                </span>
                <span
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${
                    includeTerrain ? 'bg-[#B9F51E]' : 'bg-slate-600'
                  }`}
                >
                  <span
                    className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition ${
                      includeTerrain ? 'left-[1.375rem]' : 'left-0.5'
                    }`}
                  />
                </span>
              </button>

              <div
                className={`mb-3 rounded-xl border px-3 py-2.5 ${
                  tooLarge
                    ? 'border-rose-400/40 bg-rose-500/10'
                    : 'border-[#B9F51E]/25 bg-[#B9F51E]/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="flex items-center gap-1.5 font-semibold text-slate-100">
                    {tooLarge ? (
                      <AlertTriangle size={13} className="text-rose-300" />
                    ) : (
                      <CheckCircle2 size={13} className="text-[#B9F51E]" />
                    )}
                    Estimasi unduhan
                  </span>
                  <span
                    className={`font-bold tabular-nums ${
                      tooLarge ? 'text-rose-300' : 'text-[#B9F51E]'
                    }`}
                  >
                    {formatMegabytes(estimate.estimatedBytes)}
                  </span>
                </div>
                <p className="mt-1 text-[10px] text-slate-400">
                  {estimateTiles.truncated
                    ? `Lebih dari ${MAX_OFFLINE_TILES.toLocaleString('id-ID')} tile`
                    : `${effectiveTileCount.toLocaleString('id-ID')} tile`}
                  {includeTerrain
                    ? ` + ${estimate.terrainTileCount.toLocaleString('id-ID')} tile terrain`
                    : ''}{' '}
                  • batas {MAX_OFFLINE_TILES.toLocaleString('id-ID')} tile/area
                </p>
                {tooLarge && (
                  <p className="mt-1 text-[10px] font-medium text-rose-300">
                    Area terlalu besar. Perkecil area atau turunkan zoom.
                  </p>
                )}
              </div>

              {maps.progress && maps.downloading && (
                <div className="mb-3 rounded-xl border border-sky-400/30 bg-sky-500/10 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-sky-100">
                    <span className="flex items-center gap-1.5">
                      <Loader2 size={13} className="animate-spin" />
                      Mengunduh {maps.progress.percent}%
                    </span>
                    <span className="tabular-nums">
                      {maps.progress.downloaded}/{maps.progress.total}
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#0D1112]">
                    <div
                      className="h-full rounded-full bg-[#B9F51E] transition-[width] duration-200"
                      style={{ width: `${maps.progress.percent}%` }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={maps.cancel}
                    className="mt-2 w-full rounded-lg border border-white/15 bg-[#151B1D] py-1.5 text-[11px] font-semibold text-rose-300 active:scale-[0.99]"
                  >
                    Batal
                  </button>
                </div>
              )}

              {maps.error && (
                <p className="mb-3 rounded-xl bg-rose-500/95 px-3 py-2 text-center text-[11px] font-medium text-white">
                  {maps.error}
                </p>
              )}

              <button
                type="button"
                onClick={() => void handleDownload()}
                disabled={maps.downloading || (allowed && (missingTarget || tooLarge))}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#B9F51E] py-3 text-sm font-bold text-[#0D1112] shadow-lg shadow-[#B9F51E]/20 transition active:scale-[0.99] disabled:opacity-50"
              >
                {maps.downloading ? (
                  <Loader2 size={17} className="animate-spin" />
                ) : allowed ? (
                  <Download size={17} />
                ) : (
                  <Lock size={16} />
                )}
                {maps.downloading
                  ? 'Mengunduh…'
                  : allowed
                    ? mode === 'route'
                      ? 'Unduh Koridor Rute'
                      : 'Unduh Area Ini'
                    : 'Buka PRO untuk Mengunduh'}
              </button>
              {!allowed && (
                <p className="mt-2 text-center text-[10px] text-slate-500">
                  PRO Trial juga bisa mengunduh peta offline.
                </p>
              )}
            </>
          ) : (
            <SavedRegionList
              regions={maps.regions}
              loading={maps.loading}
              confirmDeleteId={confirmDeleteId}
              onAskDelete={setConfirmDeleteId}
              onDelete={(regionId) => {
                setConfirmDeleteId(null);
                void maps.remove(regionId);
              }}
            />
          )}
        </div>

        <footer className="shrink-0 border-t border-white/10 bg-[#151B1D] px-4 pt-2.5 pb-[calc(env(safe-area-inset-bottom)+0.9rem)]">
          <p className="flex items-center justify-center gap-1.5 text-[10px] text-slate-400">
            <HardDrive size={11} />
            {maps.usage.regionCount} area tersimpan • {formatMegabytes(maps.usage.bytes)} terpakai
            {maps.usage.native ? '' : ' • penyimpanan web'}
          </p>
        </footer>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}

function SheetTabButton({
  active,
  onClick,
  label,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`flex-1 rounded-lg px-2 py-2 text-[11px] font-bold transition active:scale-[0.98] ${
        active ? 'bg-[#B9F51E] text-[#0D1112]' : 'text-slate-300 active:bg-[#1E2E16]'
      }`}
    >
      {label}
    </button>
  );
}

function ModeButton({
  active,
  onClick,
  icon,
  label,
  disabled = false,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      disabled={disabled}
      className={`flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[11px] font-semibold transition active:scale-[0.98] disabled:opacity-40 ${
        active ? 'bg-[#B9F51E] text-[#0D1112]' : 'text-slate-300 active:bg-[#1E2E16]'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function SavedRegionList({
  regions,
  loading,
  confirmDeleteId,
  onAskDelete,
  onDelete,
}: {
  regions: OfflineRegion[];
  loading: boolean;
  confirmDeleteId: string | null;
  onAskDelete: (regionId: string | null) => void;
  onDelete: (regionId: string) => void;
}) {
  if (loading && regions.length === 0) {
    return (
      <p className="flex items-center justify-center gap-2 py-10 text-xs text-slate-400">
        <Loader2 size={15} className="animate-spin" />
        Memuat area tersimpan…
      </p>
    );
  }

  if (regions.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-10 text-center">
        <MapPin size={28} className="text-slate-600" />
        <p className="text-xs font-semibold text-slate-300">Belum ada peta offline</p>
        <p className="max-w-[16rem] text-[10px] text-slate-500">
          Unduh area layar atau koridor rute, lalu area itu muncul di sini dan siap dipakai tanpa
          internet.
        </p>
      </div>
    );
  }

  return (
    <ul className="flex flex-col gap-2">
      {regions.map((region) => (
        <li
          key={region.id}
          className="rounded-xl border border-white/10 bg-[#0D1112]/60 px-3 py-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[12px] font-semibold text-slate-100">{region.name}</p>
              <p className="mt-0.5 text-[10px] text-slate-400">
                {formatMegabytes(region.bytes)} • {region.tileCount.toLocaleString('id-ID')} tile •{' '}
                {new Date(region.createdAt).toLocaleDateString('id-ID', {
                  day: '2-digit',
                  month: 'short',
                  year: 'numeric',
                })}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-1">
                <span className="rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-sky-200">
                  {region.mode === 'route' ? 'Koridor Rute' : 'Area Layar'}
                </span>
                {region.includeTerrain && (
                  <span className="rounded-full bg-emerald-400/15 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300">
                    3D
                  </span>
                )}
                <span className="rounded-full bg-white/5 px-1.5 py-0.5 text-[9px] font-medium text-slate-400">
                  z{region.minZoom}–z{region.maxZoom}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                confirmDeleteId === region.id ? onDelete(region.id) : onAskDelete(region.id)
              }
              aria-label={
                confirmDeleteId === region.id
                  ? `Konfirmasi hapus ${region.name}`
                  : `Hapus ${region.name}`
              }
              className={`flex h-8 shrink-0 items-center gap-1 rounded-full border px-2 text-[10px] font-semibold transition active:scale-95 ${
                confirmDeleteId === region.id
                  ? 'border-rose-400/50 bg-rose-500/20 text-rose-200'
                  : 'border-white/15 bg-[#151B1D] text-slate-300'
              }`}
            >
              <Trash2 size={13} />
              {confirmDeleteId === region.id ? 'Yakin?' : 'Hapus'}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
