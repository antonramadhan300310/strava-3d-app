/**
 * HUD sticker video exporter (Fase 1).
 *
 * Renders a transparent-look overlay clip — solid black or chroma-key green —
 * that the rider drops on top of their own footage in CapCut / VN / Instagram.
 * The WebCodecs + `mp4-muxer` pipeline is the same one `flyoverExporter.ts`
 * uses for the 3D flyover, so a device that can export the flyover can export
 * this sticker too.
 *
 * The canvas is authored in a 720×1280 design space at 30 fps and always
 * trimmed to `HUD_MAX_TRIM_SECONDS` or less.
 */

import { Muxer, StreamTarget } from 'mp4-muxer';
import { allmovaFontStack, drawAllmovaLogoOnCanvas } from './allmovaBrand';
import { watermarkMetrics } from './shareCard';
import type { ActivityRecord } from './activity';
import { averageSpeedKmh, formatPace, formatSpeed, paceSecondsPerKm } from './metrics';
import {
  buildFlyoverTrackStats,
  flyoverStatsAtProgress,
  type FlyoverStatsSnapshot,
  type FlyoverTrackStats,
} from './flyoverStats';
import { buildMilestoneRoute, type MilestoneRoute } from './routeMilestones';
import {
  buildWaypointPins,
  waypointOverlayAtProgress,
  type WaypointPin,
} from './hikeWaypoints';
import {
  FlyoverExportUnsupportedError,
  buildEncoderConfig,
  isFlyoverExportSupported,
  mergeStreamParts,
  pickSupportedH264Codec,
  roundedRect,
  throwIfAborted,
  truncateText,
  waitForEncoderQueue,
  type FlyoverExportFps,
  type FlyoverVideo,
  type StreamPart,
} from './flyoverExporter';
import {
  clampHudTrimWindow,
  hudProgressAtTrimOffset,
  type HudTrimWindow,
} from './hudTimeline';

export const HUD_VIDEO_WIDTH = 720;
export const HUD_VIDEO_HEIGHT = 1280;
export const HUD_VIDEO_FPS = 30 as FlyoverExportFps;
export const HUD_VIDEO_BITRATE = 3_500_000;
/** Bytes buffered per StreamTarget chunk before it is handed to the caller. */
const STREAM_CHUNK_BYTES = 1 << 20;

export type HudBackground = 'black' | 'green';
export type HudPreset = 'speed' | 'minimap';

export type HudBackgroundMeta = {
  label: string;
  hint: string;
  color: string;
  tip: string;
};

export const HUD_BACKGROUNDS: Record<HudBackground, HudBackgroundMeta> = {
  black: {
    label: 'Hitam Pekat',
    hint: 'Rekomendasi CapCut',
    color: '#000000',
    tip: 'Tips CapCut/VN: Tambahkan sebagai Overlay → Campuran (Blend) → Saring (Screen).',
  },
  green: {
    label: 'Green Screen',
    hint: 'Chroma Key',
    color: '#00FF00',
    tip: 'Tips CapCut/VN: Tambahkan sebagai Overlay → Memotong → Kunci Kroma (Chroma Key).',
  },
};

export type HudPresetMeta = {
  label: string;
  hint: string;
};

export const HUD_PRESETS: Record<HudPreset, HudPresetMeta> = {
  speed: {
    label: 'Speed / Pace',
    hint: 'Angka besar + jarak, durasi, elevasi',
  },
  minimap: {
    label: 'Mini-Map & Pos',
    hint: 'Peta mini, profil elevasi, pop-up pos',
  },
};

/** Everything the renderer needs, computed once per clip. */
export type HudScene = {
  title: string;
  badge: string;
  date: string;
  usesPace: boolean;
  stats: FlyoverTrackStats;
  /** Total activity seconds, used to normalise the trim window. */
  totalSeconds: number;
  fallbackDurationSeconds: number;
  route: MilestoneRoute | null;
  waypointPins: WaypointPin[];
};

