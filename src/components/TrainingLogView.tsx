'use client';

import { useMemo, useState } from 'react';
import { ChevronRight, Sparkles } from 'lucide-react';
import type { ActivityRecord } from '@/lib/activity';
import { formatDuration } from '@/lib/metrics';
import {
  computeWeeklyComparison,
  computeWeeklyStreak,
  formatGoalValue,
  type PersonalGoal,
} from '@/lib/trainingLog';
import {
  computeYearSummary,
  formatYearDistanceKm,
  formatYearElevationM,
  getAvailableActivityYears,
} from '@/lib/yearSummary';
import WeeklyBarChart from './WeeklyBarChart';
import BubbleCalendar from './BubbleCalendar';
import YearInSportSheet from './YearInSportSheet';

type Props = {
  activities: ActivityRecord[];
  goals: PersonalGoal[];
  onOpen: (activity: ActivityRecord) => void;
  onNotice?: (message: string) => void;
};

/** Training Log tab: yearly recap, streak, 12-week bars and the monthly calendar. */
export default function TrainingLogView({ activities, goals, onOpen, onNotice }: Props) {
  const [yearSheetOpen, setYearSheetOpen] = useState(false);
  const streak = useMemo(() => computeWeeklyStreak(activities), [activities]);
  const currentWeek = useMemo(
    () => computeWeeklyComparison(activities, 'all')[11],
    [activities],
  );
  const yearPreview = useMemo(() => {
    const years = getAvailableActivityYears(activities);
    if (years.length === 0) return null;
    return { year: years[0], summary: computeYearSummary(activities, years[0]) };
  }, [activities]);

  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        onClick={() => setYearSheetOpen(true)}
        className="overflow-hidden rounded-2xl border border-[#A3E635]/30 bg-gradient-to-br from-[#151B1D] via-[#151B1D] to-[#1E2E16]/60 p-3 text-left shadow-xl transition active:scale-[0.99]"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#A3E635]/20 text-[#A3E635]">
              <Sparkles size={18} />
            </span>
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-100">
                Rekap Tahunan
                <span className="rounded-full border border-[#A3E635]/40 bg-[#A3E635] px-1.5 py-0.5 text-[9px] font-bold text-[#0D1112]">
                  👑 PRO
                </span>
              </p>
              <p className="text-[11px] text-slate-400">
                Year in Sport{yearPreview ? ` ${yearPreview.year}` : ''} • kartu bagikan
              </p>
            </div>
          </div>
          <ChevronRight size={18} className="shrink-0 text-slate-500" />
        </div>

        {yearPreview && yearPreview.summary.totalActivities > 0 && (
          <div className="mt-2.5 grid grid-cols-3 gap-1.5">
            <RecapStat
              label="Jarak"
              value={`${formatYearDistanceKm(yearPreview.summary.totalDistanceKm)} km`}
            />
            <RecapStat
              label="Elevasi (D+)"
              value={`${formatYearElevationM(yearPreview.summary.totalElevationGainM)} m`}
            />
            <RecapStat label="Hari Aktif" value={String(yearPreview.summary.activeDays)} />
          </div>
        )}
      </button>
      <section className="rounded-2xl border border-[#B9F51E]/25 bg-gradient-to-br from-[#151B1D] via-[#151B1D] to-[#1E2E16]/40 p-3 shadow-xl">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1 rounded-full border border-[#B9F51E]/40 bg-[#B9F51E]/15 px-2.5 py-1 text-[11px] font-bold text-[#B9F51E]">
            🔥 {streak} Minggu Beruntun
          </span>
          <span className="shrink-0 text-[9px] uppercase tracking-wide text-slate-400">
            Minggu ini
          </span>
        </div>

        <div className="mt-2 grid grid-cols-3 gap-1.5">
          <RecapStat label="Jarak" value={formatGoalValue(currentWeek.distanceKm, 'distance_km')} />
          <RecapStat label="Durasi" value={formatDuration(currentWeek.durationSeconds)} />
          <RecapStat label="Elevasi (D+)" value={`${currentWeek.elevationGain} m`} />
        </div>

        {streak === 0 && (
          <p className="mt-1.5 text-[10px] text-slate-500">
            Rekam aktivitas minggu ini untuk memulai streak baru.
          </p>
        )}
      </section>

      <WeeklyBarChart activities={activities} goals={goals} />
      <BubbleCalendar activities={activities} onOpen={onOpen} />

      {yearSheetOpen && (
        <YearInSportSheet
          activities={activities}
          onClose={() => setYearSheetOpen(false)}
          onNotice={onNotice}
        />
      )}
    </div>
  );
}

function RecapStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-[#1E2E16]/60 px-1 py-1.5 text-center">
      <p className="text-[9px] uppercase tracking-wide text-slate-400">{label}</p>
      <p className="text-[11px] font-bold tabular-nums text-slate-100">{value}</p>
    </div>
  );
}
