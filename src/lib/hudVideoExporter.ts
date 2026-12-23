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
import {
  ALLMOVA_LIME,
  ALLMOVA_LIME_BRIGHT,
  ALLMOVA_LIME_DEEP,
  allmovaFontStack,
  drawAllmovaLogoOnCanvas,
} from './allmovaBrand';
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
  FlyoverExportAbortedError,
  FlyoverExportUnsupportedError,
  buildEncoderConfig,
  isFlyoverExportSupported,
  mergeStreamParts,
  pickSupportedH264Codec,
  throwIfAborted,
  waitForEncoderQueue,
  type FlyoverExportFps,
  type FlyoverVideo,
  type StreamPart,
} from './flyoverExporter';
import {
  clampHudTrimWindow,
  clampVideoTrimWindow,
  elapsedToProgress,
  hudProgressAtTrimOffset,
  resolveHudElapsedSeconds,
  type HudTrimWindow,
} from './hudTimeline';
import {
  HudVideoSourceError,
  openHudVideoDemuxer,
  selectAudioSamplesForWindow,
  selectVideoSamplesForWindow,
  type HudDemuxAudioTrack,
  type HudSampleInfo,
  type HudVideoDemuxer,
} from './hudVideoSource';
import {
  buildElevationProfile,
  elevationAtDistance,
  elevationRatio,
  formatSlopePercent,
  slopePercentAt,
  type ElevationProfile,
} from './hudMetrics';
import {
  HUD_LUMINANCE_SAMPLE_SIZE,
  hudContrastShadow,
  hudLayoutFor,
  hudZoneLuminance,
  resolveHudContrastZones,
  type HudContrastZones,
  type HudLayout,
  type HudZone,
} from './hudLayout';

export const HUD_VIDEO_WIDTH = 720;
export const HUD_VIDEO_HEIGHT = 1280;
export const HUD_VIDEO_FPS = 30 as FlyoverExportFps;
export const HUD_VIDEO_BITRATE = 3_500_000;
/** Bytes buffered per StreamTarget chunk before it is handed to the caller. */
const STREAM_CHUNK_BYTES = 1 << 20;

export type HudBackground = 'black' | 'green';
export type HudPreset = 'cockpit' | 'minimal';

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
  cockpit: {
    label: 'Cockpit POV',
    hint: 'Busur speed & elevasi di tepi, tengah kosong',
  },
  minimal: {
    label: 'Minimalist Bottom',
    hint: 'Metrik rapi di bawah, atas & tengah kosong',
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
  /** Altitude samples for the grade and the elevation gauge. */
  elevation: ElevationProfile | null;
  /** Full-scale speed of the left gauge, tuned per sport. */
  gaugeMaxSpeedKmh: number;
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
  /**
   * Fase 2: the HUD is painted over real footage, so every glyph gets a soft
   * shadow. The sticker export keeps crisp text on its solid background.
   */
  overlay?: boolean;
  /**
   * Fase 3: per-corner dark halo plan sampled from the footage. Only applied
   * in overlay mode, and never on the chroma-green sticker background.
   */
  contrast?: HudContrastZones | null;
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
    elevation: buildElevationProfile(route),
    gaugeMaxSpeedKmh: gaugeMaxSpeedKmh(activity.activityType),
  };
}

const GAUGE_MAX_SPEED_KMH: Record<ActivityRecord['activityType'], number> = {
  cycling: 60,
  run: 22,
  walking: 10,
  hike: 8,
};