export type HudFrameOptions = {
  preset: HudPreset;
  background: HudBackground;
  /** Route progress (0 → 1) at this frame. */
  progress: number;
  /** Clip length in ms; drives the waypoint pop-up window. */
  trimDurationMs: number;
  width?: number;
  height?: number;
};

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Prepares the cumulative table, route geometry and waypoint pins for a clip. */
export function prepareHudScene(activity: ActivityRecord): HudScene {
  const fallbackDurationSeconds = Math.max(0, finiteOrNull(activity.durationSeconds) ?? 0);
  const stats = buildFlyoverTrackStats(activity.coordinates, {
    fallbackDurationSeconds,
    fallbackAverageSpeedKmh: averageSpeedKmh(
      activity.distanceMeters,
      activity.durationSeconds,
    ),
  });
  const route = buildMilestoneRoute(activity.coordinates);
  const waypoints = activity.waypoints ?? [];

  return {
    title: activity.title,
    badge: activity.activityType.toUpperCase(),
    date: formatHudDate(activity.createdAt),
    usesPace: activity.activityType !== 'cycling',
    stats,
    totalSeconds: stats.totalDurationSeconds > 0 ? stats.totalDurationSeconds : fallbackDurationSeconds,
    fallbackDurationSeconds,
    route,
    waypointPins: route ? buildWaypointPins(waypoints, route) : [],
  };
}

function formatHudDate(iso: string): string {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });
}

/** Interpolated `[lng, lat]` at a 0–1 route progress, or null without a route. */
export function hudRoutePointAtProgress(
  route: MilestoneRoute | null,
  progress: number,
): { lng: number; lat: number } | null {
  if (!route || route.coordinates.length === 0) return null;
  if (route.coordinates.length === 1) {
    const [lng, lat] = route.coordinates[0];
    return { lng, lat };
  }

  const target = clamp(progress, 0, 1) * route.totalMeters;
  const cumulative = route.cumulative;

  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cumulative[mid] <= target) low = mid;
    else high = mid - 1;
  }

  const next = Math.min(cumulative.length - 1, low + 1);
  const span = cumulative[next] - cumulative[low];
  const t = span > 0 ? (target - cumulative[low]) / span : 0;
  const a = route.coordinates[low];
  const b = route.coordinates[next];
  return { lng: a[0] + (b[0] - a[0]) * t, lat: a[1] + (b[1] - a[1]) * t };
}

function font(size: number, weight: number | string = 600): string {
  return `${weight} ${size}px ${allmovaFontStack()}`;
}

/** `MM:SS` for clips under an hour, `H:MM:SS` above. */
function formatMovingClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(finiteOrNull(totalSeconds) ?? 0));
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mmss = [minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
  return safe >= 3600 ? `${Math.floor(safe / 3600)}:${mmss}` : mmss;
}

type HudPalette = { accent: string; text: string; muted: string; panel: string; panelBorder: string };

function paletteFor(background: HudBackground): HudPalette {
  // Lime sits too close to chroma green, so the green screen keeps a pure white
  // accent and lets the dark watermark pill carry the brand.
  return background === 'green'
    ? {
        accent: '#FFFFFF',
        text: '#FFFFFF',
        muted: 'rgba(255,255,255,0.82)',
        panel: 'rgba(0,0,0,0.16)',
        panelBorder: 'rgba(255,255,255,0.55)',
      }
    : {
        accent: '#B9F51E',
        text: '#FFFFFF',
        muted: 'rgba(203,213,225,0.9)',
        panel: 'rgba(255,255,255,0.06)',
        panelBorder: 'rgba(255,255,255,0.16)',
      };
}

/** Paints one HUD frame at the 720×1280 design space. */
export function renderHudFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  options: HudFrameOptions,
) {
  const width = options.width ?? HUD_VIDEO_WIDTH;
  const height = options.height ?? HUD_VIDEO_HEIGHT;
  const progress = clamp(finiteOrNull(options.progress) ?? 0, 0, 1);
  const palette = paletteFor(options.background);
  const snapshot = flyoverStatsAtProgress(scene.stats, progress);

  context.save();
  context.fillStyle = HUD_BACKGROUNDS[options.background].color;
  context.fillRect(0, 0, width, height);

  const scale = Math.min(width / HUD_VIDEO_WIDTH, height / HUD_VIDEO_HEIGHT);
  context.scale(scale, scale);
  context.textBaseline = 'middle';
  context.textAlign = 'left';

  if (options.preset === 'minimap') {
    drawMiniMapFrame(context, scene, snapshot, palette, progress);
  } else {
    drawSpeedFrame(context, scene, snapshot, palette, progress);
  }

  drawProgressBar(context, palette, progress);
  drawHudWatermark(context, options.background);
  drawWaypointPopup(
    context,
    scene,
    palette,
    progress,
    Math.max(1, options.trimDurationMs),
  );

  context.restore();
}

