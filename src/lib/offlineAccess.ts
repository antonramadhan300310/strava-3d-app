import type { PlanStatus } from './planState';

export type OfflineMapPlan = Pick<PlanStatus, 'tier' | 'isPro' | 'isTrial'>;

export const OFFLINE_MAP_PRO_REASON =
  'Peta Offline khusus Pro. Unduh area atau koridor rute agar peta tetap jalan tanpa sinyal.';

export const OFFLINE_MAP_BADGE = 'PRO';

/**
 * Offline Maps is a Pro feature. A PRO Trial is a Pro plan (`isPro === true`),
 * so it is allowed for the whole trial window; a FREE account is locked.
 */
export function canUseOfflineMaps(
  plan: Pick<OfflineMapPlan, 'isPro'> | null | undefined,
): boolean {
  return plan?.isPro === true;
}

/** `null` when allowed, otherwise the sentence the paywall sheet should show. */
export function offlineMapGateReason(
  plan: Pick<OfflineMapPlan, 'isPro'> | null | undefined,
): string | null {
  return canUseOfflineMaps(plan) ? null : OFFLINE_MAP_PRO_REASON;
}

/** Short label for the entry-point chip: PRO for free users, nothing for Pro. */
export function offlineMapBadge(
  plan: Pick<OfflineMapPlan, 'isPro'> | null | undefined,
): string | null {
  return canUseOfflineMaps(plan) ? null : OFFLINE_MAP_BADGE;
}
