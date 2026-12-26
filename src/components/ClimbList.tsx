'use client';

import { Mountain } from 'lucide-react';
import {
  climbGradeColor,
  formatClimbGain,
  formatClimbGradient,
  formatClimbKmRange,
  formatClimbLength,
  type ClimbSegment,
} from '@/lib/climbDetection';

type Props = {
  climbs: ClimbSegment[];
  /** Render the "Daftar Tanjakan" heading + counter. */
  showHeading?: boolean;
  /** Shown instead of the list when the route has no significant climb. */
  emptyNote?: string | null;
};

/**
 * "Daftar Tanjakan" for a planned route (Info Medan) and a finished activity.
 */
export default function ClimbList({ climbs, showHeading = true, emptyNote = null }: Props) {
  if (climbs.length === 0) {
    if (!emptyNote) return null;
    return (
      <p className="rounded-xl bg-[#1E2E16]/60 px-3 py-2 text-[11px] text-slate-400">{emptyNote}</p>
    );
  }

  return (
    <section aria-label="Daftar Tanjakan">
      {showHeading && (
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
            <Mountain size={12} className="text-[#A3E635]" />
            Daftar Tanjakan
          </h3>
          <span className="shrink-0 rounded-full border border-[#A3E635]/40 bg-[#A3E635]/10 px-2 py-0.5 text-[9px] font-bold text-[#A3E635]">
            {climbs.length} Tanjakan Terdeteksi
          </span>
        </div>
      )}

      <ul className="space-y-1.5">
        {climbs.map((climb) => (
          <ClimbRow key={climb.id} climb={climb} />
        ))}
      </ul>
    </section>
  );
}

function ClimbRow({ climb }: { climb: ClimbSegment }) {
  const gradeColor = climbGradeColor(climb.avgGradePercent);

  return (
    <li className="rounded-xl border border-white/10 bg-[#1E2E16]/70 px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span
          className="shrink-0 rounded-md border px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wide"
          style={{
            borderColor: `${climb.color}80`,
            backgroundColor: `${climb.color}1F`,
            color: climb.color,
          }}
        >
          {climb.category}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-slate-200">
          {formatClimbKmRange(climb)}
        </span>
        <span className="shrink-0 text-[10px] font-medium tabular-nums text-slate-300">
          {formatClimbLength(climb)}
        </span>
      </div>

      <div className="mt-1 flex items-center gap-2 text-[10px] tabular-nums">
        <span className="font-semibold text-emerald-300">{formatClimbGain(climb)}</span>
        <span className="flex items-center gap-1 font-semibold" style={{ color: gradeColor }}>
          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: gradeColor }} />
          {formatClimbGradient(climb)}
        </span>
      </div>
    </li>
  );
}