function gaugeMaxSpeedKmh(activityType: ActivityRecord['activityType']): number {
  return GAUGE_MAX_SPEED_KMH[activityType] ?? 40;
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

/** Untravelled track / route lines. */
const TRACK_COLOR = 'rgba(255, 255, 255, 0.28)';

type HudPalette = {
  accent: string;
  text: string;
  track: string;
  /** Chroma green cannot carry lime, so the accents fall back to white. */
  keySafe: boolean;
};

function paletteFor(background: HudBackground): HudPalette {
  if (background === 'green') {
    return {
      accent: '#FFFFFF',
      text: '#FFFFFF',
      track: TRACK_COLOR,
      keySafe: true,
    };
  }
  return {
    accent: ALLMOVA_LIME,
    text: '#FFFFFF',
    track: TRACK_COLOR,
    keySafe: false,
  };
}

function degToRad(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Paints one borderless HUD frame at the output canvas size. */
export function renderHudFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  options: HudFrameOptions,
) {
  const width = options.width ?? HUD_VIDEO_WIDTH;
  const height = options.height ?? HUD_VIDEO_HEIGHT;

  context.save();
  context.fillStyle = HUD_BACKGROUNDS[options.background].color;
  context.fillRect(0, 0, width, height);
  context.restore();

  drawHudLayer(context, scene, options);
}

type HudRenderState = {
  palette: HudPalette;
  layout: HudLayout;
  progress: number;
  trimDurationMs: number;
  overlay: boolean;
  /** Per-corner halo plan; only honoured for overlay mode on black. */
  contrast: HudContrastZones | null;
};

/**
 * Paints only the borderless HUD, leaving whatever is already on the canvas
 * (a decoded camera frame, in Fase 2) visible underneath.
 *
 * Geometry comes from `hudLayoutFor`, so portrait, square and landscape clips
 * all keep their edge elements inside the safe area while the middle 60–70 %
 * stays empty.
 */
export function drawHudLayer(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  options: HudFrameOptions,
) {
  const width = options.width ?? HUD_VIDEO_WIDTH;
  const height = options.height ?? HUD_VIDEO_HEIGHT;
  const progress = clamp(finiteOrNull(options.progress) ?? 0, 0, 1);
  const palette = paletteFor(options.background);
  const snapshot = flyoverStatsAtProgress(scene.stats, progress);
  const layout = hudLayoutFor(width, height);
  const overlay = options.overlay === true;
  // Chroma green must never receive a halo: the key would keep it as a smudge.
  const contrast =
    overlay && options.background !== 'green' ? options.contrast ?? null : null;

  const state: HudRenderState = {
    palette,
    layout,
    progress,
    trimDurationMs: Math.max(1, options.trimDurationMs),
    overlay,
    contrast,
  };

  context.save();
  context.textBaseline = 'middle';
  context.textAlign = 'left';
  if (overlay) {
    context.shadowColor = 'rgba(0, 0, 0, 0.55)';
    context.shadowBlur = 6 * layout.u;
    context.shadowOffsetX = 0;
    context.shadowOffsetY = 1;
  }

  if (options.preset === 'minimal') {
    drawMinimalFrame(context, scene, snapshot, state);
  } else {
    drawCockpitFrame(context, scene, snapshot, state);
  }

  context.restore();
}

/**
 * Runs one corner's drawing with the sharp halo when that part of the footage
 * is too bright for white text. The plain soft overlay shadow stays everywhere
 * else, so the HUD never grows a card or a box.
 */
function withHudZone(
  context: CanvasRenderingContext2D,
  state: HudRenderState,
  zone: HudZone,
  draw: () => void,
) {
  const shadow =
    state.overlay && state.contrast
      ? hudContrastShadow(state.contrast[zone], state.layout.fontScale)
      : null;
  if (!shadow) {
    draw();
    return;
  }

  context.save();
  context.shadowColor = shadow.color;
  context.shadowBlur = shadow.blur;
  context.shadowOffsetX = 0;
  context.shadowOffsetY = shadow.offsetY;
  draw();
  context.restore();
}

function hudSpeedText(scene: HudScene, speedKmh: number): string {
  return scene.usesPace ? formatPace(paceSecondsPerKm(speedKmh)) : formatSpeed(speedKmh);
}

function hudSpeedUnit(scene: HudScene): string {
  return scene.usesPace ? '/KM' : 'KM/J';
}

function hudElevationValue(scene: HudScene, progress: number): number | null {
  const total = scene.elevation?.totalMeters ?? 0;
  return elevationAtDistance(scene.elevation, clamp(progress, 0, 1) * total);
}

function drawText(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  color: string,
  align: CanvasTextAlign = 'left',
  weight: number = 800,
) {
  context.font = font(size, weight);
  context.fillStyle = color;
  context.textAlign = align;
  context.fillText(text, x, y);
}

/** `value` in white with its unit in the ALLMOVA accent, aligned as a block. */
function drawValueWithUnit(
  context: CanvasRenderingContext2D,
  value: string,
  unit: string,
  x: number,
  y: number,
  valueSize: number,
  unitSize: number,
  palette: HudPalette,
  align: CanvasTextAlign = 'left',
) {
  context.font = font(valueSize, 800);
  const valueWidth = context.measureText(value).width;
  context.font = font(unitSize, 700);
  const unitWidth = unit ? context.measureText(unit).width : 0;
  const gap = unit ? Math.round(unitSize * 0.32) : 0;
  const total = valueWidth + gap + unitWidth;
  const startX = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;

  context.textAlign = 'left';
  context.font = font(valueSize, 800);
  context.fillStyle = palette.text;
  context.fillText(value, startX, y);

  if (unit) {
    context.font = font(unitSize, 700);
    context.fillStyle = palette.accent;
    context.fillText(unit, startX + valueWidth + gap, y);
  }
}

/** `JARAK 8.49 KM` on one line, no card behind it. */
function drawLabelledStat(
  context: CanvasRenderingContext2D,
  label: string,
  value: string,
  unit: string,
  x: number,
  y: number,
  palette: HudPalette,
  scale: number,
) {
  const labelSize = 18 * scale;
  const valueSize = 40 * scale;
  const unitSize = 22 * scale;

  context.font = font(labelSize, 700);
  const labelWidth = context.measureText(label).width;
  context.font = font(valueSize, 800);
  const valueWidth = context.measureText(value).width;
  context.font = font(unitSize, 700);
  const unitWidth = unit ? context.measureText(unit).width : 0;

  const labelGap = 16 * scale;
  const unitGap = unit ? Math.round(unitSize * 0.32) : 0;
  const total = labelWidth + labelGap + valueWidth + unitGap + unitWidth;
  const startX = x - total;

  context.textAlign = 'left';
  context.font = font(labelSize, 700);
  context.fillStyle = palette.accent;
  context.fillText(label, startX, y);

  const valueX = startX + labelWidth + labelGap;
  context.font = font(valueSize, 800);
  context.fillStyle = palette.text;
  context.fillText(value, valueX, y);

  if (unit) {
    context.font = font(unitSize, 700);
    context.fillStyle = palette.accent;
    context.fillText(unit, valueX + valueWidth + unitGap, y);
  }
}

/** Accent paint for a gauge: a vertical lime gradient, or white when keyed. */
function accentPaint(
  context: CanvasRenderingContext2D,
  palette: HudPalette,
  fromY: number,
  toY: number,
): string | CanvasGradient {
  if (palette.keySafe) return palette.accent;
  const gradient = context.createLinearGradient(0, fromY, 0, toY);
  gradient.addColorStop(0, ALLMOVA_LIME_BRIGHT);
  gradient.addColorStop(0.55, ALLMOVA_LIME);
  gradient.addColorStop(1, ALLMOVA_LIME_DEEP);
  return gradient;
}

type ArcSpec = {
  cx: number;
  cy: number;
  radius: number;
  start: number;
  end: number;
  anticlockwise?: boolean;
};

/** Thin arc track plus the filled portion and a head dot. */
function drawArcGauge(
  context: CanvasRenderingContext2D,
  arc: ArcSpec,
  ratio: number,
  palette: HudPalette,
) {
  const anticlockwise = arc.anticlockwise ?? false;

  context.save();
  context.lineCap = 'round';
  context.lineWidth = 9;
  context.strokeStyle = palette.track;
  context.beginPath();
  context.arc(arc.cx, arc.cy, arc.radius, arc.start, arc.end, anticlockwise);
  context.stroke();

  const value = clamp(ratio, 0, 1);
  if (value > 0.004) {
    const span = arc.end - arc.start;
    const end = arc.start + span * value;
    context.strokeStyle = accentPaint(context, palette, arc.cy - arc.radius, arc.cy + arc.radius);
    context.beginPath();
    context.arc(arc.cx, arc.cy, arc.radius, arc.start, end, anticlockwise);
    context.stroke();

    context.beginPath();
    context.arc(
      arc.cx + Math.cos(end) * arc.radius,
      arc.cy + Math.sin(end) * arc.radius,
      7,
      0,
      Math.PI * 2,
    );
    context.fillStyle = palette.keySafe ? '#FFFFFF' : ALLMOVA_LIME_BRIGHT;
    context.fill();
  }
  context.restore();
}

/** Route line on a transparent canvas: no panel, no border. */
function drawPlainMiniMap(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  palette: HudPalette,
  progress: number,
  x: number,
  y: number,
  size: number,
) {
  const route = scene.route;
  if (!route || route.coordinates.length < 2) return;

  const pad = Math.round(size * 0.06);
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const point of route.coordinates) {
    if (point[0] < minLng) minLng = point[0];
    if (point[0] > maxLng) maxLng = point[0];
    if (point[1] < minLat) minLat = point[1];
    if (point[1] > maxLat) maxLat = point[1];
  }
  const spanLng = Math.max(maxLng - minLng, 1e-9);
  const spanLat = Math.max(maxLat - minLat, 1e-9);
  const inner = size - pad * 2;
  const scale = Math.min(inner / spanLng, inner / spanLat);
  const offsetX = x + pad + (inner - spanLng * scale) / 2;
  const offsetY = y + pad + (inner - spanLat * scale) / 2;
  const project = (lng: number, lat: number) => ({
    x: offsetX + (lng - minLng) * scale,
    y: offsetY + (maxLat - lat) * scale,
  });

  const strokeRoute = (targetMeters: number) => {
    const cumulative = route.cumulative;
    let drawn = false;
    context.beginPath();
    for (let index = 0; index < route.coordinates.length; index += 1) {
      if (cumulative[index] > targetMeters) break;
      const point = project(route.coordinates[index][0], route.coordinates[index][1]);
      if (!drawn) {
        context.moveTo(point.x, point.y);
        drawn = true;
      } else {
        context.lineTo(point.x, point.y);
      }
    }
    return drawn;
  };

  context.save();
  context.lineJoin = 'round';
  context.lineCap = 'round';

  context.lineWidth = Math.max(3, Math.round(size * 0.022));
  context.strokeStyle = palette.track;
  strokeRoute(route.totalMeters);
  context.stroke();

  const target = clamp(progress, 0, 1) * route.totalMeters;
  const head = hudRoutePointAtProgress(route, progress);
  context.lineWidth = Math.max(3, Math.round(size * 0.022));
  context.strokeStyle = palette.accent;
  const drawn = strokeRoute(target);
  if (head) {
    const point = project(head.lng, head.lat);
    if (drawn) context.lineTo(point.x, point.y);
    else context.moveTo(point.x, point.y);
    context.stroke();

    context.beginPath();
    context.arc(point.x, point.y, Math.max(6, size * 0.034), 0, Math.PI * 2);
    context.fillStyle = '#FFFFFF';
    context.fill();
    context.lineWidth = Math.max(2, size * 0.014);
    context.strokeStyle = palette.accent;
    context.stroke();
  }
  context.restore();
}

