'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  ArrowLeft,
  Check,
  Clapperboard,
  Download,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  Share2,
  Video,
  X,
} from 'lucide-react';
import { saveMediaToGallery } from '@/lib/nativeTrackingService';
import type { ActivityRecord } from '@/lib/activity';
import {
  FlyoverExportAbortedError,
  FlyoverExportUnsupportedError,
  UNSUPPORTED_MESSAGE,
  bytesToBase64,
  pickSupportedH264Codec,
  type FlyoverVideo,
} from '@/lib/flyoverExporter';
import { buildYearVideoPlan, formatYearVideoKm } from '@/lib/yearVideoPlan';
import {
  RECAP_PERIOD_KINDS,
  RECAP_PERIOD_KIND_LABELS,
  RECAP_SUB_PERIOD_OPTIONS,
  defaultSubPeriod,
  formatPeriodLabel,
  formatSubPeriodLabel,
  getAvailableActivityYears,
  getAvailableSubPeriods,
  makeRecapPeriod,
  normalizeRecapPeriod,
  type RecapPeriod,
  type RecapPeriodKind,
} from '@/lib/yearSummary';
import {
  YEAR_VIDEO_ACCENTS,
  YEAR_VIDEO_BACKGROUNDS,
  YEAR_VIDEO_BITRATE,
  YEAR_VIDEO_FPS,
  YEAR_VIDEO_HEIGHT,
  YEAR_VIDEO_TEMPLATES,
  YEAR_VIDEO_THEMES,
  YEAR_VIDEO_WIDTH,
  exportYearVideoMp4,
  renderYearVideoFrame,
  resolveYearVideoDuration,
  type YearVideoAccent,
  type YearVideoBackground,
  type YearVideoExportStage,
  type YearVideoMedia,
  type YearVideoTemplate,
  type YearVideoTheme,
} from '@/lib/yearVideoExporter';
import { probeHudVideoFile } from '@/lib/hudVideoSource';

/** Temporary render target; cleared before a new export and on close. */
const TEMP_FILE = 'year_recap_export.mp4';
const DOCUMENTS_FOLDER = 'ALLMOVA';
/** Preview backing store; the exporter still renders the full 720×1280. */
const PREVIEW_WIDTH = 540;
const PREVIEW_HEIGHT = 960;

type Stage = 'config' | 'rendering' | 'done' | 'error';

type PickedMedia =
  | { kind: 'photo'; file: File; url: string; width: number; height: number }
  | {
      kind: 'video';
      file: File;
      url: string;
      width: number;
      height: number;
      durationSeconds: number;
    };

