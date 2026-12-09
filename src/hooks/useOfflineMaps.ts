'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  downloadOfflineRegion,
  OfflineMapError,
  type OfflineDownloadRequest,
} from '@/lib/offlineMaps';
import {
  getOfflineStorageUsage,
  loadOfflineRegions,
  removeOfflineRegion,
} from '@/lib/offlineMapStorage';
import type {
  OfflineDownloadProgress,
  OfflineRegion,
  OfflineStorageUsage,
} from '@/lib/offlineMapTypes';

const PROGRESS_THROTTLE_MS = 150;

export type OfflineMapsState = {
  regions: OfflineRegion[];
  usage: OfflineStorageUsage;
  loading: boolean;
  downloading: boolean;
  progress: OfflineDownloadProgress | null;
  error: string | null;
  refresh: () => Promise<void>;
  download: (request: OfflineDownloadRequest) => Promise<OfflineRegion | null>;
  remove: (regionId: string) => Promise<void>;
  cancel: () => void;
  clearError: () => void;
};

const EMPTY_USAGE: OfflineStorageUsage = { bytes: 0, regionCount: 0, native: false };

export function useOfflineMaps(active = true): OfflineMapsState {
  const [regions, setRegions] = useState<OfflineRegion[]>([]);
  const [usage, setUsage] = useState<OfflineStorageUsage>(EMPTY_USAGE);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState<OfflineDownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const lastEmitRef = useRef(0);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [nextRegions, nextUsage] = await Promise.all([
        loadOfflineRegions(true),
        getOfflineStorageUsage(),
      ]);
      setRegions(nextRegions);
      setUsage(nextUsage);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
  }, [active, refresh]);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
    },
    [],
  );

  const download = useCallback(
    async (request: OfflineDownloadRequest): Promise<OfflineRegion | null> => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      lastEmitRef.current = 0;
      setDownloading(true);
      setError(null);
      setProgress({ downloaded: 0, total: 0, failed: 0, percent: 0, bytes: 0, phase: 'tiles' });

      try {
        const region = await downloadOfflineRegion({
          ...request,
          signal: controller.signal,
          onProgress: (next) => {
            const now = Date.now();
            if (next.percent < 100 && now - lastEmitRef.current < PROGRESS_THROTTLE_MS) return;
            lastEmitRef.current = now;
            setProgress(next);
          },
        });
        setProgress((current) =>
          current
            ? { ...current, downloaded: current.total, percent: 100 }
            : { downloaded: 1, total: 1, failed: 0, percent: 100, bytes: region.bytes, phase: 'assets' },
        );
        await refresh();
        return region;
      } catch (cause) {
        if (controller.signal.aborted) {
          setError(null);
        } else {
          setError(
            cause instanceof OfflineMapError
              ? cause.message
              : 'Unduhan gagal. Periksa koneksi lalu coba lagi.',
          );
        }
        return null;
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        setDownloading(false);
      }
    },
    [refresh],
  );

  const remove = useCallback(
    async (regionId: string) => {
      setError(null);
      try {
        await removeOfflineRegion(regionId);
        await refresh();
      } catch {
        setError('Area offline gagal dihapus.');
      }
    },
    [refresh],
  );

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    regions,
    usage,
    loading,
    downloading,
    progress,
    error,
    refresh,
    download,
    remove,
    cancel,
    clearError,
  };
}