/** Waypoint / Pos indicator as plain text, never a pill. */
function drawWaypointTag(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  state: HudRenderState,
  x: number,
  y: number,
  align: CanvasTextAlign,
) {
  if (scene.waypointPins.length === 0) return;
  const active = waypointOverlayAtProgress(
    scene.waypointPins,
    state.progress,
    state.trimDurationMs,
  );
  if (!active) return;

  const scale = state.layout.fontScale;
  const label = active.waypoint.name.toUpperCase();
  const baseline = y - active.frame.offsetY;

  context.save();
  context.globalAlpha = clamp(active.frame.opacity, 0, 1);
  context.font = font(24 * scale, 800);
  const textWidth = context.measureText(label).width;
  const dotGap = 18 * scale;
  const total = textWidth + dotGap;
  const startX = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;

  context.beginPath();
  context.arc(startX + 5 * scale, baseline, 5 * scale, 0, Math.PI * 2);
  context.fillStyle = state.palette.accent;
  context.fill();

  context.textAlign = 'left';
  context.fillStyle = '#FFFFFF';
  context.fillText(label, startX + dotGap, baseline);
  context.restore();
}

/** Slim ALLMOVA lockup floating on the footage — no dark pill, no border. */
function drawHudWatermark(
  context: CanvasRenderingContext2D,
  state: HudRenderState,
  align: 'left' | 'right',
  y: number,
) {
  const metrics = watermarkMetrics(state.layout.width);
  const x =
    align === 'right'
      ? state.layout.width - state.layout.margin - metrics.logoWidth * 1.15
      : state.layout.margin;
  drawAllmovaLogoOnCanvas(context, x, y, metrics.scale * 1.15, {
    variant: 'compact',
    opacity: 0.92,
    markColor: state.palette.keySafe ? '#FFFFFF' : undefined,
  });
}

