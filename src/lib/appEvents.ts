/**
 * Cross-screen intents for the notification bell. The bell is rendered inside
 * `MapView` and the Activities header, while the tab state lives in `AppShell`
 * and the OTA flow in `OtaUpdateManager`, so a window event keeps the two
 * decoupled instead of threading callbacks through every screen.
 */

export type AppTab = 'routes' | 'record' | 'activities';

export const OTA_CHECK_EVENT = 'allmova:ota-check';
export const NAVIGATE_TAB_EVENT = 'allmova:navigate-tab';

const TABS: AppTab[] = ['routes', 'record', 'activities'];

export function requestOtaCheck(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(OTA_CHECK_EVENT));
}

export function requestTabNavigation(tab: AppTab): void {
  if (typeof window === 'undefined' || !TABS.includes(tab)) return;
  window.dispatchEvent(new CustomEvent(NAVIGATE_TAB_EVENT, { detail: { tab } }));
}

export function onOtaCheck(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = () => handler();
  window.addEventListener(OTA_CHECK_EVENT, listener);
  return () => window.removeEventListener(OTA_CHECK_EVENT, listener);
}

export function onNavigateTab(handler: (tab: AppTab) => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const listener = (event: Event) => {
    const tab = (event as CustomEvent<{ tab?: unknown }>).detail?.tab;
    if (typeof tab === 'string' && (TABS as string[]).includes(tab)) handler(tab as AppTab);
  };
  window.addEventListener(NAVIGATE_TAB_EVENT, listener);
  return () => window.removeEventListener(NAVIGATE_TAB_EVENT, listener);
}
