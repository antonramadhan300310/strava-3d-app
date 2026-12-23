'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { saveMediaToGallery } from '@/lib/nativeTrackingService';
import {
  Check,
  Clapperboard,
  Download,
  Film,
  Loader2,
  Share2,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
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
  drawHudLayer,
  exportHudVideo,
  exportHudVideoOverSource,
  paintSourceFrame,
  prepareHudScene,
  renderHudFrame,
  resolveHudVideoDimensions,
  sampleHudContrastZones,
  type HudBackground,
  type HudPasteVideoStage,
  type HudPreset,
} from '@/lib/hudVideoExporter';
import { detectHudHighlights, type HudHighlight } from '@/lib/hudHighlights';
import {
  hudContrastActive,
  recommendHudPreset,
  type HudContrastZones,
} from '@/lib/hudLayout';
import {
  HUD_MAX_TRIM_SECONDS,
  HUD_MIN_TRIM_SECONDS,
  clampHudTrimWindow,
  clampVideoTrimWindow,
  computeAutoSyncOffsetSeconds,
  elapsedToProgress,
  formatHudClock,
  formatHudTrimRange,
  hudProgressAtTrimOffset,
  resolveHudElapsedSeconds,
} from '@/lib/hudTimeline';
import { probeHudVideoFile } from '@/lib/hudVideoSource';

/** Temporary render target; cleared before a new export and on close. */
const TEMP_FILE = 'hud_sticker_export.mp4';
const DOCUMENTS_FOLDER = 'ALLMOVA';
/** Warn (but never block) above this footage size or 1080p. */
const SOURCE_WARN_BYTES = 250 * 1024 * 1024;
const SOURCE_WARN_SIDE = 1920;

type Stage = 'config' | 'rendering' | 'done' | 'error';
type SheetMode = 'video' | 'sticker';

type PickedVideo = {
  file: File;
  url: string;
  name: string;
  sizeBytes: number;
  width: number;
  height: number;
  durationSeconds: number;
  timestampMs: number | null;
  hasAudio: boolean | null;
};