/** Slim route progress line pinned to the bottom edge. */
function drawBottomProgress(context: CanvasRenderingContext2D, state: HudRenderState) {
  const { layout, palette, progress } = state;
  const y = layout.progressY;
  const x0 = layout.margin;
  const x1 = layout.width - layout.margin;

  context.save();
  context.lineCap = 'round';
  context.lineWidth = 5;
  context.strokeStyle = palette.track;
  context.beginPath();
  context.moveTo(x0, y);
  context.lineTo(x1, y);
  context.stroke();

  const width = (x1 - x0) * clamp(progress, 0, 1);
  if (width > 1) {
    context.strokeStyle = palette.accent;
    context.beginPath();
    context.moveTo(x0, y);
    context.lineTo(x0 + width, y);
    context.stroke();
  }
  context.restore();
}

/**
 * Cockpit POV: stats hug the four edges, the middle 60–70% stays empty so the
 * rider's own POV footage shows through. Landscape footage moves the mini-map
 * and the two distance stats above the bottom edge so they cannot collide with
 * the edge gauges.
 */
function drawCockpitFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  snapshot: FlyoverStatsSnapshot,
  state: HudRenderState,
) {
  const { palette, layout, progress } = state;
  const { width, height, margin, u, fontScale: fs, gaugeRadius: radius, gaugeCenterY: cy } =
    layout;
  const right = width - margin;
  const travelled = progress * (scene.elevation?.totalMeters ?? 0);
  const currentElevation = hudElevationValue(scene, progress);
  const grade = slopePercentAt(scene.elevation, travelled);
  const speedRatio = snapshot.speedKmh / Math.max(1, scene.gaugeMaxSpeedKmh);
  const elevationGauge = elevationRatio(scene.elevation, travelled);
  const topLabelY = margin + 28 * fs;
  const topValueY = margin + 78 * fs;
  const gaugeTextX = radius * 0.542;

  withHudZone(context, state, 'topLeft', () => {
    drawText(context, 'SLOPE', margin, topLabelY, 20 * fs, palette.accent);
    drawText(context, formatSlopePercent(grade), margin, topValueY, 48 * fs, palette.text);
  });

  withHudZone(context, state, 'topRight', () => {
    drawText(context, 'ELEV GAIN', right, topLabelY, 20 * fs, palette.accent, 'right');
    drawValueWithUnit(
      context,
      `+${Math.round(snapshot.elevationGainMeters)}`,
      'M',
      right,
      topValueY,
      48 * fs,
      24 * fs,
      palette,
      'right',
    );
  });

  withHudZone(context, state, 'topLeft', () => {
    drawArcGauge(
      context,
      { cx: 0, cy, radius, start: degToRad(58), end: degToRad(-58), anticlockwise: true },
      speedRatio,
      palette,
    );
    drawText(
      context,
      scene.usesPace ? 'PACE' : 'SPEED',
      gaugeTextX,
      cy - 84 * fs,
      20 * fs,
      palette.accent,
      'center',
    );
    drawText(
      context,
      hudSpeedText(scene, snapshot.speedKmh),
      gaugeTextX,
      cy - 8 * fs,
      76 * fs,
      palette.text,
      'center',
    );
    drawText(
      context,
      hudSpeedUnit(scene),
      gaugeTextX,
      cy + 56 * fs,
      26 * fs,
      palette.accent,
      'center',
    );
  });

  withHudZone(context, state, 'topRight', () => {
    drawArcGauge(
      context,
      {
        cx: width,
        cy,
        radius,
        start: degToRad(238),
        end: degToRad(122),
        anticlockwise: true,
      },
      elevationGauge,
      palette,
    );
    drawText(context, 'ELEV', width - gaugeTextX, cy - 84 * fs, 20 * fs, palette.accent, 'center');
    drawText(
      context,
      currentElevation === null ? '--' : String(Math.round(currentElevation)),
      width - gaugeTextX,
      cy - 8 * fs,
      76 * fs,
      palette.text,
      'center',
    );
    drawText(context, 'M', width - gaugeTextX, cy + 56 * fs, 26 * fs, palette.accent, 'center');
  });

  const landscape = layout.aspect === 'landscape';
  const miniSize = landscape ? Math.min(width, height) * 0.16 : 210 * u;
  const miniX = right - miniSize;
  const miniY = landscape ? layout.progressY - 10 * u - miniSize : height * 0.672;
  const statX = landscape ? miniX - 24 * u : right;
  const statY1 = landscape ? miniY + miniSize * 0.42 : height * 0.877;
  const statY2 = landscape ? miniY + miniSize * 0.85 : height * 0.919;

  withHudZone(context, state, 'bottomRight', () => {
    drawPlainMiniMap(context, scene, palette, progress, miniX, miniY, miniSize);
    drawLabelledStat(
      context,
      'JARAK',
      (snapshot.distanceMeters / 1000).toFixed(2),
      'KM',
      statX,
      statY1,
      palette,
      fs,
    );
    drawLabelledStat(
      context,
      'DURASI',
      formatMovingClock(snapshot.elapsedSeconds),
      '',
      statX,
      statY2,
      palette,
      fs,
    );
  });

  const logoHeight = watermarkMetrics(width).logoWidth * 1.15 * (64 / 300);
  const watermarkY = layout.progressY - 10 * u - logoHeight;
  const waypointY = watermarkY - 12 * u - 14 * fs;

  withHudZone(context, state, 'bottomLeft', () => {
    drawWaypointTag(context, scene, state, margin, waypointY, 'left');
    drawHudWatermark(context, state, 'left', watermarkY);
  });

  drawBottomProgress(context, state);
}

