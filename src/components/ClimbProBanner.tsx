'use client';

import { Mountain } from 'lucide-react';
import {
  climbGradeColor,
  formatClimbAvgGrade,
  formatClimbLength,
  formatClimbRemainingDistance,
  type LiveClimbState,
} from '@/lib/climbDetection';

const SURFACE = 'rgba(13,17,18,0.94)';

/**
 * ClimbPro live banner. Renders nothing at `status: 'none'` (flat road, or the
 * climb is behind the rider) so it disappears by itself on the descent.
 */
export default function ClimbProBanner({ state }: { state: LiveClimbState }) {
  if (state.status === 'none') return null;

  const { climb } = state;
  const accent = climb.color;

  if (state.status === 'upcoming') {
    return (
      <div
        className="pointer-events-none mx-auto flex w-full max-w-md items-center gap-2 rounded-2xl border px-3 py-2 shadow-2xl backdrop-blur"
        style={{ borderColor: `${accent}66`, backgroundColor: SURFACE }}
        role="status"
        aria-live="polite"
      >
        <Mountain size={16} className="shrink-0" style={{ color: accent }} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[11px] font-bold text-white">
            Tanjakan {climb.category} dalam {formatClimbRemainingDistance(state.distanceToStartM)}
          </p>
          <p className="text-[10px] font-medium text-zinc-300">
            {formatClimbLength(climb)} @ {formatClimbAvgGrade(climb)}
          </p>
        </div>
        <span
          className="shrink-0 rounded-md border px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wide"
          style={{ borderColor: `${accent}80`, backgroundColor: `${accent}1F`, color: accent }}
        >
          {climb.category}
        </span>
      </div>
    );
  }

  const percent = Math.round(Math.min(Math.max(state.progressRatio, 0), 1) * 100);
  const barColor = climbGradeColor(climb.avgGradePercent);

  return (
    <div
      className="pointer-events-none mx-auto w-full max-w-md rounded-2xl border px-3 py-2 shadow-2xl backdrop-blur"
      style={{ borderColor: `${accent}80`, backgroundColor: SURFACE }}
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center gap-2">
        <Mountain size={14} className="shrink-0" style={{ color: accent }} />
        <span className="truncate text-[11px] font-bold text-white">ClimbPro • {climb.category}</span>
        <span
          className="ml-auto shrink-0 text-[10px] font-bold tabular-nums"
          style={{ color: barColor }}
        >
          {percent}%
        </span>
      </div>

      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/15">
        <span
          className="block h-full rounded-full transition-[width] duration-300"
          style={{ width: `${percent}%`, backgroundColor: barColor }}
        />
      </div>

      <div className="mt-1.5 grid grid-cols-3 gap-1">
        <LiveMetric label="Sisa Jarak" value={formatClimbRemainingDistance(state.remainingDistanceM)} />
        <LiveMetric label="Sisa Elevasi" value={`+${Math.round(Math.max(0, state.remainingElevationM))} m`} />
        <LiveMetric
          label="Gradien Rata-rata"
          value={formatClimbAvgGrade(climb)}
          accent={barColor}
        />
      </div>
    </div>
  );
}

function LiveMetric({ label, value, accent }: { label: string; value: string; accent?: string }) {
  return (
    <div className="flex flex-col items-center">
      <span className="text-[8px] font-semibold uppercase tracking-wide text-zinc-400">{label}</span>
      <span
        className="text-[11px] font-bold tabular-nums text-white"
        style={accent ? { color: accent } : undefined}
      >
        {value}
      </span>
    </div>
  );
}
