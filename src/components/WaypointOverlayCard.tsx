'use client';

import {
  formatWaypointElapsed,
  formatWaypointElevation,
  waypointCategoryMeta,
  type HikeWaypoint,
  type WaypointOverlayFrame,
} from '@/lib/hikeWaypoints';
import WaypointIcon from '@/components/WaypointIcon';

/**
 * Highlight card the 3D flyover shows for ~2.8 s after the camera crosses a
 * waypoint. The frame (opacity + drift) comes from `waypointOverlayFrame`, so
 * the live overlay and any future canvas export animate identically.
 */
export default function WaypointOverlayCard({
  waypoint,
  frame,
}: {
  waypoint: HikeWaypoint;
  frame: WaypointOverlayFrame;
}) {
  const meta = waypointCategoryMeta(waypoint.category);
  const elevation = formatWaypointElevation(waypoint.elevation);
  const metaLine = [elevation, `Tempuh ${formatWaypointElapsed(waypoint.elapsedSeconds)}`]
    .filter((value): value is string => Boolean(value))
    .join(' • ');

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none w-full max-w-sm"
      style={{
        opacity: frame.opacity,
        transform: `translateY(${-frame.offsetY}px)`,
      }}
    >
      <div
        className="flex items-center gap-2.5 rounded-2xl border px-3 py-2 shadow-2xl backdrop-blur"
        style={{
          borderColor: `${meta.accent}66`,
          backgroundColor: 'rgba(12,14,18,0.92)',
        }}
      >
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
          style={{ backgroundColor: `${meta.accent}22`, color: meta.accent }}
        >
          <WaypointIcon category={waypoint.category} size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <p
            className="text-[9px] font-bold uppercase tracking-[0.14em]"
            style={{ color: meta.accent }}
          >
            {meta.label}
          </p>
          <p className="truncate text-sm font-bold leading-tight text-white">{waypoint.name}</p>
          <p className="truncate text-[10px] font-medium tabular-nums text-slate-300">
            {metaLine}
          </p>
        </div>
      </div>
    </div>
  );
}
