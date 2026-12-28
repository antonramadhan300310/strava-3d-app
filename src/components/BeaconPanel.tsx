'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Link2, Loader2, MessageCircle, Radio, Square, X } from 'lucide-react';
import {
  activityLabelForBeacon,
  buildBeaconWhatsAppUrl,
  formatBeaconShareMessage,
} from '@/lib/beaconService';
import { useAuth } from '@/context/AuthContext';
import type { BeaconState } from '@/hooks/useBeacon';
import type { ActivityType } from '@/lib/valhalla';

async function openExternal(url: string): Promise<void> {
  if (typeof window === 'undefined') return;
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (Capacitor.isNativePlatform()) {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
      return;
    }
  } catch {
    // Fall through to the web behaviour.
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    return copied;
  } catch {
    return false;
  }
}

function relativeSeconds(now: number, then: number | null): string {
  if (!then) return 'menunggu sinyal';
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 10) return 'baru saja';
  if (seconds < 60) return `${seconds} dtk lalu`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} mnt lalu`;
}

export default function BeaconPanel({
  beacon,
  activityType,
}: {
  beacon: BeaconState;
  activityType: ActivityType;
}) {
  const { profile } = useAuth();
  const displayName = profile?.displayName ?? null;
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [now, setNow] = useState(() => Date.now());
  const [confirmStop, setConfirmStop] = useState(false);

  const active = beacon.isActive;

  // Only the label ticks; the position writes still ride on the GPS callback.
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 10000);
    return () => window.clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (copied === 'idle') return;
    const timer = window.setTimeout(() => setCopied('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const session = beacon.session;
  const shareUrl = session?.shareUrl ?? '';
  const message = shareUrl
    ? formatBeaconShareMessage({ shareUrl, displayName, activityType })
    : '';

  const handleCopy = async () => {
    if (!shareUrl) return;
    setCopied((await copyToClipboard(shareUrl)) ? 'copied' : 'failed');
  };

  const handleWhatsApp = () => {
    if (!message) return;
    void openExternal(buildBeaconWhatsAppUrl(message));
  };

  const notice = beacon.notice;

  if (!session) {
    return (
      <div className="mx-auto w-full max-w-md">
        <button
          type="button"
          onClick={() => void beacon.start()}
          disabled={beacon.starting}
          aria-pressed={false}
          className="flex w-full items-center gap-2 rounded-xl border border-white/15 bg-zinc-950/90 px-2.5 py-2 text-left shadow-md transition active:scale-[0.99] disabled:opacity-70"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-rose-500/20 text-rose-300">
            {beacon.starting ? <Loader2 size={14} className="animate-spin" /> : <Radio size={14} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="text-[11px] font-semibold text-white">Beacon (Live)</span>
              <span className="rounded-full bg-[#B9F51E]/15 px-1.5 py-[1px] text-[8px] font-bold uppercase tracking-wide text-[#B9F51E]">
                Gratis
              </span>
            </span>
            <span className="block truncate text-[9px] leading-tight text-zinc-300">
              Bagikan lokasi langsung ke keluarga, aktif 24 jam.
            </span>
          </span>
          <span className="relative h-5 w-9 shrink-0 rounded-full bg-[#2A3538]">
            <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow" />
          </span>
        </button>
        {notice && (
          <p
            className="mt-1.5 rounded-lg border border-rose-400/50 bg-rose-950/90 px-2.5 py-1.5 text-center text-[10px] font-semibold text-rose-100"
            role="alert"
          >
            {notice}
          </p>
        )}
      </div>
    );
  }

  const paused = beacon.isPaused;
  const finished = beacon.isFinished;
  const dotClass = finished
    ? 'bg-slate-400'
    : paused
      ? 'animate-pulse bg-rose-400'
      : 'animate-pulse bg-emerald-400';
  const statusLabel = finished ? 'SELESAI' : paused ? 'DIJEDA' : 'LIVE';
  const statusTone = finished ? 'text-slate-300' : paused ? 'text-rose-300' : 'text-emerald-300';

  return (
    <div className="mx-auto w-full max-w-md rounded-xl border border-white/15 bg-zinc-950/92 px-2.5 py-2 shadow-lg backdrop-blur">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden />
        <span className={`text-[10px] font-bold uppercase tracking-wide ${statusTone}`} role="status" aria-live="polite">
          {statusLabel}
        </span>
        <span className="min-w-0 flex-1 truncate text-[10px] text-zinc-300">
          Beacon • {activityLabelForBeacon(activityType)}
        </span>
        {beacon.syncing ? (
          <Loader2 size={12} className="shrink-0 animate-spin text-[#B9F51E]" aria-label="Mengirim posisi" />
        ) : (
          <span className="shrink-0 text-[9px] text-zinc-400" aria-label="Sinkronisasi terakhir">
            {finished ? 'link aktif 24 jam' : relativeSeconds(now, beacon.lastSyncAt)}
          </span>
        )}
        {finished ? (
          <button
            type="button"
            onClick={beacon.dismiss}
            aria-label="Tutup info beacon"
            className="shrink-0 rounded-full p-1 text-zinc-400 active:bg-white/10"
          >
            <X size={13} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              if (!confirmStop) {
                setConfirmStop(true);
                window.setTimeout(() => setConfirmStop(false), 3000);
                return;
              }
              setConfirmStop(false);
              void beacon.stop();
            }}
            aria-label="Hentikan Beacon"
            className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-[9px] font-bold transition active:scale-95 ${
              confirmStop ? 'bg-rose-500 text-white' : 'bg-white/10 text-zinc-300'
            }`}
          >
            <Square size={10} />
            {confirmStop ? 'Yakin?' : 'Stop'}
          </button>
        )}
      </div>

      <div className="mt-1.5 flex items-center gap-1.5 rounded-lg bg-[#1E2E16] px-2 py-1.5">
        <Link2 size={11} className="shrink-0 text-zinc-500" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono text-[9px] text-slate-300" title={shareUrl}>
          {shareUrl}
        </span>
      </div>

      <div className="mt-1.5 flex items-center gap-1.5">
        <button
          type="button"
          onClick={handleWhatsApp}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-500 py-1.5 text-[10px] font-bold text-white transition active:scale-[0.98]"
        >
          <MessageCircle size={12} />
          Bagikan via WhatsApp
        </button>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[10px] font-bold transition active:scale-95 ${
            copied === 'copied'
              ? 'border-emerald-400/60 bg-emerald-500/15 text-emerald-300'
              : 'border-white/15 bg-white/5 text-slate-200'
          }`}
        >
          {copied === 'copied' ? <Check size={12} /> : <Copy size={12} />}
          {copied === 'copied' ? 'Tersalin' : 'Salin Link'}
        </button>
      </div>

      {copied === 'failed' && (
        <p className="mt-1 text-center text-[9px] font-medium text-rose-300" role="alert">
          Gagal menyalin. Salin link di atas secara manual.
        </p>
      )}
      {notice && (
        <p className="mt-1 text-center text-[9px] font-medium text-zinc-300" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