type Props = {
  activities: ActivityRecord[];
  /** Period handed over by the recap sheet; a bare `year` still works. */
  initialPeriod?: RecapPeriod | number;
  year?: number;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

const TEMPLATE_ORDER: YearVideoTemplate[] = ['route-grid', 'editorial-journey'];
const ACCENT_ORDER: YearVideoAccent[] = ['lime', 'sunset', 'white'];
const THEME_ORDER: YearVideoTheme[] = ['cream', 'dark'];
const BACKGROUND_ORDER: YearVideoBackground[] = ['video', 'photo', 'dark'];

function periodSlug(period: RecapPeriod): string {
  return formatPeriodLabel(period).toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

export default function YearInSportVideoSheet({
  activities,
  initialPeriod,
  year,
  onClose,
  onNotice,
}: Props) {
  const [period, setPeriod] = useState<RecapPeriod>(() =>
    normalizeRecapPeriod(initialPeriod ?? year),
  );
  const plan = useMemo(() => buildYearVideoPlan(activities, period), [activities, period]);
  const hasRoutes = plan.routes.length > 0;
  const periodLabel = formatPeriodLabel(period);

  const availableYears = useMemo(() => {
    const years = getAvailableActivityYears(activities);
    return years.length > 0 ? years : [period.year];
  }, [activities, period.year]);

  const periodKind = period.kind;
  const activeSubPeriod =
    period.kind === 'half'
      ? period.half
      : period.kind === 'quarter'
        ? period.quarter
        : period.kind === 'month'
          ? period.month
          : 1;
  const availableSubPeriods = useMemo(
    () =>
      period.kind === 'year'
        ? []
        : getAvailableSubPeriods(activities, period.year, period.kind),
    [activities, period],
  );

  const [template, setTemplate] = useState<YearVideoTemplate>('route-grid');
  const [accent, setAccent] = useState<YearVideoAccent>('lime');
  const [theme, setTheme] = useState<YearVideoTheme>('cream');
  const [background, setBackground] = useState<YearVideoBackground>('dark');
  const [media, setMedia] = useState<PickedMedia | null>(null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);

  const [playing, setPlaying] = useState(true);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState<Stage>('config');
  const [exportProgress, setExportProgress] = useState(0);
  const [exportStage, setExportStage] = useState<YearVideoExportStage | null>(null);
  const [result, setResult] = useState<{ size: number; uri: string; audioIncluded: boolean } | null>(
    null,
  );
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const photoRef = useRef<HTMLImageElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const blobRef = useRef<Blob | null>(null);
  const progressRef = useRef(0);
  const playingRef = useRef(playing);
  const percentRef = useRef(0);

  const duration = useMemo(
    () => resolveYearVideoDuration(template, plan.routes.length),
    [template, plan.routes.length],
  );
  const durationLabel = duration.toLocaleString('id-ID', { maximumFractionDigits: 1 });

  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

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
    void pickSupportedH264Codec(YEAR_VIDEO_FPS, YEAR_VIDEO_BITRATE, {
      width: YEAR_VIDEO_WIDTH,
      height: YEAR_VIDEO_HEIGHT,
    }).then((codec) => {
      if (!cancelled) setSupported(codec !== null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      void removeTempFile();
    };
  }, [removeTempFile]);

  /* ---------------------------------------------------------------------- */
  /* Live preview                                                           */
  /* ---------------------------------------------------------------------- */

  const mediaSource = useCallback((): CanvasImageSource | null => {
    if (media?.kind === 'photo') return photoRef.current;
    if (media?.kind === 'video') {
      const video = videoRef.current;
      return video && video.readyState >= 2 ? video : null;
    }
    return null;
  }, [media]);

  const drawPreview = useCallback(() => {
    const canvas = previewRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    renderYearVideoFrame(context, PREVIEW_WIDTH, PREVIEW_HEIGHT, progressRef.current, {
      template,
      accent,
      theme,
      background,
      plan,
      media: mediaSource(),
    });
  }, [accent, background, mediaSource, plan, template, theme]);

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastDraw = 0;
    let lastUi = 0;

    const tick = (now: number) => {
      raf = window.requestAnimationFrame(tick);
      const delta = Math.min(0.12, Math.max(0, (now - last) / 1000));
      last = now;

      if (playingRef.current && stage === 'config') {
        progressRef.current = (progressRef.current + delta / duration) % 1;
        if (now - lastUi >= 90) {
          lastUi = now;
          setProgress(progressRef.current);
        }
      }

      if (now - lastDraw >= 33) {
        lastDraw = now;
        drawPreview();
      }
    };

    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [drawPreview, duration, stage]);

  // A paused playhead still needs one paint when the look changes.
  useEffect(() => {
    drawPreview();
  }, [drawPreview, progress, media, playing]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || media?.kind !== 'video') return;
    video.loop = true;
    video.muted = true;
    if (!playing) {
      video.pause();
      return;
    }
    const playAttempt = video.play();
    if (playAttempt && typeof playAttempt.catch === 'function') {
      playAttempt.catch(() => {
        // Autoplay can be blocked; the poster frame still paints.
      });
    }
  }, [media, playing]);

  const seek = useCallback(
    (value: number) => {
      const next = Math.min(1, Math.max(0, value));
      progressRef.current = next;
      setProgress(next);
      const video = videoRef.current;
      if (video && media?.kind === 'video' && Number.isFinite(video.duration)) {
        try {
          video.currentTime = next * Math.max(0, video.duration - 0.05);
        } catch {
          // A seek can fail while the element is still loading.
        }
      }
    },
    [media],
  );

  /* ---------------------------------------------------------------------- */
  /* Period switcher                                                        */
  /* ---------------------------------------------------------------------- */

  const applyPeriod = useCallback(
    (next: RecapPeriod) => {
      setPeriod(next);
      seek(0);
      setPlaying(true);
    },
    [seek],
  );

  const changePeriodKind = useCallback(
    (kind: RecapPeriodKind) => {
      if (kind === 'year' || period.kind === kind) {
        applyPeriod(makeRecapPeriod(kind, period.year));
        return;
      }
      const available = getAvailableSubPeriods(activities, period.year, kind);
      applyPeriod(
        makeRecapPeriod(
          kind,
          period.year,
          available.length > 0
            ? available[available.length - 1]
            : defaultSubPeriod(kind, period.year),
        ),
      );
    },
    [activities, applyPeriod, period],
  );

  const changePeriodYear = useCallback(
    (nextYear: number) => {
      if (period.kind === 'year') {
        applyPeriod(makeRecapPeriod('year', nextYear));
        return;
      }
      const available = getAvailableSubPeriods(activities, nextYear, period.kind);
      applyPeriod(
        makeRecapPeriod(
          period.kind,
          nextYear,
          available.length > 0
            ? available[available.length - 1]
            : defaultSubPeriod(period.kind, nextYear),
        ),
      );
    },
    [activities, applyPeriod, period],
  );

  const releaseMediaUrl = useCallback((picked: PickedMedia | null) => {
    if (!picked) return;
    URL.revokeObjectURL(picked.url);
  }, []);

  const handleMediaChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      setMediaError(null);
      setMediaBusy(true);
      const url = URL.createObjectURL(file);

      try {
        if (file.type.startsWith('image/')) {
          const image = new Image();
          image.decoding = 'async';
          await new Promise<void>((resolve, reject) => {
            image.onload = () => resolve();
            image.onerror = () => reject(new Error('Foto tidak bisa dibaca.'));
            image.src = url;
          });
          setMedia((previous) => {
            releaseMediaUrl(previous);
            return {
              kind: 'photo',
              file,
              url,
              width: image.naturalWidth || image.width || PREVIEW_WIDTH,
              height: image.naturalHeight || image.height || PREVIEW_HEIGHT,
            };
          });
          setBackground('photo');
        } else {
          const probe = await probeHudVideoFile(file);
          setMedia((previous) => {
            releaseMediaUrl(previous);
            return {
              kind: 'video',
              file,
              url,
              width: probe.width || PREVIEW_WIDTH,
              height: probe.height || PREVIEW_HEIGHT,
              durationSeconds: probe.durationSeconds,
            };
          });
          setBackground('video');
        }
      } catch (cause) {
        URL.revokeObjectURL(url);
        setMediaError(describeError(cause, 'Gagal membaca media dari galeri.'));
      } finally {
        setMediaBusy(false);
      }
    },
    [releaseMediaUrl],
  );

  const clearMedia = useCallback(() => {
    setMedia((previous) => {
      releaseMediaUrl(previous);
      return null;
    });
    setBackground('dark');
  }, [releaseMediaUrl]);

  useEffect(() => {
    if (!media) return;
    if (media.kind === 'photo') {
      const image = photoRef.current;
      if (image) {
        image.src = media.url;
        void image.decode?.().catch(() => undefined);
      }
    }
  }, [media]);

  /* ---------------------------------------------------------------------- */
  /* Export                                                                 */
  /* ---------------------------------------------------------------------- */

  const close = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    void removeTempFile();
    blobRef.current = null;
    setMedia((previous) => {
      releaseMediaUrl(previous);
      return null;
    });
    onClose();
  }, [onClose, releaseMediaUrl, removeTempFile]);

  const exportMedia = useCallback((): YearVideoMedia => {
    if (!media) return { kind: 'none' };
    if (media.kind === 'photo') return { kind: 'photo', file: media.file };
    return {
      kind: 'video',
      file: media.file,
      width: media.width,
      height: media.height,
      durationSeconds: media.durationSeconds,
    };
  }, [media]);

  const persistExportedVideo = useCallback(
    async (video: FlyoverVideo): Promise<string> => {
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
        return (await Filesystem.getUri({ path: TEMP_FILE, directory: Directory.Cache })).uri;
      }
      blobRef.current = video.toBlob();
      return '';
    },
    [removeTempFile],
  );

  const start = useCallback(async () => {
    if (abortRef.current || !hasRoutes) return;
    setStage('rendering');
    setExportProgress(0);
    percentRef.current = 0;
    setSaved(false);
    setError(null);
    setExportStage(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let video: FlyoverVideo | null = null;

    const onExportProgress = (value: number) => {
      const percent = Math.round(value * 100);
      if (percent <= percentRef.current && percent < 100) return;
      percentRef.current = percent;
      setExportProgress(value);
    };

    try {
      const exported = await exportYearVideoMp4({
        config: { template, accent, theme, background, plan },
        media: exportMedia(),
        signal: controller.signal,
        onProgress: onExportProgress,
        onStage: setExportStage,
      });
      video = exported.video;
      const uri = await persistExportedVideo(exported.video);
      setResult({
        size: exported.video.size,
        uri,
        audioIncluded: exported.audioIncluded,
      });
      setExportProgress(1);
      setStage('done');
    } catch (cause) {
      if (cause instanceof FlyoverExportAbortedError) {
        close();
        return;
      }
      setError(describeError(cause, 'Gagal membuat video rekap.'));
      setStage('error');
    } finally {
      video?.dispose();
      abortRef.current = null;
    }
  }, [
    accent,
    background,
    close,
    exportMedia,
    hasRoutes,
    persistExportedVideo,
    plan,
    template,
    theme,
  ]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const save = useCallback(async () => {
    if (saved || saving || !result) return;
    setSaving(true);
    const fileName = `ALLMOVA-REKAP-${periodSlug(period)}-${fileTimestamp()}.mp4`;

    try {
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
            onNotice?.(`Video rekap ${periodLabel} tersimpan ke Galeri perangkat`);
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
          onNotice?.(`Video tersimpan di Documents/${DOCUMENTS_FOLDER}/${fileName}.`);
        } catch (cause) {
          console.warn('Documents write failed, falling back to the share sheet', cause);
          await Share.share({
            title: 'Video Rekap Tahunan ALLMOVA',
            url: result.uri,
            dialogTitle: 'Simpan Video Rekap',
          });
          onNotice?.('Folder Documents dibatasi Android. Pilih "Simpan ke Files" pada lembar bagikan.');
          return;
        }
      } else {
        const blob = blobRef.current;
        if (!blob) throw new Error('Berkas video tidak tersedia.');
        downloadBlob(blob, fileName);
      }

      setSaved(true);
    } catch (cause) {
      onNotice?.(describeError(cause, 'Gagal menyimpan video ke HP.'));
    } finally {
      setSaving(false);
    }
  }, [onNotice, period, periodLabel, result, saved, saving]);

  const share = useCallback(async () => {
    if (sharing || !result) return;
    setSharing(true);

    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({
          title: 'Video Rekap Tahunan ALLMOVA',
          url: result.uri,
          dialogTitle: 'Bagikan Video Rekap',
        });
        return;
      }

      const blob = blobRef.current;
      if (!blob) throw new Error('Berkas video tidak tersedia.');
      const file = new File([blob], `ALLMOVA-REKAP-${periodSlug(period)}-${fileTimestamp()}.mp4`, {
        type: 'video/mp4',
      });

      if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Video Rekap Tahunan ALLMOVA' });
      } else {
        downloadBlob(blob, file.name);
      }
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'AbortError') return;
      onNotice?.(describeError(cause, 'Gagal membagikan video.'));
    } finally {
      setSharing(false);
    }
  }, [onNotice, period, result, sharing]);

  const mediaWarning = useMemo(() => {
    if (media?.kind !== 'video') return null;
    if (media.durationSeconds < duration) {
      return `Video lebih pendek dari ${duration} detik — frame terakhir ditahan di bagian akhir.`;
    }
    if (media.width > 1920 || media.height > 1920) {
      return 'Video di atas 1080p: render di HP bisa lebih lambat. Kamu tetap bisa melanjutkan.';
    }
    return null;
  }, [duration, media]);

  return (
    <div className="fixed inset-0 z-[95] flex flex-col overflow-y-auto overscroll-contain bg-[#0D1112]/97 px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-[calc(env(safe-area-inset-top)+0.75rem)] backdrop-blur">
      <header className="mb-3 flex shrink-0 items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={close}
            aria-label="Tutup video rekap"
            className="flex h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-[#151B1D] text-slate-300 active:scale-95"
          >
            <ArrowLeft size={18} />
          </button>
          <div>
            <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-[#A3E635]">
              Video Rekap {periodLabel}
            </p>
            <p className="text-[11px] text-slate-400">Year in Sport • 9:16 sinematik</p>
          </div>
        </div>
        <button
          type="button"
          onClick={close}
          aria-label="Tutup"
          className="flex h-9 w-9 items-center justify-center rounded-full border border-white/15 bg-[#151B1D] text-slate-300 active:scale-95"
        >
          <X size={16} />
        </button>
      </header>

      {!hasRoutes ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-3xl border border-white/10 bg-[#151B1D]/80 p-6 text-center">
          <Clapperboard size={30} className="text-slate-600" />
          <p className="text-sm font-semibold text-slate-200">
            Belum ada aktivitas dengan rute GPS di {periodLabel}
          </p>
          <p className="max-w-[18rem] text-xs leading-relaxed text-slate-500">
            Video rekap memakai garis rute asli. Rekam aktivitas di tab Record, lalu buka kembali
            rekap tahunan ini.
          </p>
        </div>
      ) : stage === 'config' ? (
        <>
          <div className="mb-2 flex flex-col gap-1.5">
            {availableYears.length > 1 && (
              <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {availableYears.map((value) => {
                  const selected = value === period.year;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => changePeriodYear(value)}
                      className={`shrink-0 rounded-full px-3 py-0.5 text-[10px] font-bold tabular-nums transition active:scale-95 ${
                        selected
                          ? 'bg-[#A3E635] text-[#0D1112]'
                          : 'border border-white/10 bg-[#151B1D]/80 text-slate-300'
                      }`}
                    >
                      {value}
                    </button>
                  );
                })}
              </div>
            )}

            <div
              role="group"
              aria-label="Mode periode video rekap"
              className="flex gap-0.5 rounded-full border border-white/10 bg-[#0D1112]/80 p-0.5"
            >
              {RECAP_PERIOD_KINDS.map((kind) => {
                const selected = kind === periodKind;
                return (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => changePeriodKind(kind)}
                    className={`flex-1 whitespace-nowrap rounded-full px-1.5 py-1 text-[10px] font-bold transition ${
                      selected
                        ? 'bg-[#A3E635] text-[#0D1112]'
                        : 'text-slate-300 active:bg-[#1E2E16]'
                    }`}
                  >
                    {RECAP_PERIOD_KIND_LABELS[kind]}
                  </button>
                );
              })}
            </div>

            {periodKind !== 'year' && (
              <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {RECAP_SUB_PERIOD_OPTIONS[periodKind].map((value) => {
                  const enabled = availableSubPeriods.includes(value);
                  const selected = value === activeSubPeriod;
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={selected}
                      disabled={!enabled}
                      onClick={() =>
                        applyPeriod(makeRecapPeriod(periodKind, period.year, value))
                      }
                      className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold tabular-nums transition active:scale-95 ${
                        selected
                          ? 'bg-[#A3E635] text-[#0D1112]'
                          : enabled
                            ? 'border border-white/10 bg-[#151B1D]/80 text-slate-300'
                            : 'border border-white/5 bg-[#151B1D]/40 text-slate-600 opacity-60'
                      }`}
                    >
                      {formatSubPeriodLabel(periodKind, value)}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="relative mx-auto w-full max-w-[17rem]">
            <canvas
              ref={previewRef}
              width={PREVIEW_WIDTH}
              height={PREVIEW_HEIGHT}
              aria-label={`Pratinjau video rekap ${periodLabel}`}
              className="w-full rounded-2xl border border-white/10 bg-black shadow-2xl"
            />
            <button
              type="button"
              onClick={() => setPlaying((value) => !value)}
              aria-label={playing ? 'Jeda pratinjau' : 'Putar pratinjau'}
              className="absolute bottom-2 left-2 flex h-9 w-9 items-center justify-center rounded-full bg-[#0D1112]/80 text-[#A3E635] backdrop-blur active:scale-95"
            >
              {playing ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <span className="absolute left-2 top-2 rounded-full bg-[#0D1112]/75 px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-slate-200 backdrop-blur">
              {YEAR_VIDEO_TEMPLATES[template].label}
            </span>
          </div>

          <div className="mt-2">
            <input
              type="range"
              min={0}
              max={1000}
              step={1}
              value={Math.round(progress * 1000)}
              onChange={(event) => seek(Number(event.target.value) / 1000)}
              aria-label="Geser timeline pratinjau"
              className="w-full accent-[#A3E635]"
            />
            <div className="flex justify-between text-[9px] tabular-nums text-slate-500">
              <span>{formatClock(progress * duration)}</span>
              <span>{formatClock(duration)}</span>
            </div>
          </div>

          {supported === false ? (
            <p className="mt-2 rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
              {UNSUPPORTED_MESSAGE}
            </p>
          ) : (
            <div className="mt-1 flex flex-col gap-3">
              <section>
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                  Template
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {TEMPLATE_ORDER.map((value) => {
                    const option = YEAR_VIDEO_TEMPLATES[value];
                    const active = template === value;
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          setTemplate(value);
                          seek(0);
                          setPlaying(true);
                        }}
                        className={`rounded-2xl border px-2.5 py-2 text-left transition active:scale-[0.98] ${
                          active
                            ? 'border-[#A3E635]/70 bg-[#A3E635]/10'
                            : 'border-white/10 bg-[#1E2E16]/50'
                        }`}
                      >
                        <span className="block truncate text-[11px] font-bold text-slate-100">
                          {option.label}
                        </span>
                        <span className="mt-0.5 block text-[9px] leading-snug text-slate-400">
                          {option.hint}
                        </span>
                        <span className="mt-1 block text-[9px] font-bold text-[#A3E635]">
                          {resolveYearVideoDuration(value, plan.routes.length).toLocaleString(
                            'id-ID',
                            { maximumFractionDigits: 1 },
                          )}{' '}
                          detik
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {template === 'route-grid' ? (
                <>
                  <section>
                    <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Aksen Warna
                    </p>
                    <div className="grid grid-cols-3 gap-2">
                      {ACCENT_ORDER.map((value) => {
                        const option = YEAR_VIDEO_ACCENTS[value];
                        const active = accent === value;
                        return (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setAccent(value)}
                            className={`flex items-center gap-1.5 rounded-xl border px-2 py-2 transition active:scale-[0.98] ${
                              active
                                ? 'border-[#A3E635]/70 bg-[#A3E635]/10'
                                : 'border-white/10 bg-[#1E2E16]/50'
                            }`}
                          >
                            <span
                              className="h-3.5 w-3.5 shrink-0 rounded-full border border-white/30"
                              style={{ backgroundColor: option.color }}
                            />
                            <span className="truncate text-[10px] font-semibold text-slate-200">
                              {option.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section>
                    <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      Latar Belakang
                    </p>
                    <div className="grid grid-cols-3 gap-2">
                      {BACKGROUND_ORDER.map((value) => {
                        const option = YEAR_VIDEO_BACKGROUNDS[value];
                        const active = background === value;
                        const needsMedia = value !== 'dark';
                        return (
                          <button
                            key={value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setBackground(value);
                              if (needsMedia) mediaInputRef.current?.click();
                            }}
                            className={`rounded-xl border px-2 py-2 text-left transition active:scale-[0.98] ${
                              active
                                ? 'border-[#A3E635]/70 bg-[#A3E635]/10'
                                : 'border-white/10 bg-[#1E2E16]/50'
                            }`}
                          >
                            <span className="flex items-center gap-1 text-[10px] font-bold text-slate-100">
                              {value === 'video' ? (
                                <Video size={12} />
                              ) : value === 'photo' ? (
                                <ImageIcon size={12} />
                              ) : (
                                <Clapperboard size={12} />
                              )}
                              {option.label}
                            </span>
                            <span className="mt-0.5 block text-[9px] leading-snug text-slate-400">
                              {option.hint}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <input
                      ref={mediaInputRef}
                      type="file"
                      accept="image/*,video/*"
                      onChange={(event) => void handleMediaChange(event)}
                      className="hidden"
                    />

                    <div className="mt-2 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => mediaInputRef.current?.click()}
                        disabled={mediaBusy}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[#A3E635]/40 bg-[#A3E635]/10 py-2 text-[10px] font-bold text-[#A3E635] active:scale-[0.98] disabled:opacity-60"
                      >
                        {mediaBusy ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <ImageIcon size={13} />
                        )}
                        {media ? 'Ganti Media' : 'Pilih Foto / Video'}
                      </button>
                      {media && (
                        <button
                          type="button"
                          onClick={clearMedia}
                          className="rounded-xl border border-white/15 px-3 py-2 text-[10px] font-semibold text-slate-300 active:scale-[0.98]"
                        >
                          Hapus
                        </button>
                      )}
                    </div>

                    {media && (
                      <p className="mt-1 text-[9px] tabular-nums text-slate-500">
                        {media.kind === 'video'
                          ? `Video ${formatClock(media.durationSeconds)} • ${media.width}×${media.height}`
                          : `Foto ${media.width}×${media.height}`}
                        {media.kind === 'video' && background === 'photo'
                          ? ' • ganti ke "Video Galeri" agar footage dipakai'
                          : ''}
                      </p>
                    )}
                    {mediaError && (
                      <p className="mt-1.5 rounded-xl border border-amber-400/30 bg-amber-500/10 p-2 text-[10px] leading-relaxed text-amber-100">
                        {mediaError}
                      </p>
                    )}
                    {mediaWarning && (
                      <p className="mt-1.5 rounded-xl border border-amber-400/20 bg-amber-500/5 p-2 text-[10px] leading-relaxed text-amber-200/90">
                        {mediaWarning}
                      </p>
                    )}
                  </section>
                </>
              ) : (
                <section>
                  <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Tema Editorial
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {THEME_ORDER.map((value) => {
                      const option = YEAR_VIDEO_THEMES[value];
                      const active = theme === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setTheme(value)}
                          className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 text-left transition active:scale-[0.98] ${
                            active
                              ? 'border-[#A3E635]/70 bg-[#A3E635]/10'
                              : 'border-white/10 bg-[#1E2E16]/50'
                          }`}
                        >
                          <span
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/20 text-[9px] font-black"
                            style={{
                              backgroundColor: option.background,
                              color: option.text,
                            }}
                          >
                            Aa
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[10px] font-bold text-slate-100">
                              {option.label}
                            </span>
                            <span className="block text-[9px] text-slate-400">Editorial</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              <div className="rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-2.5 text-[10px] leading-relaxed text-slate-300">
                <p className="font-semibold text-slate-200">
                  {plan.totals.activities} rute • {formatYearVideoKm(plan.totals.distanceKm)} km •{' '}
                  {plan.milestones.length} momen sorotan
                </p>
                <p className="mt-0.5 text-slate-500">
                  {plan.longestRouteIndex >= 0
                    ? `Rute terjauh: ${plan.routes[plan.longestRouteIndex].label}`
                    : 'Belum ada rute terjauh.'}
                </p>
              </div>

              <button
                type="button"
                onClick={() => void start()}
                className="flex items-center justify-center gap-2 rounded-2xl bg-[#A3E635] py-3 text-sm font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98]"
              >
                <Clapperboard size={18} />
                Ekspor Video MP4 ({durationLabel} dtk)
              </button>
            </div>
          )}
        </>
      ) : stage === 'rendering' ? (
        <div className="mt-6 flex flex-col items-center gap-3 text-center">
          <Loader2 size={28} className="animate-spin text-[#A3E635]" />
          <p className="text-3xl font-black tabular-nums text-white">
            {Math.round(exportProgress * 100)}%
          </p>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            {exportStage === 'preparing'
              ? 'Menyiapkan media latar'
              : `Merender ${YEAR_VIDEO_TEMPLATES[template].label}`}
          </p>
          <div className="h-2 w-full overflow-hidden rounded-full bg-[#1E2E16]">
            <div
              className="h-full rounded-full bg-[#A3E635] transition-[width] duration-150"
              style={{ width: `${Math.max(2, exportProgress * 100)}%` }}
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
      ) : stage === 'done' && result ? (
        <>
          <div className="mb-4 flex items-start justify-between gap-3">
            <div>
              <p className="flex items-center gap-2 text-sm font-bold text-emerald-300">
                <Check size={16} />
                Video rekap siap
              </p>
              <p className="mt-1 text-[11px] tabular-nums text-slate-400">
                {formatFileSize(result.size)} • {YEAR_VIDEO_TEMPLATES[template].label} •{' '}
                {durationLabel} dtk
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => void save()}
              disabled={saved || saving}
              className="flex items-center justify-center gap-2 rounded-2xl bg-[#A3E635] py-3 text-sm font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98] disabled:bg-emerald-600 disabled:text-white"
            >
              {saving ? (
                <Loader2 size={18} className="animate-spin" />
              ) : saved ? (
                <Check size={18} />
              ) : (
                <Download size={18} />
              )}
              {saved ? 'Tersimpan ✓' : 'Simpan ke Galeri'}
            </button>
            <button
              type="button"
              onClick={() => void share()}
              disabled={sharing}
              className="flex items-center justify-center gap-2 rounded-2xl border border-white/15 bg-[#1E2E16] py-3 text-sm font-bold text-slate-100 transition active:scale-[0.98] disabled:opacity-70"
            >
              {sharing ? <Loader2 size={18} className="animate-spin" /> : <Share2 size={18} />}
              Bagikan
            </button>
            <button
              type="button"
              onClick={() => {
                setStage('config');
                setResult(null);
                setSaved(false);
                seek(0);
                setPlaying(true);
              }}
              className="rounded-2xl border border-white/10 py-2.5 text-xs font-semibold text-slate-300 active:scale-[0.98]"
            >
              Ubah Template & Ekspor Lagi
            </button>
          </div>

          {!result.audioIncluded && media?.kind === 'video' && (
            <p className="mt-3 rounded-2xl border border-amber-400/25 bg-amber-500/10 p-2.5 text-center text-[10px] leading-relaxed text-amber-100">
              Audio sumber tidak didukung, video diekspor tanpa suara.
            </p>
          )}

          <p className="mt-3 rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-2.5 text-center text-[10px] leading-relaxed text-slate-300">
            Simpan ke Galeri lalu unggah ke Instagram Reels, TikTok, atau WhatsApp Status.
          </p>
        </>
      ) : (
        <>
          <p className="mb-3 text-sm font-bold text-amber-300">Render belum berhasil</p>
          <p className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">
            {error}
          </p>
          <button
            type="button"
            onClick={() => setStage('config')}
            className="mt-4 flex w-full items-center justify-center rounded-2xl bg-[#1E2E16] py-3 text-sm font-bold text-slate-100 active:scale-[0.98]"
          >
            Kembali ke Pratinjau
          </button>
        </>
      )}

      <img ref={photoRef} alt="" className="hidden" aria-hidden="true" />
      {media?.kind === 'video' && (
        <video ref={videoRef} src={media.url} muted playsInline preload="auto" className="hidden" />
      )}
    </div>
  );
}

function describeError(cause: unknown, fallback = 'Gagal membuat video rekap.'): string {
  if (cause instanceof FlyoverExportUnsupportedError) return cause.message;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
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