/** Large live speed/pace number with three supporting metrics. */
function drawSpeedFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  snapshot: FlyoverStatsSnapshot,
  palette: HudPalette,
  progress: number,
) {
  const { accent, text, muted } = palette;
  const centerX = HUD_VIDEO_WIDTH / 2;
  const label = scene.usesPace ? 'PACE' : 'KECEPATAN';
  const unit = scene.usesPace ? '/km' : 'km/j';
  const value = scene.usesPace
    ? formatPace(paceSecondsPerKm(snapshot.speedKmh))
    : formatSpeed(snapshot.speedKmh);

  context.textAlign = 'center';

  context.font = font(26, 800);
  context.fillStyle = accent;
  context.fillText(scene.badge, centerX, 232);

  context.font = font(28, 700);
  context.fillStyle = muted;
  context.fillText(truncateText(context, scene.title, HUD_VIDEO_WIDTH - 120), centerX, 284);

  context.font = font(26, 700);
  context.fillStyle = muted;
  context.fillText(label, centerX, 432);

  context.font = font(196, 800);
  context.fillStyle = text;
  context.fillText(value, centerX, 540);

  context.font = font(40, 700);
  context.fillStyle = accent;
  context.fillText(unit, centerX, 648);

  drawMetricCells(context, palette, 760, [
    { label: 'JARAK', value: `${(snapshot.distanceMeters / 1000).toFixed(2)} km` },
    { label: 'DURASI', value: formatMovingClock(snapshot.elapsedSeconds) },
    { label: 'ELEVASI', value: `${Math.round(snapshot.elevationGainMeters)} m` },
  ]);

  context.textAlign = 'center';
  context.font = font(20, 600);
  context.fillStyle = muted;
  context.fillText(`${Math.round(progress * 100)}% perjalanan`, centerX, 962);
}

/** Mini-map + elevation profile with the moving head. */
function drawMiniMapFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  snapshot: FlyoverStatsSnapshot,
  palette: HudPalette,
  progress: number,
) {
  const { accent, text, muted } = palette;
  const centerX = HUD_VIDEO_WIDTH / 2;

  context.textAlign = 'center';
  context.font = font(26, 800);
  context.fillStyle = accent;
  context.fillText(scene.badge, centerX, 168);

  context.font = font(30, 700);
  context.fillStyle = text;
  context.fillText(truncateText(context, scene.title, HUD_VIDEO_WIDTH - 120), centerX, 216);

  drawMiniMapPanel(context, scene, palette, progress, 72, 268, 576, 400);
  drawElevationPanel(context, scene, palette, progress, 72, 700, 576, 150);

  drawMetricCells(context, palette, 910, [
    { label: 'JARAK', value: `${(snapshot.distanceMeters / 1000).toFixed(2)} km` },
    { label: 'DURASI', value: formatMovingClock(snapshot.elapsedSeconds) },
    { label: 'ELEVASI', value: `${Math.round(snapshot.elevationGainMeters)} m` },
    {
      label: scene.usesPace ? 'PACE' : 'SPEED',
      value: scene.usesPace
        ? `${formatPace(paceSecondsPerKm(snapshot.speedKmh))}/km`
        : `${formatSpeed(snapshot.speedKmh)} km/j`,
    },
  ]);
}