type PasteInfo = {
  audioIncluded: boolean;
  pipeline: 'demux' | 'element';
  width: number;
  height: number;
};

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

  const [mode, setMode] = useState<SheetMode>('video');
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
  const [renderStage, setRenderStage] = useState<HudPasteVideoStage | null>(null);
  const [pasteInfo, setPasteInfo] = useState<PasteInfo | null>(null);

  // Tempel ke Video state.
  const [source, setSource] = useState<PickedVideo | null>(null);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [videoTrimStart, setVideoTrimStart] = useState(0);
  const [videoTrimEnd, setVideoTrimEnd] = useState(HUD_MAX_TRIM_SECONDS);
  const [gpsOffset, setGpsOffset] = useState(0);
  const [autoSyncOffset, setAutoSyncOffset] = useState(0);
  const [syncAuto, setSyncAuto] = useState(false);

  // Auto-Magic: the applied moment (chip highlight + pill) and the last
  // luminance sample of the preview, which never triggers a re-render.
  const [autoMagicNote, setAutoMagicNote] = useState<string | null>(null);
  const [autoMagicId, setAutoMagicId] = useState<string | null>(null);
  const contrastZonesRef = useRef<HudContrastZones | null>(null);
  const lastContrastSampleRef = useRef(0);

  const abortRef = useRef<AbortController | null>(null);
  const blobRef = useRef<Blob | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const videoPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const sourceUrlRef = useRef<string | null>(null);
  const sourceInputRef = useRef<HTMLInputElement | null>(null);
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

  const sourceDuration = source?.durationSeconds ?? 0;
  const videoTrim = useMemo(
    () => clampVideoTrimWindow(videoTrimStart, videoTrimEnd, sourceDuration),
    [sourceDuration, videoTrimEnd, videoTrimStart],
  );
  const videoMinWindow = Math.min(HUD_MIN_TRIM_SECONDS, sourceDuration);
  const videoStartMax = Math.max(0, sourceDuration - videoMinWindow);
  const videoSliderStep = sourceDuration >= 600 ? 5 : sourceDuration >= 120 ? 2 : 1;
  const gpsMaxOffset = Math.max(0, totalSeconds - videoTrim.durationSeconds);
  const gpsStep = totalSeconds >= 600 ? 5 : 1;
  const previewDimensions = useMemo(
    () =>
      source
        ? resolveHudVideoDimensions(source.width, source.height)
        : { width: HUD_VIDEO_WIDTH, height: HUD_VIDEO_HEIGHT },
    [source],
  );
  const sourceWarning = useMemo(() => {
    if (!source) return null;
    if (
      source.width > SOURCE_WARN_SIDE ||
      source.height > SOURCE_WARN_SIDE ||
      source.sizeBytes > SOURCE_WARN_BYTES
    ) {
      return 'Video besar atau di atas 1080p: render di HP bisa lebih lambat. Kamu tetap bisa melanjutkan.';
    }
    return null;
  }, [source]);

  // Mode 1 searches only the activity seconds covered by the footage; the
  // sticker mode scans the whole activity.
  const highlightBounds = useMemo(() => {
    if (mode !== 'video' || !source) return null;
    const minSec = gpsOffset;
    const maxSec = Math.min(totalSeconds, gpsOffset + source.durationSeconds);
    return maxSec - minSec >= HUD_MIN_TRIM_SECONDS ? { minSec, maxSec } : null;
  }, [gpsOffset, mode, source, totalSeconds]);

  const highlightResult = useMemo(
    () =>
      detectHudHighlights(scene.stats, {
        activityType: activity.activityType,
        waypoints: activity.waypoints,
        elevation: scene.elevation,
        windowBounds: highlightBounds,
      }),
    [
      activity.activityType,
      activity.waypoints,
      highlightBounds,
      scene.elevation,
      scene.stats,
    ],
  );
  const autoMagicDisabled = highlightResult.best === null || (mode === 'video' && !source);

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
      if (sourceUrlRef.current) URL.revokeObjectURL(sourceUrlRef.current);
      sourceUrlRef.current = null;
      onRenderingChange?.(false);
    };
  }, [onRenderingChange, removeTempFile]);

  // The sticker preview uses the exact same renderer as the exporter, so what
  // the rider sees on the config screen is what lands in the MP4.
  useEffect(() => {
    if (mode !== 'sticker') return;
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
  }, [background, mode, preset, scene, trim]);

  const drawVideoPreview = useCallback(() => {
    const canvas = videoPreviewRef.current;
    const video = previewVideoRef.current;
    if (!canvas || !video || !source) return;
    if (video.readyState < 2) return;

    const context = canvas.getContext('2d');
    if (!context) return;

    if (
      canvas.width !== previewDimensions.width ||
      canvas.height !== previewDimensions.height
    ) {
      canvas.width = previewDimensions.width;
      canvas.height = previewDimensions.height;
    }

    paintSourceFrame(
      context,
      video,
      previewDimensions.width,
      previewDimensions.height,
      0,
      video.videoWidth || source.width,
      video.videoHeight || source.height,
    );

    // The canvas holds the bare footage right now, so the 32×32 luminance
    // sample sees the real sky/road instead of the HUD painted on top of it.
    const now = Date.now();
    if (now - lastContrastSampleRef.current >= 400) {
      const zones = sampleHudContrastZones(canvas);
      if (zones) {
        contrastZonesRef.current = zones;
        lastContrastSampleRef.current = now;
      }
    }

    const elapsed = resolveHudElapsedSeconds(
      video.currentTime,
      videoTrim.startSec,
      gpsOffset,
      totalSeconds,
    );
    const previewProgress = elapsedToProgress(
      scene.stats,
      elapsed,
      scene.fallbackDurationSeconds,
    );

    drawHudLayer(context, scene, {
      preset,
      background: 'black',
      progress: previewProgress,
      trimDurationMs: Math.max(1, videoTrim.durationSeconds * 1000),
      width: previewDimensions.width,
      height: previewDimensions.height,
      overlay: true,
      contrast: contrastZonesRef.current,
    });
  }, [gpsOffset, preset, previewDimensions, scene, source, totalSeconds, videoTrim]);

  // Keeps the footage looping inside the trim window while the HUD follows it.
  useEffect(() => {
    if (mode !== 'video' || stage !== 'config' || !source) return;
    const video = previewVideoRef.current;
    if (!video) return;

    let raf = 0;
    const tick = () => {
      raf = window.requestAnimationFrame(tick);
      if (video.readyState < 2) return;
      const { startSec, endSec } = videoTrim;
      if (video.currentTime < startSec - 0.05 || video.currentTime >= endSec) {
        try {
          video.currentTime = startSec;
        } catch {
          // A seek can fail while the element is still loading; the next tick retries.
        }
      }
      drawVideoPreview();
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [drawVideoPreview, mode, source, stage, videoTrim]);

  useEffect(() => {
    if (mode !== 'video' || !source) return;
    const video = previewVideoRef.current;
    if (!video) return;

    const play = () => {
      try {
        video.currentTime = videoTrim.startSec;
      } catch {
        // Ignored; playback starts from the element's current frame.
      }
      void video.play?.().catch(() => undefined);
    };
    if (video.readyState >= 1) play();
    else video.addEventListener('loadedmetadata', play, { once: true });
    return () => video.removeEventListener('loadedmetadata', play);
    // Only restart when a new video arrives or the start point moves.
  }, [mode, source, videoTrim.startSec]);

  useEffect(() => {
    setGpsOffset((current) => Math.min(current, gpsMaxOffset));
  }, [gpsMaxOffset]);

  const clearAutoMagic = useCallback(() => {
    setAutoMagicNote(null);
    setAutoMagicId(null);
  }, []);

  const updateStart = useCallback(
    (value: number) => {
      clearAutoMagic();
      const start = Math.min(Math.max(0, value), startSliderMax);
      const width = Math.max(minWindow, Math.min(trim.durationSeconds, HUD_MAX_TRIM_SECONDS));
      const next = clampHudTrimWindow(start, start + width, totalSeconds);
      setTrimStart(next.startSec);
      setTrimEnd(next.endSec);
    },
    [clearAutoMagic, minWindow, startSliderMax, totalSeconds, trim.durationSeconds],
  );

  const updateEnd = useCallback(
    (value: number) => {
      clearAutoMagic();
      const end = Math.min(Math.max(minWindow, value), totalSeconds);
      const next = clampHudTrimWindow(trim.startSec, end, totalSeconds);
      setTrimStart(next.startSec);
      setTrimEnd(next.endSec);
    },
    [clearAutoMagic, minWindow, totalSeconds, trim.startSec],
  );

  const updateVideoStart = useCallback(
    (value: number) => {
      clearAutoMagic();
      const start = Math.min(Math.max(0, value), videoStartMax);
      const width = Math.max(
        videoMinWindow,
        Math.min(videoTrim.durationSeconds, HUD_MAX_TRIM_SECONDS),
      );
      const next = clampVideoTrimWindow(start, start + width, sourceDuration);
      setVideoTrimStart(next.startSec);
      setVideoTrimEnd(next.endSec);
    },
    [clearAutoMagic, sourceDuration, videoMinWindow, videoStartMax, videoTrim.durationSeconds],
  );

  const updateVideoEnd = useCallback(
    (value: number) => {
      clearAutoMagic();
      const end = Math.min(Math.max(videoMinWindow, value), sourceDuration);
      const next = clampVideoTrimWindow(videoTrim.startSec, end, sourceDuration);
      setVideoTrimStart(next.startSec);
      setVideoTrimEnd(next.endSec);
    },
    [clearAutoMagic, sourceDuration, videoMinWindow, videoTrim.startSec],
  );

  const updateGpsOffset = useCallback(
    (value: number) => {
      clearAutoMagic();
      setGpsOffset(Math.min(Math.max(0, value), gpsMaxOffset));
      setSyncAuto(false);
    },
    [clearAutoMagic, gpsMaxOffset],
  );

  /**
   * Applies one Auto-Magic moment: trim + GPS sync + the recommended preset.
   * Everything stays a normal state value afterwards, so the sliders, the sync
   * slider and the preset buttons keep working exactly as before.
   */
  const applyHighlight = useCallback(
    (highlight: HudHighlight) => {
      const nextPreset = recommendHudPreset(activity.activityType);
      setPreset(nextPreset);

      if (mode === 'video' && source) {
        const shift = highlight.startSec - gpsOffset;
        const rawStart = Math.min(Math.max(0, videoTrim.startSec + shift), videoStartMax);
        const duration = Math.min(
          Math.max(videoMinWindow, highlight.endSec - highlight.startSec),
          HUD_MAX_TRIM_SECONDS,
        );
        const nextVideo = clampVideoTrimWindow(
          rawStart,
          rawStart + duration,
          sourceDuration,
        );
        setVideoTrimStart(nextVideo.startSec);
        setVideoTrimEnd(nextVideo.endSec);
        setGpsOffset(
          Math.min(
            Math.max(0, highlight.startSec),
            Math.max(0, totalSeconds - nextVideo.durationSeconds),
          ),
        );
        setSyncAuto(false);
      } else {
        const next = clampHudTrimWindow(highlight.startSec, highlight.endSec, totalSeconds);
        setTrimStart(next.startSec);
        setTrimEnd(next.endSec);
      }

      setAutoMagicId(highlight.id);
      const detail =
        mode === 'video' && source
          ? hudContrastActive(contrastZonesRef.current)
            ? 'Kontras langit disesuaikan'
            : 'HUD menyesuaikan footage'
          : `Preset ${HUD_PRESETS[nextPreset].label}`;
      setAutoMagicNote(`✨ Auto-Magic: ${highlight.label} • ${detail}`);
    },
    [
      activity.activityType,
      gpsOffset,
      mode,
      source,
      sourceDuration,
      totalSeconds,
      videoMinWindow,
      videoStartMax,
      videoTrim.startSec,
    ],
  );

  const changeMode = useCallback(
    (next: SheetMode) => {
      clearAutoMagic();
      setMode(next);
    },
    [clearAutoMagic],
  );

  const pickVideo = useCallback(() => {
    sourceInputRef.current?.click();
  }, []);

  const handleSourceChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;

      setSourceBusy(true);
      setSourceError(null);
      try {
        const probe = await probeHudVideoFile(file);
        const url = URL.createObjectURL(file);
        if (sourceUrlRef.current) URL.revokeObjectURL(sourceUrlRef.current);
        sourceUrlRef.current = url;

        setSource({
          file,
          url,
          name: file.name,
          sizeBytes: file.size,
          width: probe.width,
          height: probe.height,
          durationSeconds: probe.durationSeconds,
          timestampMs: probe.timestampMs,
          hasAudio: probe.hasAudio,
        });
        setVideoTrimStart(0);
        setVideoTrimEnd(Math.min(HUD_MAX_TRIM_SECONDS, probe.durationSeconds));

        const activityStartMs = new Date(activity.createdAt).getTime();
        const auto = computeAutoSyncOffsetSeconds(
          probe.timestampMs ?? 0,
          Number.isFinite(activityStartMs) ? activityStartMs : 0,
          totalSeconds,
        );
        const maxStart = Math.max(
          0,
          totalSeconds - Math.min(HUD_MAX_TRIM_SECONDS, probe.durationSeconds),
        );
        const offset = Math.min(auto, maxStart);
        setAutoSyncOffset(auto);
        setGpsOffset(offset);
        setSyncAuto(auto > 0);
      } catch (cause) {
        setSource(null);
        setSourceError(describeError(cause, 'Gagal membaca video dari galeri.'));
      } finally {
        setSourceBusy(false);
      }
    },
    [activity.createdAt, totalSeconds],
  );

  const close = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    void removeTempFile();
    blobRef.current = null;
    if (sourceUrlRef.current) URL.revokeObjectURL(sourceUrlRef.current);
    sourceUrlRef.current = null;
    onClose();
  }, [onClose, removeTempFile]);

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
    if (abortRef.current) return;
    if (mode === 'video' && !source) return;
    setStage('rendering');
    setProgress(0);
    percentRef.current = 0;
    setSaved(false);
    setError(null);
    setPasteInfo(null);
    setRenderStage(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let video: FlyoverVideo | null = null;

    const onExportProgress = (value: number) => {
      const percent = Math.round(value * 100);
      if (percent <= percentRef.current && percent < 100) return;
      percentRef.current = percent;
      setProgress(value);
    };

    try {
      if (mode === 'video' && source) {
        const pasted = await exportHudVideoOverSource({
          scene,
          preset,
          trim: videoTrim,
          source: {
            file: source.file,
            width: source.width,
            height: source.height,
            durationSeconds: source.durationSeconds,
          },
          gpsStartOffsetSec: gpsOffset,
          signal: controller.signal,
          onProgress: onExportProgress,
          onStage: setRenderStage,
        });
        video = pasted.video;
        setPasteInfo({
          audioIncluded: pasted.audioIncluded,
          pipeline: pasted.pipeline,
          width: pasted.width,
          height: pasted.height,
        });
      } else {
        video = await exportHudVideo({
          scene,
          preset,
          background,
          trim,
          signal: controller.signal,
          onProgress: onExportProgress,
        });
      }

      const uri = await persistExportedVideo(video);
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
  }, [
    background,
    close,
    gpsOffset,
    mode,
    persistExportedVideo,
    preset,
    scene,
    source,
    trim,
    videoTrim,
  ]);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const save = useCallback(async () => {
    if (saved || saving || !result) return;
    setSaving(true);

    const isPaste = Boolean(pasteInfo);
    const fileName = isPaste
      ? `ALLMOVA-VIDEO-HUD-${fileTimestamp()}.mp4`
      : `ALLMOVA-HUD-${fileTimestamp()}.mp4`;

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
            onNotice(
              isPaste
                ? 'Video HUD + audio tersimpan ke Galeri perangkat'
                : 'Stiker HUD tersimpan ke Galeri perangkat',
            );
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
          onNotice(`Video tersimpan di Documents/${DOCUMENTS_FOLDER}/${fileName}.`);
        } catch (cause) {
          // Android 11+ restricts direct writes to public Documents; the share
          // sheet still lets the user save the file through the system UI.
          console.warn('Documents write failed, falling back to the share sheet', cause);
          await Share.share({
            title: 'Video HUD ALLMOVA',
            url: result.uri,
            dialogTitle: 'Simpan Video HUD',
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
      onNotice(describeError(cause, 'Gagal menyimpan video ke HP.'));
    } finally {
      setSaving(false);
    }
  }, [onNotice, pasteInfo, result, saved, saving]);

  const share = useCallback(async () => {
    if (sharing || !result) return;
    setSharing(true);

    try {
      if (Capacitor.isNativePlatform()) {
        await Share.share({
          title: 'Video HUD ALLMOVA',
          url: result.uri,
          dialogTitle: 'Bagikan Video HUD',
        });
        return;
      }

      const blob = blobRef.current;
      if (!blob) throw new Error('Berkas video tidak tersedia.');
      const file = new File([blob], `ALLMOVA-HUD-${fileTimestamp()}.mp4`, {
        type: 'video/mp4',
      });

      if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Video HUD ALLMOVA' });
      } else {
        downloadBlob(blob, file.name);
      }
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'AbortError') return;
      onNotice(describeError(cause, 'Gagal membagikan video.'));
    } finally {
      setSharing(false);
    }
  }, [onNotice, result, sharing]);

  const isPasteMode = mode === 'video';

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
                  HUD tanpa kotak • maksimal {HUD_MAX_TRIM_SECONDS} detik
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

            <div
              role="tablist"
              aria-label="Mode video HUD"
              className="mb-3 grid grid-cols-2 gap-1 rounded-2xl border border-white/10 bg-[#0D1112]/60 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'video'}
                onClick={() => changeMode('video')}
                className={`flex items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-[11px] font-bold transition active:scale-[0.98] ${
                  mode === 'video' ? 'bg-[#B9F51E] text-[#0D1112]' : 'text-slate-300'
                }`}
              >
                <Film size={14} />
                Tempel ke Video
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'sticker'}
                onClick={() => changeMode('sticker')}
                className={`flex items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-[11px] font-bold transition active:scale-[0.98] ${
                  mode === 'sticker' ? 'bg-[#B9F51E] text-[#0D1112]' : 'text-slate-300'
                }`}
              >
                <Sparkles size={14} />
                Stiker HUD
              </button>
            </div>

            {supported === false ? (
              <p className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
                {UNSUPPORTED_MESSAGE}
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {autoMagicNote && (
                  <p className="rounded-full border border-[#B9F51E]/40 bg-[#B9F51E]/10 px-3 py-1.5 text-center text-[10px] font-semibold leading-relaxed text-[#B9F51E]">
                    {autoMagicNote}
                  </p>
                )}

                {isPasteMode ? (
                  <>
                    <input
                      ref={sourceInputRef}
                      type="file"
                      accept="video/*"
                      onChange={(event) => void handleSourceChange(event)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={pickVideo}
                      disabled={sourceBusy}
                      className="flex items-center justify-center gap-2 rounded-2xl border border-[#B9F51E]/50 bg-[#B9F51E]/10 py-2.5 text-[11px] font-bold text-[#B9F51E] active:scale-[0.98] disabled:opacity-60"
                    >
                      {sourceBusy ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : (
                        <Video size={14} />
                      )}
                      {source ? 'Ganti Video' : '+ Pilih Video dari Galeri'}
                    </button>

                    {sourceError && (
                      <p className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-2.5 text-[10px] leading-relaxed text-amber-100">
                        {sourceError}
                      </p>
                    )}

                    {source ? (
                      <>
                        <video
                          ref={previewVideoRef}
                          src={source.url}
                          muted
                          playsInline
                          preload="auto"
                          className="hidden"
                        />
                        <canvas
                          ref={videoPreviewRef}
                          width={previewDimensions.width}
                          height={previewDimensions.height}
                          aria-label="Pratinjau video asli dengan HUD"
                          className="mx-auto max-h-56 w-auto max-w-full rounded-2xl border border-white/10 bg-black shadow-xl"
                        />
                        <p className="-mt-1 text-center text-[10px] tabular-nums text-slate-500">
                          {source.name} • {formatHudClock(source.durationSeconds)} •{' '}
                          {source.width}×{source.height}
                        </p>
                        {sourceWarning && (
                          <p className="rounded-2xl border border-amber-400/20 bg-amber-500/5 p-2 text-[10px] leading-relaxed text-amber-200/90">
                            {sourceWarning}
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="rounded-2xl border border-dashed border-white/15 bg-[#1E2E16]/30 p-4 text-center text-[11px] leading-relaxed text-slate-400">
                        Pilih video dari galeri untuk menempelkan HUD aktivitas ini langsung di
                        atas footage kamu. Audio asli tetap ikut.
                      </p>
                    )}
                  </>
                ) : (
                  <canvas
                    ref={previewRef}
                    width={HUD_VIDEO_WIDTH}
                    height={HUD_VIDEO_HEIGHT}
                    aria-label="Pratinjau stiker HUD"
                    className="mx-auto w-40 rounded-2xl border border-white/10 bg-black shadow-xl"
                  />
                )}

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
                          onClick={() => {
                            setPreset(value);
                            clearAutoMagic();
                          }}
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

                {!isPasteMode && (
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
                )}

                <div className="rounded-2xl border border-[#B9F51E]/30 bg-[#B9F51E]/5 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-[#B9F51E]">
                      Auto-Magic
                    </p>
                    {autoMagicNote && (
                      <button
                        type="button"
                        onClick={clearAutoMagic}
                        className="rounded-full border border-white/15 px-2 py-0.5 text-[9px] font-bold text-slate-300 active:scale-95"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      if (highlightResult.best) applyHighlight(highlightResult.best);
                    }}
                    disabled={autoMagicDisabled}
                    className="mt-2 flex w-full items-center justify-center gap-2 rounded-2xl bg-[#B9F51E] py-2.5 text-[12px] font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98] disabled:opacity-50"
                  >
                    ✨ Auto-Magic
                  </button>

                  {highlightResult.highlights.length > 0 ? (
                    <div className="mt-2 flex gap-1.5 overflow-x-auto pb-0.5">
                      {highlightResult.highlights.map((highlight) => (
                        <button
                          key={highlight.id}
                          type="button"
                          onClick={() => applyHighlight(highlight)}
                          aria-pressed={autoMagicId === highlight.id}
                          title={highlight.reason}
                          disabled={autoMagicDisabled}
                          className={`shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-bold transition active:scale-[0.98] disabled:opacity-50 ${
                            autoMagicId === highlight.id
                              ? 'border-[#B9F51E] bg-[#B9F51E] text-[#0D1112]'
                              : 'border-white/15 bg-[#1E2E16]/60 text-slate-200'
                          }`}
                        >
                          {highlight.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
                      Belum ada momen menonjol. Trim manual tetap bisa dipakai.
                    </p>
                  )}

                  {highlightResult.best && (
                    <p className="mt-1.5 text-[10px] leading-relaxed text-slate-400">
                      {highlightResult.best.reason}
                      {isPasteMode ? ' • dicari di dalam rentang video' : ''}
                    </p>
                  )}
                  {isPasteMode && !source && (
                    <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                      Pilih video dulu agar Auto-Magic menyisir rentang footage.
                    </p>
                  )}
                </div>

                {isPasteMode ? (
                  <>
                    <div className="rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                          Trim Video
                        </p>
                        <p className="text-[11px] font-bold tabular-nums text-[#B9F51E]">
                          {formatHudTrimRange(videoTrim)}
                        </p>
                      </div>

                      <label className="mt-2 block text-[10px] text-slate-400">
                        Mulai
                        <input
                          type="range"
                          min={0}
                          max={Math.max(videoSliderStep, videoStartMax)}
                          step={videoSliderStep}
                          value={videoTrim.startSec}
                          disabled={!source}
                          onChange={(event) => updateVideoStart(Number(event.target.value))}
                          className="mt-1 w-full accent-[#B9F51E] disabled:opacity-50"
                        />
                      </label>
                      <label className="mt-1 block text-[10px] text-slate-400">
                        Selesai
                        <input
                          type="range"
                          min={Math.min(videoMinWindow, sourceDuration)}
                          max={Math.max(videoMinWindow, sourceDuration)}
                          step={videoSliderStep}
                          value={videoTrim.endSec}
                          disabled={!source}
                          onChange={(event) => updateVideoEnd(Number(event.target.value))}
                          className="mt-1 w-full accent-[#B9F51E] disabled:opacity-50"
                        />
                      </label>

                      <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                        Potongan dikunci maksimal {HUD_MAX_TRIM_SECONDS} detik dan minimal{' '}
                        {Math.round(videoMinWindow || HUD_MIN_TRIM_SECONDS)} detik.
                      </p>
                    </div>

                    <div className="rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                          Cocokkan posisi waktu di aktivitas
                        </p>
                        {syncAuto && gpsOffset === autoSyncOffset && gpsOffset > 0 && (
                          <span className="rounded-full border border-[#B9F51E]/40 bg-[#B9F51E]/10 px-2 py-0.5 text-[9px] font-bold text-[#B9F51E]">
                            Auto-sync
                          </span>
                        )}
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={Math.max(gpsStep, gpsMaxOffset)}
                        step={gpsStep}
                        value={gpsOffset}
                        disabled={!source}
                        onChange={(event) => updateGpsOffset(Number(event.target.value))}
                        className="mt-2 w-full accent-[#B9F51E] disabled:opacity-50"
                      />
                      <p className="mt-1 text-[10px] tabular-nums text-slate-400">
                        Telemetri mulai di {formatHudClock(gpsOffset)} dari aktivitas
                        {source?.hasAudio === false ? ' • video tanpa audio' : ''}
                      </p>
                      <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
                        Geser untuk mencocokkan momen di video dengan angka speed, elevasi, dan
                        mini-map di preview.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => void start()}
                      disabled={!source}
                      className="flex items-center justify-center gap-2 rounded-2xl bg-[#B9F51E] hover:bg-[#A5E012] py-3 text-sm font-bold text-[#0D1112] shadow-xl transition active:scale-[0.98] disabled:opacity-50"
                    >
                      <Film size={18} />
                      Tempel HUD ke Video ({Math.round(videoTrim.durationSeconds)} dtk)
                    </button>
                  </>
                ) : (
                  <>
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
                  </>
                )}
              </div>
            )}
          </>
        )}

        {stage === 'rendering' && (
          <div className="flex flex-col items-center gap-3 py-4 text-center">
            <Loader2 size={28} className="animate-spin text-[#B9F51E]" />
            <p className="text-3xl font-black tabular-nums">{Math.round(progress * 100)}%</p>
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              {isPasteMode
                ? `${renderStage === 'preparing' ? 'Menyiapkan video' : 'Menempelkan HUD'} • ${
                    HUD_PRESETS[preset].label
                  }`
                : `Merender stiker • ${HUD_PRESETS[preset].label}`}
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
                  {pasteInfo ? 'Video HUD siap' : 'Stiker HUD siap'}
                </p>
                <p className="mt-1 text-[11px] tabular-nums text-slate-400">
                  {formatFileSize(result.size)} • {HUD_PRESETS[preset].label}
                  {pasteInfo
                    ? ` • ${pasteInfo.width}×${pasteInfo.height}`
                    : ` • ${HUD_BACKGROUNDS[background].label}`}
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

            {pasteInfo && !pasteInfo.audioIncluded && (
              <p className="mt-3 rounded-2xl border border-amber-400/25 bg-amber-500/10 p-2.5 text-center text-[10px] leading-relaxed text-amber-100">
                Audio sumber tidak didukung, video diekspor tanpa suara.
              </p>
            )}

            <p className="mt-3 rounded-2xl border border-white/10 bg-[#1E2E16]/40 p-2.5 text-center text-[10px] leading-relaxed text-slate-300">
              {pasteInfo
                ? pasteInfo.audioIncluded
                  ? 'Video sudah memuat HUD dan audio asli. Simpan ke Galeri lalu unggah ke IG Reels / WhatsApp.'
                  : 'Video sudah memuat HUD. Simpan ke Galeri lalu unggah ke IG Reels / WhatsApp.'
                : HUD_BACKGROUNDS[background].tip}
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