/**
 * Minimalist Bottom: the top half is untouched, every metric sits in one
 * borderless band above the safe-area edge. Landscape footage folds the four
 * metrics into a single row instead of a 2×2 grid.
 */
function drawMinimalFrame(
  context: CanvasRenderingContext2D,
  scene: HudScene,
  snapshot: FlyoverStatsSnapshot,
  state: HudRenderState,
) {
  const { palette, layout, progress } = state;
  const { width, height, margin, u, fontScale: fs } = layout;
  const currentElevation = hudElevationValue(scene, progress);
  const landscape = layout.aspect === 'landscape';
  const miniSize = landscape ? Math.min(width, height) * 0.16 : 170 * u;
  const miniY = landscape ? layout.progressY - 10 * u - miniSize : height * 0.794;

  withHudZone(context, state, 'bottomLeft', () => {
    drawPlainMiniMap(context, scene, palette, progress, margin, miniY, miniSize);
  });

  const cells = [
    {
      label: scene.usesPace ? 'PACE' : 'SPEED',
      value: hudSpeedText(scene, snapshot.speedKmh),
      unit: hudSpeedUnit(scene),
    },
    {
      label: 'ELEVASI',
      value: currentElevation === null ? '--' : String(Math.round(currentElevation)),
      unit: 'M',
    },
    {
      label: 'JARAK',
      value: (snapshot.distanceMeters / 1000).toFixed(2),
      unit: 'KM',
    },
    {
      label: 'DURASI',
      value: formatMovingClock(snapshot.elapsedSeconds),
      unit: '',
    },
  ];

  withHudZone(context, state, 'bottomRight', () => {
    if (landscape) {
      const firstColumn = margin + miniSize + 40 * u;
      const columnGap = 190 * u;
      const rowY = layout.progressY - 70 * u;
      cells.forEach((cell, index) => {
        drawMinimalCell(
          context,
          firstColumn + columnGap * index,
          rowY,
          cell.label,
          cell.value,
          cell.unit,
          palette,
          fs,
        );
      });
      return;
    }

    const col1 = margin + 220 * u;
    const col2 = margin + 430 * u;
    cells.forEach((cell, index) => {
      drawMinimalCell(
        context,
        index % 2 === 0 ? col1 : col2,
        index < 2 ? height * 0.806 : height * 0.88,
        cell.label,
        cell.value,
        cell.unit,
        palette,
        fs,
      );
    });
  });

  const logoHeight = watermarkMetrics(width).logoWidth * 1.15 * (64 / 300);
  const watermarkY = layout.progressY - 10 * u - logoHeight;
  const waypointY = landscape ? layout.progressY - 100 * u : height * 0.755;

  withHudZone(context, state, 'bottomLeft', () => {
    drawWaypointTag(context, scene, state, width / 2, waypointY, 'center');
  });
  withHudZone(context, state, 'bottomRight', () => {
    drawHudWatermark(context, state, 'right', watermarkY);
  });

  drawBottomProgress(context, state);
}