function drawMiniMapPanel(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  palette: HudPalette,
  progress: number,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  context.save();
  roundedRect(context, x, y, width, height, 32);
  context.fillStyle = palette.panel;
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = palette.panelBorder;
  context.stroke();
  context.restore();

  const route = scene.route;
  if (!route) return;

  const pad = 34;
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lng, lat] of route.coordinates) {
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  const spanLng = Math.max(maxLng - minLng, 1e-9);
  const spanLat = Math.max(maxLat - minLat, 1e-9);
  const innerWidth = width - pad * 2;
  const innerHeight = height - pad * 2;
  const fit = Math.min(innerWidth / spanLng, innerHeight / spanLat);
  const offsetX = x + pad + (innerWidth - spanLng * fit) / 2;
  const offsetY = y + pad + (innerHeight - spanLat * fit) / 2;
  const project = (lng: number, lat: number) => ({
    x: offsetX + (lng - minLng) * fit,
    y: offsetY + (maxLat - lat) * fit,
  });

  context.save();
  context.beginPath();
  route.coordinates.forEach(([lng, lat], index) => {
    const point = project(lng, lat);
    if (index === 0) context.moveTo(point.x, point.y);
    else context.lineTo(point.x, point.y);
  });
  context.lineWidth = 10;
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.strokeStyle = 'rgba(13,17,18,0.55)';
  context.stroke();
  context.lineWidth = 5;
  context.strokeStyle = palette.accent;
  context.stroke();

  const head = hudRoutePointAtProgress(route, progress);
  if (head) {
    const point = project(head.lng, head.lat);
    context.beginPath();
    context.arc(point.x, point.y, 17, 0, Math.PI * 2);
    context.fillStyle = 'rgba(255,255,255,0.32)';
    context.fill();
    context.beginPath();
    context.arc(point.x, point.y, 10, 0, Math.PI * 2);
    context.fillStyle = '#FFFFFF';
    context.fill();
    context.lineWidth = 4;
    context.strokeStyle = palette.accent;
    context.stroke();
  }
  context.restore();
}

function drawElevationPanel(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  palette: HudPalette,
  progress: number,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  context.save();
  roundedRect(context, x, y, width, height, 24);
  context.fillStyle = palette.panel;
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = palette.panelBorder;
  context.stroke();
  context.restore();

  const route = scene.route;
  if (!route) return;

  const elevations = route.coordinates
    .map((point) => point[2])
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (elevations.length < 2) return;

  const pad = 22;
  const min = Math.min(...elevations);
  const max = Math.max(...elevations);
  const span = Math.max(max - min, 1);
  const innerWidth = width - pad * 2;
  const innerHeight = height - pad * 2;
  const stepX = innerWidth / (elevations.length - 1);

  context.save();
  context.beginPath();
  elevations.forEach((value, index) => {
    const pointX = x + pad + index * stepX;
    const pointY = y + pad + innerHeight - ((value - min) / span) * innerHeight;
    if (index === 0) context.moveTo(pointX, pointY);
    else context.lineTo(pointX, pointY);
  });
  context.lineWidth = 4;
  context.lineJoin = 'round';
  context.strokeStyle = palette.accent;
  context.stroke();

  const headIndex = Math.round(clamp(progress, 0, 1) * (elevations.length - 1));
  const headX = x + pad + headIndex * stepX;
  const headY = y + pad + innerHeight - ((elevations[headIndex] - min) / span) * innerHeight;
  context.beginPath();
  context.arc(headX, headY, 8, 0, Math.PI * 2);
  context.fillStyle = '#FFFFFF';
  context.fill();
  context.restore();
}

function drawMetricCells(
  context: CanvasRenderingContext2D,
  palette: HudPalette,
  top: number,
  cells: Array<{ label: string; value: string }>,
) {
  const cardX = 48;
  const cardWidth = HUD_VIDEO_WIDTH - cardX * 2;
  const cardHeight = 128;

  context.save();
  roundedRect(context, cardX, top, cardWidth, cardHeight, 28);
  context.fillStyle = palette.panel;
  context.fill();
  context.lineWidth = 2;
  context.strokeStyle = palette.panelBorder;
  context.stroke();
  context.restore();

  const cellWidth = cardWidth / cells.length;
  cells.forEach((cell, index) => {
    const centerX = cardX + cellWidth * index + cellWidth / 2;
    context.textAlign = 'center';

    context.font = font(20, 600);
    context.fillStyle = palette.muted;
    context.fillText(cell.label, centerX, top + 42);

    context.font = font(32, 800);
    context.fillStyle = palette.text;
    context.fillText(truncateText(context, cell.value, cellWidth - 16), centerX, top + 88);

    if (index > 0) {
      context.beginPath();
      context.moveTo(cardX + cellWidth * index, top + 30);
      context.lineTo(cardX + cellWidth * index, top + cardHeight - 30);
      context.lineWidth = 2;
      context.strokeStyle = palette.panelBorder;
      context.stroke();
    }
  });
}

