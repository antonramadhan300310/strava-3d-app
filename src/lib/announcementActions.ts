import { isSafeAnnouncementUrl } from './announcements';

/**
 * Opens an announcement CTA. Native builds need a Custom Tab: a plain
 * `window.open` inside the WebView would leave the user with no way back.
 */
export async function openAnnouncementUrl(url: string): Promise<void> {
  if (!isSafeAnnouncementUrl(url)) return;
  const target = url.trim();

  try {
    const { Capacitor } = await import('@capacitor/core');
    if (Capacitor.isNativePlatform()) {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url: target });
      return;
    }
  } catch {
    // Fall through to the web behaviour below.
  }

  if (typeof window !== 'undefined') {
    window.open(target, '_blank', 'noopener,noreferrer');
  }
}
