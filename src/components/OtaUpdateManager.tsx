'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Download, Info, Loader2, RefreshCw, X } from 'lucide-react';
import {
  applyOtaBundle,
  checkOtaUpdate,
  clearPendingOtaBundle,
  currentBundleVersion,
  isNativeApp,
  notifyAppReady,
  pendingOtaBundle,
  type OtaBundle,
  type OtaRelease,
} from '@/lib/otaUpdater';
import { openExternalUrl } from '@/lib/nativeTrackingService';
import { onOtaCheck } from '@/lib/appEvents';

/**
 * Runs the silent OTA check once per launch: a mandatory native update gate
 * first, then a live bundle download. A bundle downloaded on an earlier launch
 * is applied here, before the user starts recording anything.
 */
export default function OtaUpdateManager() {
  const [requiredRelease, setRequiredRelease] = useState<OtaRelease | null>(null);
  const [readyBundle, setReadyBundle] = useState<OtaBundle | null>(null);
  const [applying, setApplying] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [failureDismissed, setFailureDismissed] = useState(false);
  const [manualStage, setManualStage] = useState<'checking' | 'downloading' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!isNativeApp()) return;
    let cancelled = false;

    void (async () => {
      // Idempotent safety net: AppShell already signalled readiness at module
      // load, this only matters if that call raced the native bridge.
      await notifyAppReady();

      const pending = pendingOtaBundle();
      const running = await currentBundleVersion();
      if (cancelled) return;

      if (pending && pending.version === running) {
        // The update already booted; nothing left to apply.
        clearPendingOtaBundle();
      } else if (pending) {
        const applied = await applyOtaBundle(pending);
        if (cancelled) return;
        if (!applied.ok) {
          // A stale bundle (deleted by a capgo rollback) must not block the check.
          clearPendingOtaBundle();
        } else {
          return;
        }
      }

      const outcome = await checkOtaUpdate();
      if (cancelled) return;

      if (outcome.status === 'native-required') {
        setRequiredRelease(outcome.release);
      } else if (outcome.status === 'ready') {
        setReadyBundle(outcome.bundle);
      } else if (outcome.status === 'error') {
        // A silent failure is undebuggable on a device with no adb attached.
        const detail = `${outcome.reason}${outcome.detail ? ` · ${outcome.detail}` : ''}`;
        console.warn('[OTA] pemeriksaan pembaruan gagal', detail);
        setFailure(detail);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const reload = useCallback(async () => {
    if (!readyBundle) return;
    setApplying(true);
    const applied = await applyOtaBundle(readyBundle);
    if (!applied.ok) setApplying(false);
  }, [readyBundle]);

  /**
   * Manual pass triggered by an `ota` announcement CTA. The result reuses the
   * launch banners, so the user sees the same "Muat Ulang" / failure UI.
   */
  const runManualCheck = useCallback(async () => {
    setNotice(null);
    setFailure(null);
    setFailureDismissed(false);
    setBannerDismissed(false);
    setManualStage('checking');

    try {
      const outcome = await checkOtaUpdate({ onStage: (stage) => setManualStage(stage) });

      if (outcome.status === 'not-native') {
        setNotice('Pembaruan OTA hanya tersedia di aplikasi Android ALLMOVA.');
      } else if (outcome.status === 'native-required') {
        setRequiredRelease(outcome.release);
      } else if (outcome.status === 'ready') {
        setReadyBundle(outcome.bundle);
      } else if (outcome.status === 'up-to-date') {
        setNotice(`Sudah versi terbaru (v${outcome.version}).`);
      } else if (outcome.status === 'error') {
        const detail = `${outcome.reason}${outcome.detail ? ` · ${outcome.detail}` : ''}`;
        console.warn('[OTA] pemeriksaan pembaruan gagal', detail);
        setFailure(detail);
      }
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : 'tanpa keterangan');
    } finally {
      setManualStage(null);
    }
  }, []);

  useEffect(() => onOtaCheck(() => void runManualCheck()), [runManualCheck]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return (
    <>
      {manualStage && (
        <div className="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[90] flex justify-center">
          <div className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-xl border border-[#B9F51E]/30 bg-[#151B1D]/95 px-3 py-2 shadow-xl backdrop-blur">
            <Loader2 size={14} className="shrink-0 animate-spin text-[#B9F51E]" />
            <p className="flex-1 text-[11px] font-medium text-slate-100">
              {manualStage === 'downloading' ? 'Mengunduh pembaruan…' : 'Memeriksa pembaruan…'}
            </p>
          </div>
        </div>
      )}

      {notice && !manualStage && (
        <div className="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[90] flex justify-center">
          <div className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-xl border border-[#B9F51E]/30 bg-[#151B1D]/95 px-3 py-2 shadow-xl backdrop-blur">
            <Info size={14} className="shrink-0 text-[#B9F51E]" />
            <p className="flex-1 text-[11px] font-medium text-slate-100">{notice}</p>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Tutup pemberitahuan pembaruan"
              className="rounded-full p-1 text-slate-400 active:bg-white/10"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {readyBundle && !bannerDismissed && (
        <div className="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[90] flex justify-center">
          <div className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-xl border border-[#B9F51E]/30 bg-[#151B1D]/95 px-3 py-2 shadow-xl backdrop-blur">
            <RefreshCw size={14} className="shrink-0 text-[#B9F51E]" />
            <p className="flex-1 text-[11px] font-medium text-slate-100">
              Pembaruan ALLMOVA siap diterapkan
            </p>
            <button
              type="button"
              onClick={() => void reload()}
              disabled={applying}
              className="rounded-lg bg-[#B9F51E] px-2.5 py-1 text-[11px] font-bold text-[#0D1112] transition active:scale-95 disabled:opacity-60"
            >
              {applying ? 'Memuat…' : 'Muat Ulang'}
            </button>
            <button
              type="button"
              onClick={() => setBannerDismissed(true)}
              aria-label="Tutup pemberitahuan pembaruan"
              className="rounded-full p-1 text-slate-400 active:bg-white/10"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {failure && !failureDismissed && (
        <div className="pointer-events-none fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.75rem)] z-[90] flex justify-center">
          <div className="pointer-events-auto flex w-full max-w-md items-start gap-2 rounded-xl border border-red-500/40 bg-[#2A1416]/95 px-3 py-2 shadow-xl backdrop-blur">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-red-400" />
            <div className="flex-1">
              <p className="text-[11px] font-semibold text-red-200">Pembaruan OTA gagal</p>
              <p className="mt-0.5 break-words font-mono text-[10px] leading-relaxed text-red-200/80">
                {failure}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setFailureDismissed(true)}
              aria-label="Tutup detail kegagalan pembaruan"
              className="rounded-full p-1 text-red-300/80 active:bg-white/10"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {requiredRelease && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#0D1112]/85 px-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl border border-[#B9F51E]/25 bg-[#151B1D] p-5 shadow-2xl">
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#B9F51E]">
              ALLMOVA
            </p>
            <h2 className="mb-2 text-lg font-bold text-slate-100">Pembaruan Sistem ALLMOVA</h2>
            <p className="mb-4 text-xs leading-relaxed text-slate-400">
              Versi aplikasi di perangkat ini sudah tidak didukung. Unduh versi baru untuk
              melanjutkan perekaman dan sinkronisasi aktivitas.
            </p>

            {requiredRelease.releaseNotes && (
              <p className="mb-4 rounded-xl bg-[#1E2E16]/70 px-3 py-2 text-[11px] leading-relaxed text-slate-300">
                {requiredRelease.releaseNotes}
              </p>
            )}

            <button
              type="button"
              onClick={() => void openExternalUrl(requiredRelease.apkUrl)}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#B9F51E] py-3 text-sm font-bold text-[#0D1112] transition active:scale-[0.98] hover:bg-[#A5E012]"
            >
              <Download size={16} />
              Unduh Versi Baru
            </button>
            <p className="mt-3 text-center text-[10px] text-slate-500">
              Diperlukan versi native {requiredRelease.minNativeVersion} atau lebih baru.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