function drawProgressBar(
  context: CanvasRenderingContext2D,
  palette: HudPalette,
  progress: number,
) {
  const barX = 72;
  const barY = 1150;
  const barWidth = HUD_VIDEO_WIDTH - barX * 2;
  const barHeight = 14;

  context.save();
  roundedRect(context, barX, barY, barWidth, barHeight, barHeight / 2);
  context.fillStyle = palette.panel;
  context.fill();

  const fillWidth = Math.max(barHeight, barWidth * clamp(progress, 0, 1));
  roundedRect(context, barX, barY, fillWidth, barHeight, barHeight / 2);
  context.fillStyle = palette.accent;
  context.fill();
  context.restore();
}

/** Slim ALLMOVA lockup on a dark pill so it survives the chroma key. */
function drawHudWatermark(context: CanvasRenderingContext2D, background: HudBackground) {
  const { logoWidth, logoHeight, scale, margin } = watermarkMetrics(HUD_VIDEO_WIDTH);
  const logoX = HUD_VIDEO_WIDTH - logoWidth - margin;
  const logoY = HUD_VIDEO_HEIGHT - logoHeight - 74;
  const padX = Math.round(logoHeight * 0.42);
  const padY = Math.round(logoHeight * 0.28);

  context.save();
  roundedRect(
    context,
    logoX - padX,
    logoY - padY,
    logoWidth + padX * 2,
    logoHeight + padY * 2,
    (logoHeight + padY * 2) / 2,
  );
  context.fillStyle = 'rgba(12, 14, 18, 0.82)';
  context.fill();
  context.lineWidth = Math.max(1, Math.round(scale * 1.5));
  context.strokeStyle = background === 'green' ? 'rgba(255,255,255,0.5)' : 'rgba(255,255,255,0.14)';
  context.stroke();
  context.restore();

  drawAllmovaLogoOnCanvas(context, logoX, logoY, scale, {
    variant: 'compact',
    opacity: 0.96,
  });
}

function drawWaypointPopup(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  palette: HudPalette,
  progress: number,
  trimDurationMs: number,
) {
  if (scene.waypointPins.length === 0) return;
  const active = waypointOverlayAtProgress(scene.waypointPins, progress, trimDurationMs);
  if (!active) return;

  const pillHeight = 66;
  const pillWidth = Math.max(220, measureWaypointLabel(context, active.waypoint.name) + 56);
  const centerX = HUD_VIDEO_WIDTH / 2;
  const pillY = 1060 - active.frame.offsetY;

  context.save();
  context.globalAlpha = clamp(active.frame.opacity, 0, 1);
  roundedRect(context, centerX - pillWidth / 2, pillY, pillWidth, pillHeight, pillHeight / 2);
  context.fillStyle = 'rgba(12, 14, 18, 0.88)';
  context.fill();
  context.lineWidth = 2.5;
  context.strokeStyle = palette.accent;
  context.stroke();

  context.textAlign = 'center';
  context.font = font(26, 800);
  context.fillStyle = '#FFFFFF';
  context.fillText(
    truncateText(context, active.waypoint.name, pillWidth - 40),
    centerX,
    pillY + pillHeight / 2,
  );
  context.restore();
}

function measureWaypointLabel(context: CanvasRenderingContext2D, label: string): number {
  const previous = context.font;
  context.font = font(26, 800);
  const width = context.measureText(label).width;
  context.font = previous;
  return width;
}

