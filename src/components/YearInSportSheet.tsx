'use client';

import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  CalendarDays,
  Clapperboard,
  Clock,
  Download,
  Flame,
  Loader2,
  Mountain,
  Share2,
  TrendingUp,
  Trophy,
} from 'lucide-react';
import AllmovaLogo from '@/components/AllmovaLogo';
import YearInSportVideoSheet from '@/components/YearInSportVideoSheet';
import { useAuth } from '@/context/AuthContext';
import type { ActivityRecord } from '@/lib/activity';
import {
  RECAP_PERIOD_KINDS,
  RECAP_PERIOD_KIND_LABELS,
  RECAP_SUB_PERIOD_OPTIONS,
  computeYearSummary,
  defaultSubPeriod,
  formatPeriodLabel,
  formatSubPeriodLabel,
  formatYearDistanceKm,
  formatYearDuration,
  formatYearElevationM,
  formatYearHighlightDate,
  getAvailableActivityYears,
  getAvailableSubPeriods,
  makeRecapPeriod,
  recapPeriodKey,
  yearSportMeta,
  type RecapPeriod,
  type RecapPeriodKind,
  type RecapSubPeriodKind,
} from '@/lib/yearSummary';
import {
  SHARE_SIZE_LABELS,
  renderYearSummaryCard,
  yearSummaryCardFileName,
  type ShareSizeKey,
} from '@/lib/shareCard';
import { saveCardImage, shareCardImage, type SaveImageOutcome } from '@/lib/shareImage';

type Props = {
  activities: ActivityRecord[];
  onClose: () => void;
  onNotice?: (message: string) => void;
};

type BusyAction = 'share' | 'save' | null;

const SAVE_NOTICES: Record<SaveImageOutcome['location'], string> = {
  gallery: 'Rekap tahunan disimpan ke Galeri perangkat',
  documents: 'Rekap tahunan disimpan di folder Documents',
  'share-sheet': 'Pilih "Simpan ke File" untuk menyimpan rekap',
  download: 'Rekap tahunan berhasil diunduh',
};

const SIZE_KEYS: ShareSizeKey[] = ['story', 'feed'];

