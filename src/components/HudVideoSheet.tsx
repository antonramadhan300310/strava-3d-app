'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { saveMediaToGallery } from '@/lib/nativeTrackingService';
import { Check, Clapperboard, Download, Loader2, Share2, X } from 'lucide-react';
import type { ActivityRecord } from '@/lib/activity';
import {
  FlyoverExportAbortedError,
  FlyoverExportUnsupportedError,
  UNSUPPORTED_MESSAGE,
  bytesToBase64,
  pickSupportedH264Codec,
  type FlyoverVideo,
} from '@/lib/flyoverExporter';
import {
  HUD_BACKGROUNDS,
  HUD_PRESETS,
  HUD_VIDEO_BITRATE,
  HUD_VIDEO_FPS,
  HUD_VIDEO_HEIGHT,
  HUD_VIDEO_WIDTH,
  exportHudVideo,
  prepareHudScene,
  renderHudFrame,
  type HudBackground,
  type HudPreset,
} from '@/lib/hudVideoExporter';
import {
  HUD_MAX_TRIM_SECONDS,
  HUD_MIN_TRIM_SECONDS,
  clampHudTrimWindow,
  formatHudTrimRange,
  hudProgressAtTrimOffset,
} from '@/lib/hudTimeline';

/** Temporary render target; cleared before a new export and on close. */
const TEMP_FILE = 'hud_sticker_export.mp4';
const DOCUMENTS_FOLDER = 'ALLMOVA';

type Stage = 'config' | 'rendering' | 'done' | 'error';

type Props = {
  activity: ActivityRecord;
  onClose: () => void;
  onNotice: (message: string) => void;
  /** Lets the action menu show a spinner while a render is running. */
  onRenderingChange?: (rendering: boolean) => void;
};

const PRESET_ORDER: HudPreset[] = ['cockpit', 'minimal'];
const BACKGROUND_ORDER: HudBackground[] = ['black', 'green'];