export type ExportHudVideoOptions = {
  scene: HudScene;
  preset: HudPreset;
  background: HudBackground;
  /** Already clamped by `clampHudTrimWindow`; re-clamped here for safety. */
  trim: HudTrimWindow;
  signal?: AbortSignal;
  onProgress?: (value: number) => void;
};

/**
 * Renders the trimmed HUD sticker frame-by-frame and muxes it into an MP4.
 * Runs entirely on-device; no network and no map capture, so it also works
 * while the 3D flyover is paused.
 */
export async function exportHudVideo({
  scene,
  preset,
  background,
  trim,
  signal,
  onProgress,
}: ExportHudVideoOptions): Promise<FlyoverVideo> {
  const clip = clampHudTrimWindow(trim.startSec, trim.endSec, scene.totalSeconds);
  if (clip.durationSeconds <= 0) throw new Error('Rentang trim stiker tidak valid.');

  const dimensions = { width: HUD_VIDEO_WIDTH, height: HUD_VIDEO_HEIGHT };
  const codec = await pickSupportedH264Codec(HUD_VIDEO_FPS, HUD_VIDEO_BITRATE, dimensions);
  if (!codec) throw new FlyoverExportUnsupportedError();

  const canvas = document.createElement('canvas');
  canvas.width = dimensions.width;
  canvas.height = dimensions.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Kanvas video tidak tersedia di perangkat ini.');

  const totalFrames = Math.max(1, Math.round(clip.durationSeconds * HUD_VIDEO_FPS));
  const frameDurationMicros = Math.round(1_000_000 / HUD_VIDEO_FPS);
  const trimDurationMs = clip.durationSeconds * 1000;

  const parts: StreamPart[] = [];
  const target = new StreamTarget({
    chunked: true,
    chunkSize: STREAM_CHUNK_BYTES,
    onData: (data, position) => {
      parts.push({ position, data });
    },
  });
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: dimensions.width,
      height: dimensions.height,
      frameRate: HUD_VIDEO_FPS,
    },
    fastStart: { expectedVideoChunks: totalFrames },
  });

  let encoderError: Error | null = null;
  let encoder: VideoEncoder;
  try {
    encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (error) => {
        encoderError = error instanceof Error ? error : new Error(String(error));
      },
    });
    encoder.configure(
      buildEncoderConfig(codec, HUD_VIDEO_FPS, HUD_VIDEO_BITRATE, dimensions),
    );
  } catch {
    throw new FlyoverExportUnsupportedError();
  }

  try {
    for (let index = 0; index < totalFrames; index += 1) {
      throwIfAborted(signal);
      if (encoderError) throw encoderError;

      await waitForEncoderQueue(encoder, signal);

      const offsetSec =
        totalFrames > 1 ? (index / (totalFrames - 1)) * clip.durationSeconds : 0;
      const progress = hudProgressAtTrimOffset(
        scene.stats,
        clip,
        offsetSec,
        scene.fallbackDurationSeconds,
      );

      renderHudFrame(context, scene, {
        preset,
        background,
        progress,
        trimDurationMs,
        width: dimensions.width,
        height: dimensions.height,
      });

      let videoFrame: VideoFrame | null = null;
      try {
        videoFrame = new VideoFrame(canvas, {
          timestamp: Math.round(index * frameDurationMicros),
          duration: frameDurationMicros,
        });
        encoder.encode(videoFrame, { keyFrame: index % HUD_VIDEO_FPS === 0 });
      } finally {
        videoFrame?.close();
      }

      await new Promise((resolve) => setTimeout(resolve, 0));
      onProgress?.((index + 1) / totalFrames);
    }

    await encoder.flush();
    throwIfAborted(signal);
    if (encoderError) throw encoderError;

    muxer.finalize();

    const chunks = mergeStreamParts(parts);
    parts.length = 0;
    const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);

    return {
      size,
      chunks,
      toBlob: () => {
        const blob = new Blob(chunks as unknown as BlobPart[], { type: 'video/mp4' });
        chunks.length = 0;
        return blob;
      },
      dispose: () => {
        chunks.length = 0;
      },
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    if (encoder.state !== 'closed') encoder.close();
  }
}

export function isHudVideoSupported(): boolean {
  return isFlyoverExportSupported();
}

