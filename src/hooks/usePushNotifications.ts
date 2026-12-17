'use client';

import { useEffect } from 'react';
import { startPushNotifications } from '@/lib/pushNotifications';

/**
 * Registers the device for FCM once an account is available. The token is
 * stored server-side and removed again by `AuthContext.signOut()`.
 */
export function usePushNotifications(
  userId: string | null,
  onAnnouncementPush?: () => void,
): void {
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let stop: (() => void) | null = null;

    void startPushNotifications({ userId, onAnnouncementPush })
      .then((unsubscribe) => {
        if (cancelled) unsubscribe();
        else stop = unsubscribe;
      })
      .catch((error) => {
        // Notification setup must never take the app down.
        console.warn('[push] inisialisasi notifikasi gagal', error);
      });

    return () => {
      cancelled = true;
      stop?.();
    };
  }, [userId, onAnnouncementPush]);
}