function drawMinimalCell(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  label: string,
  value: string,
  unit: string,
  palette: HudPalette,
  scale: number,
) {
  drawText(context, label, x, y, 18 * scale, palette.accent);
  drawValueWithUnit(context, value, unit, x, y + 42 * scale, 38 * scale, 20 * scale, palette, 'left');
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

/* -------------------------------------------------------------------------- */
/* Fase 2 — "Tempel ke Video": HUD over the rider's own footage + audio        */
/* -------------------------------------------------------------------------- */

/** Longest canvas side for the pasted-video export. */
export const HUD_PASTE_MAX_SIDE = 1280;
/** Audio is read in smaller windows than video: an AAC frame is ~500 bytes. */
const AUDIO_READ_BATCH_BYTES = 512 * 1024;

export type HudPasteVideoSource = {
  file: Blob;
  /** Display size of the footage (rotation already applied). */
  width: number;
  height: number;
  durationSeconds: number;
};

export type HudPasteVideoStage = 'preparing' | 'rendering';

export type HudPasteVideoResult = {
  video: FlyoverVideo;
  /** False when the source had no audio track, or its codec is not muxable. */
  audioIncluded: boolean;
  width: number;
  height: number;
  /** `demux` = WebCodecs decode; `element` = `<video>` + seek fallback. */
  pipeline: 'demux' | 'element';
};

export type ExportHudPasteVideoOptions = {
  scene: HudScene;
  preset: HudPreset;
  /** Source-video trim window; re-clamped here against the footage length. */
  trim: HudTrimWindow;
  source: HudPasteVideoSource;
  /** Activity second shown at the first kept video frame. */
  gpsStartOffsetSec: number;
  signal?: AbortSignal;
  onProgress?: (value: number) => void;
  onStage?: (stage: HudPasteVideoStage) => void;
};

/** Even-numbered export size that keeps the footage aspect and fits 1280 px. */
export function resolveHudVideoDimensions(
  width: number,
  height: number,
  maxSide: number = HUD_PASTE_MAX_SIDE,
): { width: number; height: number } {
  const safeWidth = Math.max(2, Math.round(finiteOrNull(width) ?? 0));
  const safeHeight = Math.max(2, Math.round(finiteOrNull(height) ?? 0));
  const limit = Math.max(2, Math.round(finiteOrNull(maxSide) ?? HUD_PASTE_MAX_SIDE));
  const scale = Math.min(1, limit / Math.max(safeWidth, safeHeight));
  const evenFloor = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  return {
    width: evenFloor(safeWidth * scale),
    height: evenFloor(safeHeight * scale),
  };
}

function hudPasteBitrate({ width, height }: { width: number; height: number }): number {
  const scale = (width * height) / (HUD_VIDEO_WIDTH * HUD_VIDEO_HEIGHT);
  return Math.round(clamp(HUD_VIDEO_BITRATE * scale, 2_000_000, 6_000_000));
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function videoFrameSize(frame: VideoFrame): { width: number; height: number } {
  return {
    width: Math.max(1, Math.round(frame.displayWidth || frame.codedWidth || 1)),
    height: Math.max(1, Math.round(frame.displayHeight || frame.codedHeight || 1)),
  };
}

/**
 * Samples the average luminance of the four HUD corners from a 32×32 copy of
 * the frame and returns the corners that need the dark halo. `null` means the
 * canvas could not be read, and the HUD keeps its plain soft shadow.
 */
let contrastScratch: CanvasRenderingContext2D | null = null;

function contrastScratchContext(): CanvasRenderingContext2D | null {
  if (contrastScratch) return contrastScratch;
  const size = HUD_LUMINANCE_SAMPLE_SIZE;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  contrastScratch = canvas.getContext('2d', { willReadFrequently: true });
  return contrastScratch;
}

export function sampleHudContrastZones(source: CanvasImageSource): HudContrastZones | null {
  try {
    const size = HUD_LUMINANCE_SAMPLE_SIZE;
    const scratchContext = contrastScratchContext();
    if (!scratchContext) return null;
    scratchContext.drawImage(source, 0, 0, size, size);
    const { data } = scratchContext.getImageData(0, 0, size, size);
    return resolveHudContrastZones(hudZoneLuminance(data, size, size));
  } catch {
    return null;
  }
}

/** Draws one decoded frame, letterboxed and rotated to the canvas. */
export function paintSourceFrame(
  context: CanvasRenderingContext2D,
  frame: CanvasImageSource,
  canvasWidth: number,
  canvasHeight: number,
  rotation: number,
  sourceWidth: number,
  sourceHeight: number,
) {
  context.save();
  context.fillStyle = '#000000';
  context.fillRect(0, 0, canvasWidth, canvasHeight);

  const quarterTurn = rotation === 90 || rotation === 270;
  const boxWidth = quarterTurn ? canvasHeight : canvasWidth;
  const boxHeight = quarterTurn ? canvasWidth : canvasHeight;
  const scale = Math.min(boxWidth / sourceWidth, boxHeight / sourceHeight);
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;

  context.translate(canvasWidth / 2, canvasHeight / 2);
  if (rotation) context.rotate((rotation * Math.PI) / 180);
  context.drawImage(frame, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  context.restore();
}

function seekVideoElement(video: HTMLVideoElement, timeSec: number, signal?: AbortSignal) {
  const clamped = clamp(timeSec, 0, Math.max(0, (Number.isFinite(video.duration) ? video.duration : timeSec) - 0.05));
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Gagal membaca frame video dari galeri.'));
    };
    if (signal?.aborted) {
      cleanup();
      reject(new FlyoverExportAbortedError());
      return;
    }
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    if (Math.abs(video.currentTime - clamped) < 1e-4) {
      cleanup();
      resolve();
      return;
    }
    video.currentTime = clamped;
  });
}

/** Paints the footage for a given clip offset; both pipelines share this shape. */
type HudFramePainter = {
  pipeline: 'demux' | 'element';
  draw: (context: CanvasRenderingContext2D, offsetSec: number, index: number) => Promise<void>;
  dispose: () => void;
};

