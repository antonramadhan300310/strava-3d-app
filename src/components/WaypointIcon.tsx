'use client';

import { waypointCategoryMeta, type HikeWaypointCategory } from '@/lib/hikeWaypoints';

/**
 * Category glyph shared by the chips, the list rows, the flyover overlay and
 * the map pin. The paths come from `hikeWaypoints.ts`, so a new category only
 * has to be described once.
 */
export default function WaypointIcon({
  category,
  size = 16,
  strokeWidth = 2,
  className,
}: {
  category: HikeWaypointCategory;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const meta = waypointCategoryMeta(category);
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      dangerouslySetInnerHTML={{ __html: meta.iconSvg }}
    />
  );
}