function clampSubPeriod(kind: RecapSubPeriodKind, value: number): number {
  const max = kind === 'half' ? 2 : kind === 'quarter' ? 4 : 12;
  if (!Number.isFinite(value)) return 1;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

/** Year in Sport recap: period switcher, hero stats, monthly bars and records. */
export default function YearInSportSheet({ activities, onClose, onNotice }: Props) {
  const { isPro } = useAuth();
  const years = useMemo(() => getAvailableActivityYears(activities), [activities]);
  const availableYears = useMemo(
    () => (years.length > 0 ? years : [new Date().getFullYear()]),
    [years],
  );

  const [selectedYear, setSelectedYear] = useState(() => availableYears[0]);
  const [periodKind, setPeriodKind] = useState<RecapPeriodKind>('year');
  const [subPeriod, setSubPeriod] = useState(1);
  const [sizeKey, setSizeKey] = useState<ShareSizeKey>('story');
  const [busy, setBusy] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [videoOpen, setVideoOpen] = useState(false);

  const activeYear = availableYears.includes(selectedYear) ? selectedYear : availableYears[0];
  const activeSubPeriod =
    periodKind === 'year' ? 1 : clampSubPeriod(periodKind, subPeriod);
  const availableSubPeriods = useMemo(
    () =>
      periodKind === 'year'
        ? []
        : getAvailableSubPeriods(activities, activeYear, periodKind),
    [activities, activeYear, periodKind],
  );
  const period: RecapPeriod = useMemo(
    () => makeRecapPeriod(periodKind, activeYear, activeSubPeriod),
    [periodKind, activeYear, activeSubPeriod],
  );
  const periodLabel = formatPeriodLabel(period);
  const summary = useMemo(
    () => computeYearSummary(activities, period),
    [activities, period],
  );

  const selectKind = useCallback(
    (kind: RecapPeriodKind) => {
      setPeriodKind(kind);
      if (kind === 'year') return;
      const available = getAvailableSubPeriods(activities, activeYear, kind);
      setSubPeriod(
        available.length > 0
          ? available[available.length - 1]
          : defaultSubPeriod(kind, activeYear),
      );
    },
    [activities, activeYear],
  );

  const selectYear = useCallback(
    (year: number) => {
      setSelectedYear(year);
      if (periodKind === 'year') return;
      const available = getAvailableSubPeriods(activities, year, periodKind);
      setSubPeriod(
        available.length > 0
          ? available[available.length - 1]
          : defaultSubPeriod(periodKind, year),
      );
    },
    [activities, periodKind],
  );

  const hasActivities = summary.totalActivities > 0;
  const bestMonth = summary.records.bestMonth;
  const maxBar = Math.max(...summary.monthlyBars.map((bar) => bar.distanceKm), 1);
  const longest = summary.records.longestActivity;
  const highest = summary.records.highestClimbActivity;

  const handleShare = useCallback(async () => {
    if (busy || !hasActivities) return;
    setBusy('share');
    setError(null);
    try {
      const canvas = renderYearSummaryCard({ summary, size: sizeKey });
      await shareCardImage(
        canvas,
        yearSummaryCardFileName(periodLabel, sizeKey),
        `Rekap ${periodLabel} ALLMOVA`,
      );
      onNotice?.(`Rekap ${periodLabel} siap dibagikan`);
    } catch (cause) {
      console.error(cause);
      setError('Gagal membagikan rekap.');
    } finally {
      setBusy(null);
    }
  }, [busy, hasActivities, onNotice, periodLabel, sizeKey, summary]);

  const handleSave = useCallback(async () => {
    if (busy || !hasActivities) return;
    setBusy('save');
    setError(null);
    try {
      const canvas = renderYearSummaryCard({ summary, size: sizeKey });
      const outcome = await saveCardImage(
        canvas,
        yearSummaryCardFileName(periodLabel, sizeKey),
        `Rekap ${periodLabel} ALLMOVA`,
      );
      const message = SAVE_NOTICES[outcome.location];
      setError(null);
      onNotice?.(message);
    } catch (cause) {
      console.error(cause);
      setError('Gagal menyimpan rekap.');
    } finally {
      setBusy(null);
    }
  }, [busy, hasActivities, onNotice, periodLabel, sizeKey, summary]);

  const handleVideo = useCallback(() => {
    if (!hasActivities) return;
    if (!isPro) {
      onNotice?.('Video Rekap Tahunan khusus Pro.');
      return;
    }
    setVideoOpen(true);
  }, [hasActivities, isPro, onNotice]);

  const content = (
    <div className="fixed inset-0 z-[85] flex flex-col bg-[#0D1112]/97 backdrop-blur">
      <header className="flex shrink-0 items-center justify-between gap-2 px-4 pb-2 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup rekap tahunan"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/15 bg-[#151B1D] text-slate-300 active:scale-95"
          >
            <ArrowLeft size={18} />
          </button>
          <div className="min-w-0">
            <p className="truncate text-[10px] font-bold uppercase tracking-[0.18em] text-[#A3E635]">
              Year in Sport
            </p>
            <p className="truncate text-[11px] text-slate-400">Rekap periode olahraga</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleVideo}
            disabled={!hasActivities}
            aria-label="Buat video rekap tahunan"
            className="flex h-9 items-center gap-1 rounded-full border border-[#A3E635]/45 bg-[#A3E635]/10 px-2.5 text-[11px] font-bold text-[#A3E635] transition active:scale-95 disabled:opacity-40"
          >
            <Clapperboard size={14} />
            <span className="hidden min-[360px]:inline">Video</span>
            {!isPro && (
              <span className="rounded-full border border-[#A3E635]/40 px-1 text-[8px] font-bold leading-3">
                PRO
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleShare()}
            disabled={busy !== null || !hasActivities}
            aria-label="Bagikan kartu rekap tahunan"
            className="flex h-9 items-center gap-1 rounded-full bg-[#A3E635] px-2.5 text-[11px] font-bold text-[#0D1112] shadow-lg shadow-[#A3E635]/20 transition active:scale-95 disabled:opacity-40"
          >
            {busy === 'share' ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Share2 size={14} />
            )}
            <span className="hidden min-[360px]:inline">Bagikan</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto overscroll-contain px-4 pb-[calc(5rem+env(safe-area-inset-bottom))]">
        <div className="mb-2 flex items-center justify-between gap-2">
          {availableYears.length > 1 ? (
            <div className="-mx-1 flex flex-1 gap-1.5 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {availableYears.map((year) => {
                const selected = year === activeYear;
                return (
                  <button
                    key={year}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => selectYear(year)}
                    className={`shrink-0 rounded-full px-3.5 py-1 text-xs font-bold tabular-nums transition active:scale-95 ${
                      selected
                        ? 'bg-[#A3E635] text-[#0D1112]'
                        : 'border border-white/10 bg-[#151B1D]/80 text-slate-300'
                    }`}
                  >
                    {year}
                  </button>
                );
              })}
            </div>
          ) : (
            <span className="shrink-0 rounded-full border border-[#A3E635]/40 bg-[#A3E635]/15 px-2.5 py-1 text-[11px] font-bold tabular-nums text-[#A3E635]">
              {activeYear}
            </span>
          )}
          <span className="shrink-0 text-[9px] uppercase tracking-wide text-slate-500">
            {availableYears.length > 1 ? 'Pilih tahun' : 'Tahun aktif'}
          </span>
        </div>

        <div
          role="group"
          aria-label="Mode periode rekap"
          className="mb-1.5 flex gap-0.5 rounded-full border border-white/10 bg-[#0D1112]/80 p-0.5"
        >
          {RECAP_PERIOD_KINDS.map((kind) => {
            const selected = kind === periodKind;
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={selected}
                onClick={() => selectKind(kind)}
                className={`flex-1 whitespace-nowrap rounded-full px-1.5 py-1 text-[10px] font-bold transition ${
                  selected ? 'bg-[#A3E635] text-[#0D1112]' : 'text-slate-300 active:bg-[#1E2E16]'
                }`}
              >
                {RECAP_PERIOD_KIND_LABELS[kind]}
              </button>
            );
          })}
        </div>

        {periodKind !== 'year' && (
          <div className="mb-2 -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {RECAP_SUB_PERIOD_OPTIONS[periodKind].map((value) => {
              const enabled = availableSubPeriods.includes(value);
              const selected = value === activeSubPeriod;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={selected}
                  disabled={!enabled}
                  onClick={() => setSubPeriod(value)}
                  className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-bold tabular-nums transition active:scale-95 ${
                    selected
                      ? 'bg-[#A3E635] text-[#0D1112]'
                      : enabled
                        ? 'border border-white/10 bg-[#151B1D]/80 text-slate-300'
                        : 'border border-white/5 bg-[#151B1D]/40 text-slate-600 opacity-60'
                  }`}
                >
                  {formatSubPeriodLabel(periodKind, value)}
                </button>
              );
            })}
          </div>
        )}

        <div className="mb-2.5 flex items-center justify-between gap-2 rounded-2xl border border-white/10 bg-[#151B1D]/70 px-2.5 py-1.5">
          <div
            role="group"
            aria-label="Ukuran kartu rekap"
            className="flex shrink-0 gap-0.5 rounded-full border border-white/10 bg-[#0D1112]/80 p-0.5"
          >
            {SIZE_KEYS.map((key) => {
              const selected = key === sizeKey;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSizeKey(key)}
                  className={`whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] font-bold transition ${
                    selected ? 'bg-[#A3E635] text-[#0D1112]' : 'text-slate-300 active:bg-[#1E2E16]'
                  }`}
                >
                  {SHARE_SIZE_LABELS[key]}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={busy !== null || !hasActivities}
            aria-label="Simpan kartu rekap ke galeri"
            className="flex h-8 shrink-0 items-center gap-1 rounded-full border border-white/15 px-2.5 text-[11px] font-semibold text-slate-200 transition active:scale-95 disabled:opacity-40"
          >
            {busy === 'save' ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Download size={13} />
            )}
            Simpan
          </button>
        </div>

        {error && (
          <p className="mb-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-center text-[10px] text-rose-300">
            {error}
          </p>
        )}

        <section className="rounded-3xl border border-[#A3E635]/25 bg-gradient-to-br from-[#151B1D] via-[#151B1D] to-[#1E2E16]/45 p-4 shadow-xl">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-[#A3E635]">
              Rekap {periodLabel}
            </p>
            <AllmovaLogo variant="compact" className="h-4 w-auto shrink-0 opacity-70" />
          </div>
          <div className="mt-2 flex items-end justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wide text-slate-400">Total Jarak</p>
              <p className="flex items-baseline gap-1 text-4xl font-black leading-none tabular-nums text-white">
                {formatYearDistanceKm(summary.totalDistanceKm)}
                <span className="text-base font-bold text-[#A3E635]">KM</span>
              </p>
            </div>
            <span className="shrink-0 rounded-full border border-[#A3E635]/40 bg-[#A3E635]/15 px-2.5 py-1 text-[10px] font-bold text-[#A3E635]">
              {summary.totalActivities} aktivitas
            </span>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-1.5">
            <HeroStat
              icon={<Mountain size={13} />}
              label="Total Elevasi"
              value={`${formatYearElevationM(summary.totalElevationGainM)} m`}
            />
            <HeroStat
              icon={<Clock size={13} />}
              label="Total Waktu"
              value={formatYearDuration(summary.totalMovingTimeSec)}
            />
            <HeroStat
              icon={<TrendingUp size={13} />}
              label="Total Aktivitas"
              value={String(summary.totalActivities)}
            />
            <HeroStat
              icon={<CalendarDays size={13} />}
              label="Hari Aktif"
              value={String(summary.activeDays)}
            />
          </div>
        </section>

        {!hasActivities ? (
          <div className="mt-2.5 flex flex-col items-center gap-1.5 rounded-2xl border border-white/10 bg-[#151B1D]/70 py-10 text-center">
            <Mountain size={28} className="text-slate-600" />
            <p className="text-sm font-medium text-slate-300">Belum ada aktivitas di {periodLabel}</p>
            <p className="max-w-[16rem] text-xs text-slate-500">
              Rekam aktivitas di tab Record, lalu buka kembali rekap ini.
            </p>
          </div>
        ) : (
          <>
            {summary.monthlyBars.length > 1 && (
            <section className="mt-2.5 rounded-2xl border border-white/10 bg-[#151B1D]/80 p-3 shadow-lg">
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-slate-200">Jarak per Bulan</p>
                {bestMonth && (
                  <span className="text-[10px] font-semibold text-[#A3E635]">
                    Terbaik: {bestMonth.label}
                  </span>
                )}
              </div>
              <div className="flex h-28 items-end gap-1">
                {summary.monthlyBars.map((bar) => {
                  const isBest = bestMonth?.monthIndex === bar.monthIndex;
                  const height = bar.distanceKm > 0 ? Math.max(4, (bar.distanceKm / maxBar) * 100) : 2;
                  return (
                    <div
                      key={bar.monthIndex}
                      className="flex h-full flex-1 flex-col justify-end"
                      title={`${bar.label}: ${formatYearDistanceKm(bar.distanceKm)} km`}
                    >
                      <div
                        className={`w-full rounded-t-[3px] ${
                          isBest ? 'bg-[#A3E635]' : 'bg-[#A3E635]/25'
                        }`}
                        style={{ height: `${height}%` }}
                      />
                    </div>
                  );
                })}
              </div>
              <div className="mt-1 flex gap-1">
                {summary.monthlyBars.map((bar) => (
                  <span
                    key={`${bar.label}-label`}
                    className={`flex-1 text-center text-[7px] font-semibold ${
                      bestMonth?.monthIndex === bar.monthIndex
                        ? 'text-[#A3E635]'
                        : 'text-slate-500'
                    }`}
                  >
                    {bar.label}
                  </span>
                ))}
              </div>
            </section>
            )}

            <section className="mt-2.5 rounded-2xl border border-white/10 bg-[#151B1D]/80 p-3 shadow-lg">
              <p className="mb-2 text-xs font-semibold text-slate-200">Breakdown Olahraga</p>
              <div className="flex flex-col gap-2.5">
                {summary.sportBreakdown.map((item) => {
                  const meta = yearSportMeta(item.sport);
                  const isTop = summary.topSport?.sport === item.sport;
                  return (
                    <div key={item.sport}>
                      <div className="mb-1 flex items-center justify-between gap-2 text-[10px]">
                        <span className="flex items-center gap-1.5 font-semibold text-slate-200">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: meta.color }}
                          />
                          {meta.label}
                          {isTop && (
                            <span className="rounded-full border border-[#A3E635]/40 bg-[#A3E635]/15 px-1 py-0.5 text-[8px] font-bold text-[#A3E635]">
                              TERATAS
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 tabular-nums text-slate-400">
                          {item.percent}% • {formatYearDistanceKm(item.distanceKm)} km
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.max(2, Math.min(100, item.percent))}%`,
                            backgroundColor: meta.color,
                          }}
                        />
                      </div>
                      <p className="mt-0.5 text-[9px] text-slate-500">
                        {item.activitiesCount} sesi • {formatYearElevationM(item.elevationGainM)} m
                        elevasi
                      </p>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="mt-2.5 rounded-2xl border border-white/10 bg-[#151B1D]/80 p-3 shadow-lg">
              <p className="mb-2 text-xs font-semibold text-slate-200">Sorotan {periodLabel}</p>
              <div className="flex flex-col gap-2">
                <RecordRow
                  icon={<Trophy size={15} />}
                  label="Aktivitas Terjauh"
                  title={longest?.title ?? '—'}
                  value={longest ? `${formatYearDistanceKm(longest.distanceKm)} km` : '—'}
                  subtitle={longest ? formatYearHighlightDate(longest.dateIso) : undefined}
                />
                <RecordRow
                  icon={<Mountain size={15} />}
                  label="Tanjakan Tertinggi"
                  title={highest?.title ?? '—'}
                  value={highest ? `${formatYearElevationM(highest.elevationGainM)} m` : '—'}
                  subtitle={highest ? formatYearHighlightDate(highest.dateIso) : undefined}
                />
                <RecordRow
                  icon={<Flame size={15} />}
                  label="Streak Terpanjang"
                  title={`${summary.longestStreakDays} hari beruntun`}
                  value={`${summary.activeDays} hari aktif`}
                />
              </div>
            </section>
          </>
        )}
      </div>

      {videoOpen && (
        <YearInSportVideoSheet
          activities={activities}
          initialPeriod={period}
          key={recapPeriodKey(period)}
          onClose={() => setVideoOpen(false)}
          onNotice={onNotice}
        />
      )}
    </div>
  );

  return createPortal(content, document.body);
}

function HeroStat({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-xl bg-[#1E2E16]/50 px-2.5 py-2">
      <p className="flex items-center gap-1 text-[9px] uppercase tracking-wide text-slate-400">
        <span className="text-[#A3E635]">{icon}</span>
        {label}
      </p>
      <p className="mt-0.5 text-sm font-bold tabular-nums text-slate-100">{value}</p>
    </div>
  );
}

function RecordRow({
  icon,
  label,
  title,
  value,
  subtitle,
}: {
  icon: React.ReactNode;
  label: string;
  title: string;
  value: string;
  subtitle?: string;
}) {
  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-[#1E2E16]/40 px-2.5 py-2">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#A3E635]/15 text-[#A3E635]">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[9px] uppercase tracking-wide text-slate-500">{label}</p>
        <p className="truncate text-xs font-semibold text-slate-100">{title}</p>
        {subtitle && <p className="text-[9px] text-slate-500">{subtitle}</p>}
      </div>
      <span className="shrink-0 text-right text-xs font-bold tabular-nums text-[#A3E635]">
        {value}
      </span>
    </div>
  );
}