function createDemuxFramePainter(
  options: ExportHudPasteVideoOptions,
  demuxer: HudVideoDemuxer,
  clip: HudTrimWindow,
  dimensions: { width: number; height: number },
): HudFramePainter {
  const { signal } = options;
  const video = demuxer.video;
  const samples = selectVideoSamplesForWindow(video.samples, clip.startSec, clip.endSec);
  if (samples.length === 0) {
    throw new HudVideoSourceError('Rentang trim tidak berisi frame video yang bisa dibaca.');
  }

  const queue: VideoFrame[] = [];
  let hold: VideoFrame | null = null;
  let decodeError: Error | null = null;
  let fedAll = false;

  const decoder = new VideoDecoder({
    output: (frame) => queue.push(frame),
    error: (cause) => {
      decodeError = cause instanceof Error ? cause : new Error(String(cause));
      fedAll = true;
    },
  });

  try {
    decoder.configure({
      codec: video.codec,
      description: video.description,
      codedWidth: video.codedWidth || dimensions.width,
      codedHeight: video.codedHeight || dimensions.height,
      optimizeForLatency: true,
    });
  } catch {
    try {
      decoder.close();
    } catch {
      // Already closed.
    }
    throw new HudVideoSourceError('Codec video tidak bisa didekode di perangkat ini.');
  }

  const feed = async () => {
    for await (const { info, data } of demuxer.readSamples(samples)) {
      if (signal?.aborted || decodeError) break;
      while (queue.length > 8) {
        if (signal?.aborted) break;
        await delayMs(4);
      }
      decoder.decode(
        new EncodedVideoChunk({
          type: info.isSync ? 'key' : 'delta',
          timestamp: Math.max(0, Math.round((info.cts / info.timescale) * 1_000_000)),
          duration: Math.max(0, Math.round((info.duration / info.timescale) * 1_000_000)),
          data,
        }),
      );
      while (decoder.decodeQueueSize > 16) {
        if (signal?.aborted || decodeError) break;
        await delayMs(1);
      }
    }
    if (!signal?.aborted && !decodeError) {
      try {
        await decoder.flush();
      } catch (cause) {
        decodeError = decodeError ?? (cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
    fedAll = true;
  };

  const feedPromise = feed().catch((cause) => {
    decodeError = decodeError ?? (cause instanceof Error ? cause : new Error(String(cause)));
    fedAll = true;
  });
  void feedPromise;

  const rotation = video.rotation;

  return {
    pipeline: 'demux',
    async draw(context, offsetSec) {
      throwIfAborted(signal);
      const targetUs = Math.round((clip.startSec + offsetSec) * 1_000_000);

      while (true) {
        throwIfAborted(signal);
        if (decodeError) throw decodeError;
        if (queue.length > 0 && queue[0].timestamp <= targetUs) {
          const frame = queue.shift() as VideoFrame;
          hold?.close();
          hold = frame;
          continue;
        }
        if (hold || fedAll) break;
        await delayMs(3);
      }

      if (hold) {
        const size = videoFrameSize(hold);
        paintSourceFrame(context, hold, dimensions.width, dimensions.height, rotation, size.width, size.height);
      }
    },
    dispose() {
      hold?.close();
      hold = null;
      for (const frame of queue) frame.close();
      queue.length = 0;
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {
        // Already closed by a decode error.
      }
    },
  };
}

async function createElementFramePainter(
  options: ExportHudPasteVideoOptions,
  clip: HudTrimWindow,
  dimensions: { width: number; height: number },
): Promise<HudFramePainter> {
  const { signal } = options;
  const url = URL.createObjectURL(options.source.file);
  const element = document.createElement('video');
  element.preload = 'auto';
  element.muted = true;
  element.playsInline = true;

  try {
    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('Format video tidak bisa dibaca untuk ekspor.'));
      };
      const cleanup = () => {
        element.removeEventListener('loadedmetadata', onLoaded);
        element.removeEventListener('error', onError);
      };
      element.addEventListener('loadedmetadata', onLoaded);
      element.addEventListener('error', onError);
      element.src = url;
      element.load();
    });
  } catch (cause) {
    URL.revokeObjectURL(url);
    throw cause;
  }

  const sourceWidth = element.videoWidth || dimensions.width;
  const sourceHeight = element.videoHeight || dimensions.height;

  return {
    pipeline: 'element',
    async draw(context, offsetSec) {
      throwIfAborted(signal);
      await seekVideoElement(element, clip.startSec + offsetSec, signal);
      paintSourceFrame(context, element, dimensions.width, dimensions.height, 0, sourceWidth, sourceHeight);
    },
    dispose() {
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    },
  };
}

type HudAudioPlan = {
  track: HudDemuxAudioTrack;
  samples: Array<{ info: HudSampleInfo; timestampUs: number; durationUs: number }>;
};

function planHudAudio(demuxer: HudVideoDemuxer, clip: HudTrimWindow): HudAudioPlan | null {
  if (!demuxer.audio) return null;
  const samples = selectAudioSamplesForWindow(demuxer.audio.samples, clip.startSec, clip.endSec);
  return samples.length > 0 ? { track: demuxer.audio, samples } : null;
}

/** Copies the source audio chunks into the muxer without re-encoding. */
async function muxHudAudio(
  muxer: Muxer<StreamTarget>,
  demuxer: HudVideoDemuxer,
  plan: HudAudioPlan,
  signal?: AbortSignal,
): Promise<boolean> {
  const decoderConfig: AudioDecoderConfig = {
    codec: plan.track.codec,
    sampleRate: plan.track.sampleRate,
    numberOfChannels: plan.track.numberOfChannels,
    ...(plan.track.description ? { description: plan.track.description } : {}),
  };

  let index = 0;
  let added = 0;
  for await (const { data } of demuxer.readSamples(
    plan.samples.map((sample) => sample.info),
    { batchBytes: AUDIO_READ_BATCH_BYTES },
  )) {
    throwIfAborted(signal);
    const timing = plan.samples[index];
    index += 1;
    if (!timing) continue;
    muxer.addAudioChunkRaw(
      data,
      'key',
      timing.timestampUs,
      timing.durationUs,
      added === 0 ? { decoderConfig } : undefined,
    );
    added += 1;
  }
  return added > 0;
}

/**
 * Renders the picked footage with the borderless HUD on top and copies the
 * source audio into the MP4 untouched.
 *
 * Primary path: `mp4box` demux → `VideoDecoder` → canvas → `VideoEncoder` →
 * `mp4-muxer` (video) + `addAudioChunkRaw` (AAC/Opus passthrough). When the
 * source container or codec is unusable, it falls back to seeking a `<video>`
 * element frame by frame; that path is silent and reports `audioIncluded:false`.
 */