export default function HudVideoSheet({
  activity,
  onClose,
  onNotice,
  onRenderingChange,
}: Props) {
  const scene = useMemo(() => prepareHudScene(activity), [activity]);
  const totalSeconds = Math.max(0, scene.totalSeconds);

  const [stage, setStage] = useState<Stage>('config');
  const [preset, setPreset] = useState<HudPreset>('cockpit');
  const [background, setBackground] = useState<HudBackground>('black');
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(HUD_MAX_TRIM_SECONDS);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ size: number; uri: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const blobRef = useRef<Blob | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const percentRef = useRef(0);

  const trim = useMemo(
    () => clampHudTrimWindow(trimStart, trimEnd, totalSeconds),
    [trimEnd, totalSeconds, trimStart],
  );
  const minWindow = Math.min(HUD_MIN_TRIM_SECONDS, totalSeconds);
  // The start slider slides the whole clip, the end slider resizes it, so a
  // 30 s window can still be placed at minute 15 of a long activity.
  const startSliderMax = Math.max(0, totalSeconds - minWindow);
  const sliderStep = totalSeconds >= 600 ? 5 : totalSeconds >= 120 ? 2 : 1;

  const removeTempFile = useCallback(async () => {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await Filesystem.deleteFile({ path: TEMP_FILE, directory: Directory.Cache });
    } catch {
      // Nothing cached from an earlier export.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void pickSupportedH264Codec(HUD_VIDEO_FPS, HUD_VIDEO_BITRATE, {
      width: HUD_VIDEO_WIDTH,
      height: HUD_VIDEO_HEIGHT,
    }).then((codec) => {
      if (!cancelled) setSupported(codec !== null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    onRenderingChange?.(stage === 'rendering');
  }, [onRenderingChange, stage]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      void removeTempFile();
      onRenderingChange?.(false);
    };
  }, [onRenderingChange, removeTempFile]);

  // The preview uses the exact same renderer as the exporter, so what the rider
  // sees on the config screen is what lands in the MP4.
  useEffect(() => {
    const canvas = previewRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    renderHudFrame(context, scene, {
      preset,
      background,
      // Mid-clip is the representative frame: the head is moving and the live
      // stats are populated instead of the all-zero first frame.
      progress: hudProgressAtTrimOffset(
        scene.stats,
        trim,
        trim.durationSeconds / 2,
        scene.fallbackDurationSeconds,
      ),
      trimDurationMs: trim.durationSeconds * 1000,
      width: HUD_VIDEO_WIDTH,
      height: HUD_VIDEO_HEIGHT,
    });
  }, [background, preset, scene, trim]);

  const updateStart = useCallback(
    (value: number) => {
      const start = Math.min(Math.max(0, value), startSliderMax);
      const width = Math.max(minWindow, Math.min(trim.durationSeconds, HUD_MAX_TRIM_SECONDS));
      const next = clampHudTrimWindow(start, start + width, totalSeconds);
      setTrimStart(next.startSec);
      setTrimEnd(next.endSec);
    },
    [minWindow, startSliderMax, totalSeconds, trim.durationSeconds],
  );

  const updateEnd = useCallback(
    (value: number) => {
      const end = Math.min(Math.max(minWindow, value), totalSeconds);
      const next = clampHudTrimWindow(trim.startSec, end, totalSeconds);
      setTrimStart(next.startSec);
      setTrimEnd(next.endSec);
    },
    [minWindow, totalSeconds, trim.startSec],
  );

  const close = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    void removeTempFile();
    blobRef.current = null;
    onClose();
  }, [onClose, removeTempFile]);

  const start = useCallback(async () => {
    if (abortRef.current) return;
    setStage('rendering');
    setProgress(0);
    percentRef.current = 0;
    setSaved(false);
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let video: FlyoverVideo | null = null;

    try {
      video = await exportHudVideo({
        scene,
        preset,
        background,
        trim,
        signal: controller.signal,
        onProgress: (value) => {
          const percent = Math.round(value * 100);
          if (percent <= percentRef.current && percent < 100) return;
          percentRef.current = percent;
          setProgress(value);
        },
      });

      let uri = '';
      if (Capacitor.isNativePlatform()) {
        await removeTempFile();
        for (let index = 0; index < video.chunks.length; index += 1) {
          const data = bytesToBase64(video.chunks[index]);
          if (index === 0) {
            await Filesystem.writeFile({
              path: TEMP_FILE,
              data,
              directory: Directory.Cache,
              recursive: true,
            });
          } else {
            await Filesystem.appendFile({
              path: TEMP_FILE,
              data,
              directory: Directory.Cache,
            });
          }
        }
        uri = (await Filesystem.getUri({ path: TEMP_FILE, directory: Directory.Cache })).uri;
      } else {
        blobRef.current = video.toBlob();
      }

      setResult({ size: video.size, uri });
      setProgress(1);
      setStage('done');
    } catch (cause) {
      if (cause instanceof FlyoverExportAbortedError) {
        close();
        return;
      }
      setError(describeError(cause));
      setStage('error');
    } finally {
      video?.dispose();
      abortRef.current = null;
    }
  }, [background, close, preset, removeTempFile, scene, trim]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const save = useCallback(async () => {
    if (saved || saving || !result) return;
    setSaving(true);

    try {
      const fileName = `ALLMOVA-HUD-${fileTimestamp()}.mp4`;

      if (Capacitor.isNativePlatform()) {
        const named = `gallery_${fileName}`;
        try {
          await Filesystem.copy({
            from: TEMP_FILE,
            directory: Directory.Cache,
            to: named,
            toDirectory: Directory.Cache,
          });
          const { uri } = await Filesystem.getUri({ path: named, directory: Directory.Cache });
          const stored = await saveMediaToGallery({ filePath: uri, mimeType: 'video/mp4' });

          if (stored) {
            onNotice('Stiker HUD tersimpan ke Galeri perangkat');
            setSaved(true);
            return;
          }
        } catch (cause) {
          console.warn('MediaStore copy failed, falling back to Documents', cause);
        } finally {
          try {
            await Filesystem.deleteFile({ path: named, directory: Directory.Cache });
          } catch {
            // The gallery copy is already independent of this cache file.
          }
        }

        try {
          await Filesystem.mkdir({
            path: DOCUMENTS_FOLDER,
            directory: Directory.Documents,
            recursive: true,
          });
          await Filesystem.copy({
            from: TEMP_FILE,
            directory: Directory.Cache,
            to: `${DOCUMENTS_FOLDER}/${fileName}`,
            toDirectory: Directory.Documents,
          });
          onNotice(`Stiker tersimpan di Documents/${DOCUMENTS_FOLDER}/${fileName}.`);
        } catch (cause) {
          // Android 11+ restricts direct writes to public Documents; the share
          // sheet still lets the user save the file through the system UI.
          console.warn('Documents write failed, falling back to the share sheet', cause);
          await Share.share({
            title: 'Stiker Video HUD ALLMOVA',
            url: result.uri,
            dialogTitle: 'Simpan Stiker Video HUD',
          });
          onNotice(
            'Folder Documents dibatasi Android. Pilih "Simpan ke Files" pada lembar bagikan.',
          );
          return;
        }
      } else {
        const blob = blobRef.current;
        if (!blob) throw new Error('Berkas video tidak tersedia.');
        downloadBlob(blob, fileName);
      }

      setSaved(true);
    } catch (cause) {
      onNotice(describeError(cause, 'Gagal menyimpan stiker ke HP.'));
    } finally {
      setSaving(false);
    }
  }, [onNotice, result, saved, saving]);

  const share = useCallback(async () => {
    if (sharing || !result) return;
    setSharing(true);

    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({
          title: 'Stiker Video HUD ALLMOVA',
          url: result.uri,
          dialogTitle: 'Bagikan Stiker Video HUD',
        });
        return;
      }

      const blob = blobRef.current;
      if (!blob) throw new Error('Berkas video tidak tersedia.');
      const file = new File([blob], `ALLMOVA-HUD-${fileTimestamp()}.mp4`, {
        type: 'video/mp4',
      });

      if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Stiker Video HUD ALLMOVA' });
      } else {
        downloadBlob(blob, file.name);
      }
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'AbortError') return;
      onNotice(describeError(cause, 'Gagal membagikan stiker.'));
    } finally {
      setSharing(false);
    }
  }, [onNotice, result, sharing]);

  return (
    <div className="absolute inset-0 z-50 flex items-center justify-center bg-[#0D1112]/80 px-4">
      <div className="max-h-[92vh] w-full max-w-sm overflow-y-auto rounded-3xl border border-white/10 bg-[#151B1D]/95 p-5 text-slate-100 shadow-2xl">
        {stage === 'config' && (
          <>
            <div className="mb-3 flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-bold">
                  <Clapperboard size={16} className="text-[#B9F51E]" />
                  Stiker Video HUD
                </p>
                <p className="mt-1 text-[11px] text-slate-400">
                  Overlay HUD tanpa kotak • maksimal {HUD_MAX_TRIM_SECONDS} detik
                </p>
              </div>
              <button
                type="button"
                onClick={close}
                aria-label="Tutup stiker HUD"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#1E2E16] text-slate-300 active:scale-95"
              >
                <X size={16} />
              </button>
            </div>

            {supported === false ? (
              <p className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
                {UNSUPPORTED_MESSAGE}
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                <canvas
                  ref={previewRef}
                  width={HUD_VIDEO_WIDTH}
                  height={HUD_VIDEO_HEIGHT}
                  aria-label="Pratinjau stiker HUD"
                  className="mx-auto w-40 rounded-2xl border border-white/10 bg-black shadow-xl"
                />

                <div>
                  <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Latar Belakang
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {BACKGROUND_ORDER.map((value) => {
                      const option = HUD_BACKGROUNDS[value];
                      const active = background === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          onClick={() => setBackground(value)}
                          aria-pressed={active}
                          className={`flex items-center gap-2 rounded-2xl border px-2.5 py-2 text-left transition active:scale-[0.98] ${
                            active
                              ? 'border-[#B9F51E]/70 bg-[#B9F51E]/10'
                              : 'border-white/10 bg-[#1E2E16]/50'
                          }`}
                        >
                          <span
                            className="h-5 w-5 shrink-0 rounded-full border border-white/20"
                            style={{ backgroundColor: option.color }}
                          />
                          <span className="min-w-0">
                            <span className="block truncate text-[11px] font-bold">
                              {option.label}
                            </span>
                            <span className="block truncate text-[9px] text-slate-400">
                              {option.hint}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Preset HUD
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {PRESET_ORDER.map((value) => {
                      const option = HUD_PRESETS[value];
                      const active = preset === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          onClick={() => setPreset(value)}
                          aria-pressed={active}
                          className={`rounded-2xl border px-2.5 py-2 text-left transition active:scale-[0.98] ${
                            active
                              ? 'border-[#B9F51E]/70 bg-[#B9F51E]/10'
                              : 'border-white/10 bg-[#1E2E16]/50'
                          }`}
                        >
                          <span className="block truncate text-[11px] font-bold">
                            {option.label}
                          </span>
                          <span className="mt-0.5 block text-[9px] leading-snug text-slate-400">
                            {option.hint}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Trim Rentang
                    </p>
                    <p className="text-[11px] font-bold tabular-nums text-[#B9F51E]">
                      {formatHudTrimRange(trim)}
                    </p>
                  </div>

                  <label className="mt-2 block text-[10px] text-slate-400">
                    Mulai
                    <input
                      type="range"
                      min={0}
                      max={Math.max(sliderStep, startSliderMax)}
                      step={sliderStep}
                      value={trim.startSec}
                      onChange={(event) => updateStart(Number(event.target.value))}
                      className="mt-1 w-full accent-[#B9F51E]"
                    />
                  </label>
                  <label className="mt-1 block text-[10px] text-slate-400">
                    Selesai
                    <input
                      type="range"
                      min={Math.min(minWindow, totalSeconds)}
                      max={Math.max(minWindow, totalSeconds)}
                      step={sliderStep}
                      value={trim.endSec}
                      onChange={(event) => updateEnd(Number(event.target.value))}
                      className="mt-1 w-full accent-[#B9F51E]"
                    />
                  </label>

                  <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                    Durasi terpilih dikunci maksimal {HUD_MAX_TRIM_SECONDS} detik dan minimal{' '}
                    {Math.round(minWindow)} detik.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => void start()}
                  className="flex items-center justify-center gap-2 rounded-2xl bg-[#B9F51E] hover:bg-[#A5E012] py-3 text-sm font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98]"
                >
                  <Clapperboard size={18} />
                  Render Stiker ({Math.round(trim.durationSeconds)} dtk)
                </button>
              </div>
            )}
          </>
        )}

        {stage === 'rendering' && (
          <div className="flex flex-col items-center gap-3 py-4 text-center">
            <Loader2 size={28} className="animate-spin text-[#B9F51E]" />
            <p className="text-3xl font-black tabular-nums">{Math.round(progress * 100)}%</p>
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              Merender stiker • {HUD_PRESETS[preset].label}
            </p>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[#1E2E16]">
              <div
                className="h-full rounded-full bg-[#B9F51E] transition-[width] duration-150"
                style={{ width: `${Math.max(2, progress * 100)}%` }}
              />
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Jangan tutup layar selama proses video.
            </p>
            <button
              type="button"
              onClick={cancel}
              className="mt-1 flex items-center justify-center gap-2 rounded-2xl border border-white/15 bg-[#1E2E16] px-5 py-2.5 text-sm font-bold text-slate-100 active:scale-[0.98]"
            >
              <X size={16} />
              Batal
            </button>
          </div>
        )}

        {stage === 'done' && result && (
          <>
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <p className="flex items-center gap-2 text-sm font-bold text-emerald-300">
                  <Check size={16} />
                  Stiker HUD siap
                </p>
                <p className="mt-1 text-[11px] tabular-nums text-slate-400">
                  {formatFileSize(result.size)} • {HUD_PRESETS[preset].label} •{' '}
                  {HUD_BACKGROUNDS[background].label}
                </p>
              </div>
              <button
                type="button"
                onClick={close}
                aria-label="Tutup dan bersihkan file sementara"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#1E2E16] text-slate-300 active:scale-95"
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => void save()}
                disabled={saved || saving}
                className="flex items-center justify-center gap-2 rounded-2xl bg-[#B9F51E] hover:bg-[#A5E012] py-3 text-sm font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98] disabled:bg-emerald-600 disabled:opacity-100"
              >
                {saving ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : saved ? (
                  <Check size={18} />
                ) : (
                  <Download size={18} />
                )}
                {saved ? 'Tersimpan ✓' : 'Simpan ke HP'}
              </button>

              <button
                type="button"
                onClick={() => void share()}
                disabled={sharing}
                className="flex items-center justify-center gap-2 rounded-2xl border border-white/15 bg-[#1E2E16] py-3 text-sm font-bold text-slate-100 transition active:scale-[0.98] disabled:opacity-70"
              >
                {sharing ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Share2 size={18} />
                )}
                Bagikan
              </button>
            </div>

            <p className="mt-3 rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-2.5 text-center text-[10px] leading-relaxed text-slate-300">
              {HUD_BACKGROUNDS[background].tip}
            </p>
          </>
        )}

        {stage === 'error' && (
          <>
            <p className="mb-3 text-sm font-bold text-amber-300">Render belum berhasil</p>
            <p className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
              {error}
            </p>
            <button
              type="button"
              onClick={close}
              className="mt-4 flex w-full items-center justify-center rounded-2xl bg-[#1E2E16] py-3 text-sm font-bold text-slate-100 active:scale-[0.98]"
            >
              Tutup
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function describeError(cause: unknown, fallback = 'Gagal membuat stiker video.'): string {
  if (cause instanceof FlyoverExportUnsupportedError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function formatFileSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
}

function fileTimestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join('-');
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