export async function exportHudVideoOverSource(
  options: ExportHudPasteVideoOptions,
): Promise<HudPasteVideoResult> {
  const { scene, preset, source, signal, onProgress, onStage } = options;
  const clip = clampVideoTrimWindow(options.trim.startSec, options.trim.endSec, source.durationSeconds);
  if (clip.durationSeconds <= 0) throw new Error('Rentang trim video tidak valid.');

  const dimensions = resolveHudVideoDimensions(source.width, source.height);
  const bitrate = hudPasteBitrate(dimensions);
  const codec = await pickSupportedH264Codec(HUD_VIDEO_FPS, bitrate, dimensions);
  if (!codec) throw new FlyoverExportUnsupportedError();

  onStage?.('preparing');

  let demuxer: HudVideoDemuxer | null = null;
  let audioPlan: HudAudioPlan | null = null;
  if (typeof VideoDecoder !== 'undefined') {
    try {
      demuxer = await openHudVideoDemuxer(source.file, signal);
      const support = await VideoDecoder.isConfigSupported({
        codec: demuxer.video.codec,
        description: demuxer.video.description,
        codedWidth: demuxer.video.codedWidth || dimensions.width,
        codedHeight: demuxer.video.codedHeight || dimensions.height,
      });
      if (!support.supported) {
        demuxer.release();
        demuxer = null;
      } else {
        audioPlan = planHudAudio(demuxer, clip);
      }
    } catch (cause) {
      demuxer?.release();
      demuxer = null;
      audioPlan = null;
      // A cancelled export must not fall back to the <video> pipeline.
      if (signal?.aborted) throw new FlyoverExportAbortedError();
      void cause;
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = dimensions.width;
  canvas.height = dimensions.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Kanvas video tidak tersedia di perangkat ini.');

  const totalFrames = Math.max(1, Math.round(clip.durationSeconds * HUD_VIDEO_FPS));
  const frameDurationMicros = Math.round(1_000_000 / HUD_VIDEO_FPS);
  const trimDurationMs = clip.durationSeconds * 1000;

  // The frame painter decides whether audio survives: the <video> fallback is
  // silent, so the muxer must know the final answer before it is created.
  let painter: HudFramePainter | null = null;
  if (demuxer) {
    try {
      painter = createDemuxFramePainter(options, demuxer, clip, dimensions);
    } catch {
      painter = null;
    }
  }
  if (!painter) {
    audioPlan = null;
    demuxer?.release();
    demuxer = null;
    painter = await createElementFramePainter(options, clip, dimensions);
  }

  // One frame is painted before the loop so the auto-contrast can read the
  // real footage luminance; the loop repaints it, so nothing is skipped.
  let contrast: HudContrastZones | null = null;
  try {
    await painter.draw(context, 0, 0);
    contrast = sampleHudContrastZones(canvas);
  } catch (cause) {
    if (signal?.aborted) throw new FlyoverExportAbortedError();
    void cause;
    contrast = null;
  }

  const parts: StreamPart[] = [];
  const target = new StreamTarget({
    chunked: true,
    chunkSize: STREAM_CHUNK_BYTES,
    onData: (data, position) => {
      parts.push({ position, data });
    },
  });
  let muxer: Muxer<StreamTarget>;
  try {
    muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width: dimensions.width,
        height: dimensions.height,
        frameRate: HUD_VIDEO_FPS,
      },
      ...(audioPlan
        ? {
            audio: {
              codec: audioPlan.track.muxCodec,
              numberOfChannels: audioPlan.track.numberOfChannels,
              sampleRate: audioPlan.track.sampleRate,
            } as const,
          }
        : {}),
      fastStart: {
        expectedVideoChunks: totalFrames,
        ...(audioPlan ? { expectedAudioChunks: audioPlan.samples.length } : {}),
      },
      firstTimestampBehavior: 'offset',
    });
  } catch (cause) {
    painter.dispose();
    demuxer?.release();
    canvas.width = 0;
    canvas.height = 0;
    throw cause;
  }

  let encoderError: Error | null = null;
  let encoder: VideoEncoder;
  try {
    encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (cause) => {
        encoderError = cause instanceof Error ? cause : new Error(String(cause));
      },
    });
    encoder.configure(buildEncoderConfig(codec, HUD_VIDEO_FPS, bitrate, dimensions));
  } catch {
    painter.dispose();
    demuxer?.release();
    canvas.width = 0;
    canvas.height = 0;
    throw new FlyoverExportUnsupportedError();
  }

  let audioIncluded = false;

  try {
    if (demuxer && audioPlan) {
      audioIncluded = await muxHudAudio(muxer, demuxer, audioPlan, signal);
    }

    onStage?.('rendering');
    const videoShare = audioIncluded ? 0.95 : 1;

    for (let index = 0; index < totalFrames; index += 1) {
      throwIfAborted(signal);
      if (encoderError) throw encoderError;

      await waitForEncoderQueue(encoder, signal);

      const offsetSec = index / HUD_VIDEO_FPS;
      await painter.draw(context, offsetSec, index);

      const elapsed = resolveHudElapsedSeconds(
        clip.startSec + offsetSec,
        clip.startSec,
        options.gpsStartOffsetSec,
        scene.totalSeconds,
      );
      const progress = elapsedToProgress(scene.stats, elapsed, scene.fallbackDurationSeconds);

      drawHudLayer(context, scene, {
        preset,
        background: 'black',
        progress,
        trimDurationMs,
        width: dimensions.width,
        height: dimensions.height,
        overlay: true,
        contrast,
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

      await delayMs(0);
      onProgress?.(((index + 1) / totalFrames) * videoShare);
    }

    await encoder.flush();
    throwIfAborted(signal);
    if (encoderError) throw encoderError;

    muxer.finalize();

    const chunks = mergeStreamParts(parts);
    parts.length = 0;
    const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);

    return {
      video: {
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
      },
      audioIncluded,
      width: dimensions.width,
      height: dimensions.height,
      pipeline: painter.pipeline,
    };
  } finally {
    painter.dispose();
    demuxer?.release();
    canvas.width = 0;
    canvas.height = 0;
    if (encoder.state !== 'closed') encoder.close();
  }
}

