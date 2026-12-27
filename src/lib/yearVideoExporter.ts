/**
 * "Video Rekap Tahunan" renderer + 9:16 MP4 exporter.
 *
 * Two cinematic templates share the same pure plan (`yearVideoPlan.ts`) and the
 * same WebCodecs + `mp4-muxer` pipeline the HUD / flyover exporters use:
 *
 *  - `route-grid` (12 s): liquid year fill, running total KM and the rider's own
 *    GPS mini-routes filling the top and bottom bands, then the year's stats.
 *  - `editorial-journey` (12–60 s, scaled to the route count): every route drawn
 *    chronologically on top of the previous ones while a glowing 3D thread weaves
 *    through them, cinematic slow-motion around milestone routes, cumulative
 *    counters and milestone titles, closing on a zoom-out with the longest route
 *    lit up.
 *
 * `renderYearVideoFrame` paints one frame from a 0 → 1 progress value, so the
 * live preview in `YearInSportVideoSheet` and the exported MP4 cannot drift.
 */

import { Muxer, StreamTarget } from 'mp4-muxer';
import { allmovaFontStack, drawAllmovaLogoOnCanvas } from './allmovaBrand';
import { watermarkMetrics } from './shareCard';
import {
  FlyoverExportAbortedError,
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
  HudVideoSourceError,
  openHudVideoDemuxer,
  selectAudioSamplesForWindow,
  selectVideoSamplesForWindow,
  type HudDemuxAudioTrack,
  type HudVideoDemuxer,
} from './hudVideoSource';
import {
  EDITORIAL_GATHER_END,
  buildEditorialFrames,
  computeEditorialDurationSec,
  editorialSlotCursor,
  formatYearVideoKm,
  interpolateYearVideoCumulative,
  selectYearVideoGridRoutes,
  yearVideoRouteAtProgress,
  type YearVideoEditorialFrame,
  type YearVideoMilestone,
  type YearVideoPlan,
  type YearVideoPoint,
  type YearVideoRoute,
} from './yearVideoPlan';

export const YEAR_VIDEO_WIDTH = 720;
export const YEAR_VIDEO_HEIGHT = 1280;
export const YEAR_VIDEO_FPS = 30 as FlyoverExportFps;
export const YEAR_VIDEO_BITRATE = 3_500_000;
/** Bytes buffered per StreamTarget chunk before it is handed to the caller. */
const STREAM_CHUNK_BYTES = 1 << 20;

/** Reference design space the geometry below is authored in. */
const DESIGN_WIDTH = 720;
const DESIGN_HEIGHT = 1280;

export type YearVideoTemplate = 'route-grid' | 'editorial-journey';
export type YearVideoAccent = 'lime' | 'sunset' | 'white';
export type YearVideoTheme = 'cream' | 'dark';
export type YearVideoBackground = 'video' | 'photo' | 'dark';

export const YEAR_VIDEO_DURATIONS: Record<YearVideoTemplate, number> = {
  'route-grid': 12,
  'editorial-journey': 15,
};

/**
 * Clip length for a template. Route Grid stays a tight 12 s; Editorial Journey
 * stretches with the year (≈0.85 s per route + a 4 s finale, 12–60 s).
 */
export function resolveYearVideoDuration(
  template: YearVideoTemplate,
  routeCount: number,
): number {
  return template === 'editorial-journey'
    ? computeEditorialDurationSec(routeCount)
    : YEAR_VIDEO_DURATIONS['route-grid'];
}

export type YearVideoTemplateMeta = { label: string; hint: string };

export const YEAR_VIDEO_TEMPLATES: Record<YearVideoTemplate, YearVideoTemplateMeta> = {
  'route-grid': {
    label: 'Route Grid',
    hint: 'Tahun liquid, KM berjalan, grid rute GPS',
  },
  'editorial-journey': {
    label: 'Editorial Journey',
    hint: 'Benang merah 3D meliuk + slow-mo, durasi adaptif',
  },
};

export type YearVideoAccentMeta = { label: string; color: string; glow: string };

export const YEAR_VIDEO_ACCENTS: Record<YearVideoAccent, YearVideoAccentMeta> = {
  lime: { label: 'ALLMOVA Lime', color: '#A3E635', glow: 'rgba(163,230,53,0.55)' },
  sunset: { label: 'Sunset Orange', color: '#FF4D00', glow: 'rgba(255,77,0,0.55)' },
  white: { label: 'Putih', color: '#FFFFFF', glow: 'rgba(255,255,255,0.5)' },
};

export type YearVideoThemeMeta = {
  label: string;
  background: string;
  backgroundDeep: string;
  text: string;
  muted: string;
  line: string;
};

export const YEAR_VIDEO_THEMES: Record<YearVideoTheme, YearVideoThemeMeta> = {
  cream: {
    label: 'Editorial Cream',
    background: '#F5F0E6',
    backgroundDeep: '#E9E1D2',
    text: '#1C1917',
    muted: 'rgba(28,25,23,0.55)',
    line: '#D92B1B',
  },
  dark: {
    label: 'ALLMOVA Dark',
    background: '#0B0F0E',
    backgroundDeep: '#111A16',
    text: '#FFFFFF',
    muted: 'rgba(255,255,255,0.6)',
    line: '#A3E635',
  },
};

export type YearVideoBackgroundMeta = { label: string; hint: string };

export const YEAR_VIDEO_BACKGROUNDS: Record<YearVideoBackground, YearVideoBackgroundMeta> = {
  video: { label: 'Video Galeri', hint: 'Audio asli ikut bila didukung' },
  photo: { label: 'Foto Galeri', hint: 'Gambar latar dari galeri' },
  dark: { label: 'Latar Gelap', hint: 'Gradien gelap ALLMOVA' },
};

/** Everything one frame needs; `media` is the preview's photo/video element. */
export type YearVideoRenderConfig = {
  template: YearVideoTemplate;
  accent: YearVideoAccent;
  theme: YearVideoTheme;
  background: YearVideoBackground;
  plan: YearVideoPlan;
  /** Photo or current video frame painted behind the Route Grid template. */
  media?: CanvasImageSource | null;
};

/* -------------------------------------------------------------------------- */
/* Small canvas primitives                                                    */
/* -------------------------------------------------------------------------- */

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function lerp(from: number, to: number, amount: number): number {
  return from + (to - from) * amount;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge1 <= edge0) return value >= edge1 ? 1 : 0;
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function easeOutCubic(value: number): number {
  const t = clamp(value, 0, 1);
  return 1 - (1 - t) ** 3;
}

function font(size: number, weight: number | string = 600): string {
  return `${weight} ${Math.max(1, size)}px ${allmovaFontStack()}`;
}

/** Clean monospace stack for the editorial counters and header. */
const MONO_FONT_STACK =
  '"SFMono-Regular","Roboto Mono","JetBrains Mono",Menlo,Consolas,ui-monospace,monospace';

function monoFont(size: number, weight: number | string = 500): string {
  return `${weight} ${Math.max(1, size)}px ${MONO_FONT_STACK}`;
}

function formatInteger(value: number): string {
  return Math.round(Number.isFinite(value) ? value : 0).toLocaleString('id-ID');
}

function formatHours(hours: number): string {
  const safe = Number.isFinite(hours) ? hours : 0;
  return safe.toLocaleString('id-ID', {
    minimumFractionDigits: safe >= 100 ? 0 : 1,
    maximumFractionDigits: safe >= 100 ? 0 : 1,
  });
}

type TextOptions = {
  size: number;
  weight?: number | string;
  color: string;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
  alpha?: number;
  maxWidth?: number;
  shadowColor?: string;
  shadowBlur?: number;
  /** Renders in the editorial monospace stack instead of the brand sans. */
  mono?: boolean;
};

function drawText(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  options: TextOptions,
) {
  context.save();
  context.globalAlpha *= options.alpha ?? 1;
  context.font = options.mono
    ? monoFont(options.size, options.weight ?? 500)
    : font(options.size, options.weight ?? 600);
  context.fillStyle = options.color;
  context.textAlign = options.align ?? 'center';
  context.textBaseline = options.baseline ?? 'middle';
  if (options.shadowColor) {
    context.shadowColor = options.shadowColor;
    context.shadowBlur = options.shadowBlur ?? options.size * 0.35;
  }
  const value =
    options.maxWidth && options.maxWidth > 0
      ? truncateText(context, text, options.maxWidth)
      : text;
  context.fillText(value, x, y);
  context.restore();
}

/** Corner-anchored ALLMOVA lockup; cream needs dark ink, media needs white. */
function drawYearWatermark(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  options: { markColor?: string; wordmarkColor?: string; opacity?: number; align?: 'left' | 'right' },
) {
  const metrics = watermarkMetrics(width);
  const x =
    (options.align ?? 'right') === 'right'
      ? width - metrics.margin - metrics.logoWidth
      : metrics.margin;
  const y = height - metrics.margin - metrics.logoHeight;
  drawAllmovaLogoOnCanvas(context, x, y, metrics.scale, {
    variant: 'compact',
    opacity: options.opacity ?? 0.9,
    ...(options.markColor ? { markColor: options.markColor } : {}),
    ...(options.wordmarkColor ? { wordmarkColor: options.wordmarkColor } : {}),
  });
}

/** Adds `Path2D`-style segments for a normalised route at a reveal fraction. */
function traceRoutePath(
  context: CanvasRenderingContext2D,
  points: readonly YearVideoPoint[],
  centerX: number,
  centerY: number,
  radius: number,
  reveal: number,
) {
  if (points.length === 0) return { endX: centerX, endY: centerY, drawn: false };
  const total = points.length;
  const amount = clamp(reveal, 0, 1) * (total - 1);
  const whole = Math.floor(amount);
  const rest = amount - whole;

  const project = (point: YearVideoPoint) => ({
    x: centerX + point.x * radius,
    y: centerY - point.y * radius,
  });

  const first = project(points[0]);
  context.beginPath();
  context.moveTo(first.x, first.y);

  let endX = first.x;
  let endY = first.y;
  for (let index = 1; index <= whole && index < total; index += 1) {
    const projected = project(points[index]);
    context.lineTo(projected.x, projected.y);
    endX = projected.x;
    endY = projected.y;
  }
  if (whole < total - 1 && rest > 0) {
    const from = project(points[whole]);
    const to = project(points[whole + 1]);
    endX = lerp(from.x, to.x, rest);
    endY = lerp(from.y, to.y, rest);
    context.lineTo(endX, endY);
  }
  return { endX, endY, drawn: amount > 0 };
}

function strokeRoute(
  context: CanvasRenderingContext2D,
  points: readonly YearVideoPoint[],
  centerX: number,
  centerY: number,
  radius: number,
  options: {
    color: string;
    lineWidth: number;
    reveal: number;
    alpha?: number;
    glow?: string;
  },
): { endX: number; endY: number; drawn: boolean } {
  context.save();
  context.globalAlpha *= options.alpha ?? 1;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = options.lineWidth;
  context.strokeStyle = options.color;
  if (options.glow) {
    context.shadowColor = options.glow;
    context.shadowBlur = options.lineWidth * 4;
  }
  const result = traceRoutePath(context, points, centerX, centerY, radius, options.reveal);
  if (result.drawn) context.stroke();
  context.restore();
  return result;
}

function drawRouteHead(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  color: string,
  alpha = 1,
  glow = true,
) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || radius <= 0) return;
  context.save();
  context.globalAlpha *= alpha;
  context.fillStyle = color;
  if (glow) {
    context.shadowColor = color;
    context.shadowBlur = radius * 3;
  }
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fill();
  context.restore();
}

/* -------------------------------------------------------------------------- */
/* Backgrounds                                                                */
/* -------------------------------------------------------------------------- */

/** Dark ALLMOVA gradient used when no gallery media is chosen. */
function paintDarkBackdrop(context: CanvasRenderingContext2D, width: number, height: number) {
  const base = context.createLinearGradient(0, 0, width * 0.4, height);
  base.addColorStop(0, '#050807');
  base.addColorStop(0.55, '#0B1A12');
  base.addColorStop(1, '#050807');
  context.fillStyle = base;
  context.fillRect(0, 0, width, height);

  const glow = context.createRadialGradient(
    width * 0.5,
    height * 0.22,
    0,
    width * 0.5,
    height * 0.22,
    width * 1.05,
  );
  glow.addColorStop(0, 'rgba(163,230,53,0.16)');
  glow.addColorStop(0.45, 'rgba(105,217,0,0.05)');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  context.fillStyle = glow;
  context.fillRect(0, 0, width, height);
}

/** Cover-fit a photo/video frame, honouring the track rotation. */
export function paintYearVideoCover(
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
  canvasWidth: number,
  canvasHeight: number,
  rotation = 0,
  sourceWidth?: number,
  sourceHeight?: number,
) {
  const rawWidth = sourceWidth ?? 0;
  const rawHeight = sourceHeight ?? 0;
  if (rawWidth <= 0 || rawHeight <= 0) return;

  const quarterTurn = rotation === 90 || rotation === 270;
  const boxWidth = quarterTurn ? canvasHeight : canvasWidth;
  const boxHeight = quarterTurn ? canvasWidth : canvasHeight;
  const scale = Math.max(boxWidth / rawWidth, boxHeight / rawHeight);
  const drawWidth = rawWidth * scale;
  const drawHeight = rawHeight * scale;

  context.save();
  context.translate(canvasWidth / 2, canvasHeight / 2);
  if (rotation) context.rotate((rotation * Math.PI) / 180);
  context.drawImage(source, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  context.restore();
}

/** Readability scrim on top of gallery media, tuned for white type. */
export function paintYearVideoMediaScrim(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
) {
  const scrim = context.createLinearGradient(0, 0, 0, height);
  scrim.addColorStop(0, 'rgba(4,7,6,0.72)');
  scrim.addColorStop(0.45, 'rgba(4,7,6,0.44)');
  scrim.addColorStop(0.75, 'rgba(4,7,6,0.58)');
  scrim.addColorStop(1, 'rgba(4,7,6,0.82)');
  context.fillStyle = scrim;
  context.fillRect(0, 0, width, height);

  const vignette = context.createRadialGradient(
    width / 2,
    height / 2,
    width * 0.3,
    width / 2,
    height / 2,
    width * 0.85,
  );
  vignette.addColorStop(0, 'rgba(0,0,0,0)');
  vignette.addColorStop(1, 'rgba(0,0,0,0.42)');
  context.fillStyle = vignette;
  context.fillRect(0, 0, width, height);
}

/* -------------------------------------------------------------------------- */
/* Template 1 — Route Grid Overlay                                            */
/* -------------------------------------------------------------------------- */

const GRID = {
  cols: 3,
  rows: 2,
  side: 40,
  gapX: 14,
  gapY: 8,
  rowHeight: 104,
  topY: 36,
  bottomY: 800,
};

/** Route grid phase boundaries, as 0 → 1 clip progress. */
const GRID_BUILD_END = 0.55;
const GRID_FADE_END = 0.63;
const GRID_STATS_START = 0.62;
const GRID_FINALE_START = 0.78;

const ACCENT_GRADIENTS: Record<YearVideoAccent, [string, string]> = {
  lime: ['#E8FF8A', '#69D900'],
  sunset: ['#FFB27A', '#D93300'],
  white: ['#FFFFFF', '#B9C4C6'],
};

/** Second colour that marks the longest ride inside the grid. */
function highlightColor(accent: YearVideoAccent): string {
  return accent === 'lime' ? '#FFFFFF' : '#A3E635';
}

/**
 * Glyph-shaped liquid fill: the wave path is used as a `clip()` region and the
 * year is repainted with the accent gradient inside it, so the fill rises from
 * the bottom of the digits up to the cap height.
 */
function drawLiquidYear(
  context: CanvasRenderingContext2D,
  year: number,
  centerX: number,
  centerY: number,
  size: number,
  fillRatio: number,
  phase: number,
  accent: YearVideoAccent,
) {
  const text = String(year);
  const amount = clamp(fillRatio, 0, 1);

  context.save();
  context.font = font(size, 800);
  context.textAlign = 'center';
  context.textBaseline = 'middle';

  context.strokeStyle = 'rgba(255,255,255,0.24)';
  context.lineWidth = Math.max(1.5, size * 0.012);
  context.strokeText(text, centerX, centerY);

  if (amount > 0.001) {
    const capTop = centerY - size * 0.52;
    const capBottom = centerY + size * 0.52;
    const span = capBottom - capTop;
    const levelY = capBottom + size * 0.08 - span * 1.16 * amount;
    const amplitude = Math.min(size * 0.05, span * 0.07);
    const halfWidth = Math.max(context.measureText(text).width * 0.62, size * 0.7);
    const left = centerX - halfWidth;
    const right = centerX + halfWidth;
    const steps = 28;

    context.save();
    context.beginPath();
    context.moveTo(left, levelY + Math.sin(phase * 2.2) * amplitude);
    for (let step = 1; step <= steps; step += 1) {
      const x = lerp(left, right, step / steps);
      const wave =
        Math.sin(phase * 2.2 + (step / steps) * Math.PI * 2.4) * amplitude +
        Math.sin(phase * 3.4 + (step / steps) * Math.PI * 1.1) * amplitude * 0.45;
      context.lineTo(x, levelY + wave);
    }
    context.lineTo(right, capBottom + span * 0.3);
    context.lineTo(left, capBottom + span * 0.3);
    context.closePath();
    context.clip();

    const [top, bottom] = ACCENT_GRADIENTS[accent];
    const gradient = context.createLinearGradient(0, capTop, 0, capBottom);
    gradient.addColorStop(0, top);
    gradient.addColorStop(1, bottom);
    context.fillStyle = gradient;
    if (accent !== 'white') {
      context.shadowColor = top;
      context.shadowBlur = size * 0.08;
    }
    context.fillText(text, centerX, centerY);
    context.restore();
  }

  context.restore();
}

function drawMiniRouteCell(
  context: CanvasRenderingContext2D,
  route: YearVideoRoute,
  rect: { x: number; y: number; width: number; height: number },
  appear: number,
  accent: YearVideoAccent,
  isLongest: boolean,
) {
  if (appear <= 0) return;
  const color = isLongest ? highlightColor(accent) : YEAR_VIDEO_ACCENTS[accent].color;
  const radius = Math.min(rect.width, rect.height) * 0.36;

  context.save();
  context.globalAlpha *= appear;
  context.fillStyle = 'rgba(6,11,9,0.34)';
  context.strokeStyle = isLongest ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.12)';
  context.lineWidth = 1.4;
  roundedRect(context, rect.x, rect.y, rect.width, rect.height, 14);
  context.fill();
  context.stroke();
  context.restore();

  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height * 0.44;
  const reveal = clamp((appear - 0.15) / 0.85, 0, 1);
  const stroke = strokeRoute(context, route.points, centerX, centerY, radius, {
    color,
    lineWidth: isLongest ? 3.1 : 2.1,
    reveal,
    alpha: appear,
    glow: isLongest ? YEAR_VIDEO_ACCENTS[accent].glow : undefined,
  });
  if (stroke.drawn) {
    drawRouteHead(context, stroke.endX, stroke.endY, isLongest ? 4 : 3, '#FFFFFF', appear);
  }

  drawText(
    context,
    `${formatYearVideoKm(route.distanceKm)} KM`,
    centerX,
    rect.y + rect.height - 16,
    {
      size: 13,
      weight: 700,
      color: isLongest ? '#FFFFFF' : 'rgba(255,255,255,0.66)',
      alpha: appear,
    },
  );
}

function drawRouteGridContent(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  config: YearVideoRenderConfig,
) {
  const unit = width / DESIGN_WIDTH;
  const plan = config.plan;
  const accent = config.accent;
  const accentColor = YEAR_VIDEO_ACCENTS[accent].color;

  const buildProgress = clamp(progress / GRID_BUILD_END, 0, 1);
  const finale = smoothstep(GRID_FINALE_START, 0.94, progress);
  const gridAlpha = 1 - smoothstep(GRID_BUILD_END, GRID_FADE_END, progress);

  if (gridAlpha > 0.01) {
    const cells = selectYearVideoGridRoutes(plan, GRID.cols * GRID.rows * 2);
    const cellsPerBand = GRID.cols * GRID.rows;
    const cellWidth =
      (DESIGN_WIDTH - GRID.side * 2 - GRID.gapX * (GRID.cols - 1)) / GRID.cols;

    cells.forEach((route, index) => {
      const band = index < cellsPerBand ? 0 : 1;
      const within = index % cellsPerBand;
      const col = within % GRID.cols;
      const row = Math.floor(within / GRID.cols);
      const x = (GRID.side + col * (cellWidth + GRID.gapX)) * unit;
      const y =
        ((band === 0 ? GRID.topY : GRID.bottomY) + row * (GRID.rowHeight + GRID.gapY)) * unit;
      const appear = clamp((buildProgress - (0.06 + index * 0.055)) / 0.22, 0, 1) * gridAlpha;
      drawMiniRouteCell(
        context,
        route,
        { x, y, width: cellWidth * unit, height: GRID.rowHeight * unit },
        appear,
        accent,
        route.id === plan.longestRouteId,
      );
    });
  }

  const yearSize = lerp(DESIGN_HEIGHT * 0.185, DESIGN_HEIGHT * 0.172, finale) * unit;
  const yearY = lerp(DESIGN_HEIGHT * 0.335, DESIGN_HEIGHT * 0.312, finale) * unit;
  drawLiquidYear(
    context,
    plan.year,
    width / 2,
    yearY,
    yearSize,
    easeOutCubic(clamp(buildProgress / 0.86, 0, 1)),
    progress * 9,
    accent,
  );

  const counterValue = plan.totals.distanceKm * easeOutCubic(clamp(buildProgress / 0.92, 0, 1));
  const kmY = lerp(DESIGN_HEIGHT * 0.505, DESIGN_HEIGHT * 0.49, finale) * unit;
  drawText(context, 'TOTAL JARAK', width / 2, kmY - 74 * unit, {
    size: 15 * unit,
    weight: 700,
    color: 'rgba(255,255,255,0.5)',
    shadowColor: 'rgba(0,0,0,0.55)',
  });
  drawText(context, formatYearVideoKm(counterValue), width / 2, kmY, {
    size: lerp(112, 126, finale) * unit,
    weight: 800,
    color: '#FFFFFF',
    shadowColor: 'rgba(0,0,0,0.6)',
    shadowBlur: 18 * unit,
  });
  drawText(context, 'KM', width / 2, kmY + 62 * unit, {
    size: 22 * unit,
    weight: 800,
    color: accentColor,
  });

  // Phase 2 — the year's three headline numbers, one after another.
  const statsStart = GRID_STATS_START;
  const statsFadeOut = 1 - smoothstep(GRID_FINALE_START, 0.87, progress);
  const rows: Array<{ label: string; value: string }> = [
    { label: 'JUMLAH AKTIVITAS', value: formatInteger(plan.totals.activities) },
    { label: 'TOTAL JAM', value: formatHours(plan.totals.hours) },
    { label: 'TOTAL ELEVASI', value: `${formatInteger(plan.totals.elevationM)} M` },
  ];
  rows.forEach((row, index) => {
    const appear = clamp((progress - (statsStart + index * 0.038)) / 0.075, 0, 1) * statsFadeOut;
    if (appear <= 0.01) return;
    const y = (876 + index * 96) * unit;
    const rise = (1 - appear) * 18 * unit;
    context.save();
    context.globalAlpha *= appear;
    context.strokeStyle = 'rgba(255,255,255,0.14)';
    context.lineWidth = 1.2;
    context.beginPath();
    context.moveTo((DESIGN_WIDTH / 2 - 176) * unit, (y - 46) * unit + rise);
    context.lineTo((DESIGN_WIDTH / 2 + 176) * unit, (y - 46) * unit + rise);
    context.stroke();
    context.restore();

    drawText(context, row.value, (DESIGN_WIDTH / 2 - 14) * unit, y + rise, {
      size: 58 * unit,
      weight: 800,
      color: '#FFFFFF',
      align: 'right',
      alpha: appear,
      shadowColor: 'rgba(0,0,0,0.5)',
    });
    drawText(context, row.label, (DESIGN_WIDTH / 2 + 14) * unit, y + 8 * unit + rise, {
      size: 16 * unit,
      weight: 700,
      color: accentColor,
      align: 'left',
      alpha: appear,
    });
  });

  // Phase 3 — the clean finale line.
  const finaleLine = smoothstep(0.84, 0.95, progress);
  if (finaleLine > 0.01) {
    const summary = `${formatInteger(plan.totals.activities)} sesi · ${formatHours(
      plan.totals.hours,
    )} jam · ${formatInteger(plan.totals.elevationM)} m`;
    drawText(context, summary, width / 2, DESIGN_HEIGHT * 0.6 * unit, {
      size: 26 * unit,
      weight: 600,
      color: 'rgba(255,255,255,0.82)',
      alpha: finaleLine,
      maxWidth: width - 120 * unit,
      shadowColor: 'rgba(0,0,0,0.5)',
    });
    drawText(context, `${plan.routes.length} RUTE TEREKAM`, width / 2, DESIGN_HEIGHT * 0.645 * unit, {
      size: 14 * unit,
      weight: 700,
      color: accentColor,
      alpha: finaleLine * 0.9,
    });
  }

  drawYearWatermark(context, width, height, { opacity: 0.86, markColor: accentColor });
}

/* -------------------------------------------------------------------------- */
/* Template 2 — Editorial Route Journey                                       */
/* -------------------------------------------------------------------------- */

/** `#RRGGBB` → `rgba()` with the given alpha (canvas shadows need rgba). */
function withAlpha(hex: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return hex;
  const value = Number.parseInt(match[1], 16);
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  return `rgba(${red},${green},${blue},${alpha})`;
}

function drawEditorialBackdrop(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: YearVideoThemeMeta,
) {
  const base = context.createLinearGradient(0, 0, 0, height);
  base.addColorStop(0, theme.background);
  base.addColorStop(1, theme.backgroundDeep);
  context.fillStyle = base;
  context.fillRect(0, 0, width, height);

  // A soft ink haze behind the route web gives the empty space depth.
  const haze = context.createRadialGradient(
    width * 0.5,
    height * 0.42,
    0,
    width * 0.5,
    height * 0.42,
    width * 0.9,
  );
  haze.addColorStop(0, withAlpha(theme.line, 0.07));
  haze.addColorStop(1, withAlpha(theme.line, 0));
  context.fillStyle = haze;
  context.fillRect(0, 0, width, height);

  const floor = context.createLinearGradient(0, height * 0.55, 0, height);
  floor.addColorStop(0, withAlpha(theme.backgroundDeep, 0));
  floor.addColorStop(1, withAlpha(theme.backgroundDeep, 0.7));
  context.fillStyle = floor;
  context.fillRect(0, height * 0.55, width, height * 0.45);
}

function findMilestone(plan: YearVideoPlan, routeIndex: number): YearVideoMilestone | null {
  for (const milestone of plan.milestones) {
    if (milestone.routeIndex === routeIndex) return milestone;
  }
  return null;
}

/** Projection for one route of the pseudo-3D depth web. */
type EditorialProjection = {
  centerX: number;
  centerY: number;
  radius: number;
  scale: number;
  flatten: number;
  horizon: number;
};

function projectEditorialPoint(point: YearVideoPoint, projection: EditorialProjection) {
  const scale = projection.radius * projection.scale;
  return {
    x: projection.centerX + point.x * scale,
    y: projection.centerY - point.y * scale * projection.flatten + projection.horizon * projection.radius,
  };
}

/**
 * Traces a smoothed route: `quadraticCurveTo` through the segment midpoints so a
 * downsample never shows sharp elbows. `reveal` draws only the first fraction.
 */
function traceEditorialPath(
  context: CanvasRenderingContext2D,
  points: readonly YearVideoPoint[],
  projection: EditorialProjection,
  reveal = 1,
): { endX: number; endY: number; drawn: boolean } {
  if (points.length === 0) {
    return { endX: projection.centerX, endY: projection.centerY, drawn: false };
  }
  const projected = points.map((point) => projectEditorialPoint(point, projection));
  const total = projected.length;
  if (total === 1) {
    return { endX: projected[0].x, endY: projected[0].y, drawn: false };
  }

  const amount = clamp(reveal, 0, 1) * (total - 1);
  const whole = Math.floor(amount);
  const rest = amount - whole;

  context.beginPath();
  context.moveTo(projected[0].x, projected[0].y);
  for (let index = 1; index <= whole && index < total - 1; index += 1) {
    const control = projected[index];
    const next = projected[index + 1];
    context.quadraticCurveTo(
      control.x,
      control.y,
      (control.x + next.x) / 2,
      (control.y + next.y) / 2,
    );
  }

  let endX = projected[Math.min(whole, total - 1)].x;
  let endY = projected[Math.min(whole, total - 1)].y;
  if (rest > 0 && whole < total - 1) {
    const from = projected[whole];
    const to = projected[whole + 1];
    endX = lerp(from.x, to.x, rest);
    endY = lerp(from.y, to.y, rest);
    context.lineTo(endX, endY);
  } else if (whole >= total - 2) {
    const last = projected[total - 1];
    const control = projected[total - 2];
    context.quadraticCurveTo(control.x, control.y, last.x, last.y);
    endX = last.x;
    endY = last.y;
  }
  return { endX, endY, drawn: amount > 0 };
}

type EditorialStrokeOptions = {
  color: string;
  lineWidth: number;
  alpha: number;
  glow?: string;
  blur?: number;
  reveal?: number;
};

function strokeEditorialRoute(
  context: CanvasRenderingContext2D,
  points: readonly YearVideoPoint[],
  projection: EditorialProjection,
  options: EditorialStrokeOptions,
): { endX: number; endY: number; drawn: boolean } {
  context.save();
  context.globalAlpha *= options.alpha;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = options.lineWidth;
  context.strokeStyle = options.color;
  if (options.glow) {
    context.shadowColor = options.glow;
    context.shadowBlur = options.lineWidth * 3.4;
  }
  const supportsFilter =
    typeof (context as unknown as { filter?: string }).filter === 'string';
  if (options.blur && options.blur > 0.3 && supportsFilter) {
    context.filter = `blur(${options.blur}px)`;
  }

  const result = traceEditorialPath(context, points, projection, options.reveal ?? 1);
  if (result.drawn) {
    context.stroke();
    if (options.blur && options.blur > 0.3 && !supportsFilter) {
      // Cheap motion-blur stand-in where canvas filters are unavailable.
      context.globalAlpha *= 0.4;
      context.lineWidth = options.lineWidth * 2.8;
      context.stroke();
    }
  }
  context.restore();
  return result;
}

/* -------------------------------------------------------------------------- */
/* 3D weaving thread                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The living thread is charcoal on Editorial Cream, so it reads sharply against
 * the ink-red routes; the dark theme keeps a hot red/orange thread on the neon
 * green web.
 */
const EDITORIAL_THREAD_CREAM = '#1C1917';
const EDITORIAL_THREAD_DARK = '#FF4D00';

/** One point of the thread: screen space plus the virtual Z that sets its girth. */
type EditorialThreadAnchor = { x: number; y: number; depth: number };

/** A projected route vertex the thread must keep its distance from. */
type EditorialThreadObstacle = { x: number; y: number; depth: number };

/** 6–8 control points keep the curve sinuous without turning it into a knot. */
const THREAD_CONTROL_POINTS = 7;
const THREAD_SAMPLES_PER_SEGMENT = 12;
/** The base sits above the milestone title / hero KM block (64–68 % height). */
const THREAD_BASE_Y_RATIO = 0.66;
/** The deepest end dissolves in the upper-middle of the frame. */
const THREAD_TIP_Y_RATIO = 0.3;
const THREAD_DEPTH_NEAR = 0.42;
const THREAD_DEPTH_FAR = 2.35;
const THREAD_BASE_WIDTH = 2.1;
/** Lateral sway amplitude (route-radius units) at the near and far ends. */
const THREAD_SWAY_NEAR = 0.42;
const THREAD_SWAY_FAR = 0.14;
/** A route repels the thread inside this radius (route-radius units). */
const THREAD_AVOID_RADIUS = 0.22;
const THREAD_AVOID_STRENGTH = 0.55;
/** Only routes within this depth window can push a control point aside. */
const THREAD_AVOID_DEPTH = 0.7;
/** Radians of sway per journey slot; the slow-mo remap slows this down. */
const THREAD_PHASE_PER_SLOT = 2.2;
const THREAD_PHASE_BASE = 5.4;

function threadCatmullRom(
  p0: EditorialThreadAnchor,
  p1: EditorialThreadAnchor,
  p2: EditorialThreadAnchor,
  p3: EditorialThreadAnchor,
  t: number,
): EditorialThreadAnchor {
  const t2 = t * t;
  const t3 = t2 * t;
  const curve = (a: number, b: number, c: number, d: number) => {
    const catmull =
      0.5 *
      (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
    // Blending toward the straight chord keeps the curve smooth without the
    // wide loops uniform Catmull-Rom makes when the anchors are unevenly spaced.
    return catmull * 0.72 + (b + (c - b) * t) * 0.28;
  };
  return {
    x: curve(p0.x, p1.x, p2.x, p3.x),
    y: curve(p0.y, p1.y, p2.y, p3.y),
    depth: Math.max(0.12, curve(p0.depth, p1.depth, p2.depth, p3.depth)),
  };
}

/**
 * Builds the single living spline. Its control points run from just above the
 * text block up into the depth of the web, and layered sine waves with different
 * phases along the curve keep it in a breathing S instead of a stiff line. Each
 * point is then pushed laterally away from any route body at a similar depth, so
 * the thread bends into the empty space beside the routes rather than locking
 * onto their vertices.
 */
function buildEditorialThread(
  geometry: { centerX: number; radius: number; height: number },
  options: { phase: number; obstacles: readonly EditorialThreadObstacle[] },
): EditorialThreadAnchor[] {
  const { centerX, radius, height } = geometry;
  const baseY = height * THREAD_BASE_Y_RATIO;
  const tipY = height * THREAD_TIP_Y_RATIO;
  const influence = radius * THREAD_AVOID_RADIUS;
  const anchors: EditorialThreadAnchor[] = [];

  for (let index = 0; index < THREAD_CONTROL_POINTS; index += 1) {
    const t = index / (THREAD_CONTROL_POINTS - 1);
    const depth = lerp(THREAD_DEPTH_NEAR, THREAD_DEPTH_FAR, t ** 0.85);
    const sway =
      Math.sin(options.phase + t * 4.6) * 0.7 +
      Math.sin(options.phase * 0.63 + t * 8.2 + 1.2) * 0.34;
    const amplitude = radius * lerp(THREAD_SWAY_NEAR, THREAD_SWAY_FAR, t);
    const anchor: EditorialThreadAnchor = {
      x: centerX + sway * amplitude + radius * lerp(-0.05, 0.02, t),
      y:
        lerp(baseY, tipY, t) +
        Math.sin(options.phase * 0.9 + t * 5.3) * radius * 0.05 * (1 - 0.5 * t),
      depth,
    };

    let nearest: EditorialThreadObstacle | null = null;
    let nearestDistance = Infinity;
    for (const obstacle of options.obstacles) {
      if (Math.abs(obstacle.depth - anchor.depth) > THREAD_AVOID_DEPTH) continue;
      const distance = Math.hypot(anchor.x - obstacle.x, anchor.y - obstacle.y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = obstacle;
      }
    }

    if (nearest && nearestDistance < influence) {
      const falloff = 1 - nearestDistance / influence;
      const push = radius * THREAD_AVOID_STRENGTH * falloff * falloff;
      let dirX = anchor.x - nearest.x;
      let dirY = anchor.y - nearest.y;
      if (Math.abs(dirX) < 1e-3 && Math.abs(dirY) < 1e-3) {
        dirX = anchor.x >= centerX ? 1 : -1;
        dirY = 0;
      }
      const length = Math.hypot(dirX, dirY) || 1;
      // Lateral push dominates, so the thread slips beside the route instead of
      // diving down into the text block.
      anchor.x += (dirX / length) * push;
      anchor.y += (dirY / length) * push * 0.45;
    }

    anchor.x = clamp(anchor.x, centerX - radius * 1.05, centerX + radius * 1.05);
    anchor.y = clamp(anchor.y, tipY, baseY);
    anchors.push(anchor);
  }

  return anchors;
}

/**
 * Strokes the spline as sampled Catmull-Rom segments with a per-end gradient:
 * the base above the text block and the deepest tip both dissolve to transparent
 * so the copy area stays clean and the thread melts into the 3D web. Width
 * follows the virtual depth, giving a thick near end and a thin far end.
 */
function drawEditorialThread(
  context: CanvasRenderingContext2D,
  anchors: readonly EditorialThreadAnchor[],
  options: { color: string; unit: number; alpha: number },
) {
  if (anchors.length < 2 || options.alpha <= 0.01) return;
  const first = anchors[0];
  const last = anchors[anchors.length - 1];
  const lastIndex = anchors.length - 1;
  const baseWidth = THREAD_BASE_WIDTH * options.unit;

  const core = context.createLinearGradient(first.x, first.y, last.x, last.y);
  core.addColorStop(0, withAlpha(options.color, 0));
  core.addColorStop(0.16, withAlpha(options.color, 0.85));
  core.addColorStop(0.5, withAlpha(options.color, 1));
  core.addColorStop(0.82, withAlpha(options.color, 0.8));
  core.addColorStop(1, withAlpha(options.color, 0));

  const halo = context.createLinearGradient(first.x, first.y, last.x, last.y);
  halo.addColorStop(0, withAlpha(options.color, 0));
  halo.addColorStop(0.2, withAlpha(options.color, 0.32));
  halo.addColorStop(0.5, withAlpha(options.color, 0.48));
  halo.addColorStop(0.8, withAlpha(options.color, 0.28));
  halo.addColorStop(1, withAlpha(options.color, 0));

  context.save();
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.globalAlpha *= options.alpha;

  const paint = (style: CanvasGradient, widthScale: number, glow: boolean) => {
    context.strokeStyle = style;
    for (let segment = 0; segment < lastIndex; segment += 1) {
      const p0 = anchors[Math.max(0, segment - 1)];
      const p1 = anchors[segment];
      const p2 = anchors[segment + 1];
      const p3 = anchors[Math.min(lastIndex, segment + 2)];
      let previous = p1;
      for (let step = 1; step <= THREAD_SAMPLES_PER_SEGMENT; step += 1) {
        const t = step / THREAD_SAMPLES_PER_SEGMENT;
        const current = threadCatmullRom(p0, p1, p2, p3, t);
        const width = baseWidth * clamp(1 / current.depth, 0.4, 2.4) * widthScale;
        context.lineWidth = width;
        if (glow) {
          context.shadowColor = withAlpha(options.color, 0.55);
          context.shadowBlur = width * 2.4;
        } else {
          context.shadowBlur = 0;
        }
        context.beginPath();
        context.moveTo(previous.x, previous.y);
        context.lineTo(current.x, current.y);
        context.stroke();
        previous = current;
      }
    }
  };

  paint(halo, 2.6, true);
  paint(core, 1, false);
  context.restore();
}

function drawEditorialHeader(
  context: CanvasRenderingContext2D,
  width: number,
  unit: number,
  plan: YearVideoPlan,
  journeyProgress: number,
  finale: number,
  theme: YearVideoThemeMeta,
) {
  const margin = 56 * unit;
  drawText(context, String(plan.year), margin, 86 * unit, {
    size: 32 * unit,
    weight: 700,
    color: theme.text,
    align: 'left',
    mono: true,
  });

  const monthAlpha = 1 - smoothstep(0, 0.14, finale);
  if (monthAlpha > 0.01) {
    const counter = interpolateYearVideoCumulative(plan, journeyProgress);
    drawText(context, counter?.monthLabel ?? 'JAN', width - margin, 98 * unit, {
      size: 54 * unit,
      weight: 800,
      color: theme.text,
      align: 'right',
      mono: true,
      alpha: monthAlpha,
    });
  }

  const longest = plan.longestRouteIndex >= 0 ? plan.routes[plan.longestRouteIndex] : null;
  const longestAlpha = smoothstep(0.16, 0.36, finale);
  if (longest && longestAlpha > 0.01) {
    drawText(
      context,
      `${longest.dayLabel}, ${formatYearVideoKm(longest.distanceKm)} KM`,
      width - margin,
      90 * unit,
      {
        size: 26 * unit,
        weight: 700,
        color: theme.line,
        align: 'right',
        mono: true,
        alpha: longestAlpha,
        maxWidth: width * 0.66,
      },
    );
  }
}

function drawEditorialFooter(
  context: CanvasRenderingContext2D,
  width: number,
  unit: number,
  plan: YearVideoPlan,
  activeIndex: number,
  activeFraction: number,
  journeyProgress: number,
  finale: number,
  theme: YearVideoThemeMeta,
) {
  const margin = 56 * unit;
  const left = margin;
  const maxWidth = width - margin * 2;

  // Row 1 — milestone: activity title (dark) + title-case date (ink red).
  const milestone = activeIndex >= 0 ? findMilestone(plan, activeIndex) : null;
  if (milestone && finale < 0.24) {
    const fadeIn = clamp((activeFraction - 0.04) / 0.16, 0, 1);
    const fadeOut = clamp((0.96 - activeFraction) / 0.16, 0, 1);
    const alpha = Math.min(fadeIn, fadeOut) * (1 - smoothstep(0, 0.18, finale));
    if (alpha > 0.01) {
      const titleSize = 30 * unit;
      context.save();
      context.font = font(titleSize, 800);
      const title = truncateText(context, milestone.title, maxWidth * 0.64);
      const titleWidth = context.measureText(title).width;
      context.restore();

      drawText(context, title, left, 916 * unit, {
        size: titleSize,
        weight: 800,
        color: theme.text,
        align: 'left',
        alpha,
      });
      const route = plan.routes[milestone.routeIndex];
      if (route) {
        drawText(context, route.dayTitle, left + titleWidth + 14 * unit, 920 * unit, {
          size: 22 * unit,
          weight: 600,
          color: theme.line,
          align: 'left',
          mono: true,
          alpha,
        });
      }
    }
  }

  const cumulative = interpolateYearVideoCumulative(plan, finale > 0 ? 1 : journeyProgress);

  // Row 2 — hero kilometres; the `km` unit sits in ink red beside the number.
  if (cumulative) {
    const value = formatYearVideoKm(cumulative.cumulativeKm);
    const unitSize = 46 * unit;
    const baseline = 1084 * unit;
    const unitLabel = 'km';
    context.save();
    context.font = monoFont(unitSize, 700);
    const unitWidth = context.measureText(unitLabel).width;
    const available = maxWidth - unitWidth - 16 * unit;
    let size = 152 * unit;
    context.font = font(size, 800);
    while (size > 88 * unit && context.measureText(value).width > available) {
      size -= 6 * unit;
      context.font = font(size, 800);
    }
    const numberWidth = context.measureText(value).width;
    context.textAlign = 'left';
    context.textBaseline = 'alphabetic';
    context.fillStyle = theme.text;
    context.fillText(value, left, baseline);
    context.font = monoFont(unitSize, 700);
    context.fillStyle = theme.line;
    context.fillText(unitLabel, left + numberWidth + 16 * unit, baseline - 4 * unit);
    context.restore();
  }

  // Row 3 — three clean monospace columns.
  if (cumulative) {
    const columns = [
      {
        text: `${formatInteger(cumulative.cumulativeActivities)} sesi`,
        offset: 0,
        width: 0.34,
      },
      {
        text: `${formatHours(cumulative.cumulativeHours)} jam`,
        offset: 0.33,
        width: 0.3,
      },
      {
        text: `+${formatInteger(cumulative.cumulativeElevationM)} m elevasi`,
        offset: 0.62,
        width: 0.38,
      },
    ];
    columns.forEach((column) => {
      drawText(context, column.text, left + maxWidth * column.offset, 1152 * unit, {
        size: 20 * unit,
        weight: 500,
        color: theme.muted,
        align: 'left',
        mono: true,
        maxWidth: maxWidth * column.width,
      });
    });
  }
}

function drawEditorialContent(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  config: YearVideoRenderConfig,
) {
  const unit = width / DESIGN_WIDTH;
  const plan = config.plan;
  const theme = YEAR_VIDEO_THEMES[config.theme];
  const gather = clamp(progress / EDITORIAL_GATHER_END, 0, 1);
  const finale = clamp((progress - EDITORIAL_GATHER_END) / (1 - EDITORIAL_GATHER_END), 0, 1);
  const routeCount = plan.routes.length;
  const cursor = editorialSlotCursor(plan, gather);
  const journeyProgress = routeCount > 1 ? cursor / routeCount : 0;
  const active = yearVideoRouteAtProgress(plan, journeyProgress);

  const zoomOut = smoothstep(0, 1, finale);
  const centerX = width / 2;
  const centerY = lerp(DESIGN_HEIGHT * 0.43, DESIGN_HEIGHT * 0.39, zoomOut) * unit;
  const radius = 226 * unit * (1 - 0.1 * zoomOut);
  const glow = withAlpha(theme.line, 0.6);
  const headColor = theme.text;
  const threadColor = config.theme === 'cream' ? EDITORIAL_THREAD_CREAM : EDITORIAL_THREAD_DARK;

  const chronologicalFrames: YearVideoEditorialFrame[] = buildEditorialFrames(plan, progress);
  // Far → near so a nearer route always paints on top of the web.
  const frames = chronologicalFrames.slice().sort((a, b) => a.scale - b.scale);

  let activeHead: { x: number; y: number } | null = null;
  // Projected route vertices, fed to the thread so it can bend around them.
  const obstacles: EditorialThreadObstacle[] = [];
  for (const frame of frames) {
    const route = plan.routes[frame.index];
    if (!route || frame.opacity <= 0.012) continue;

    const projection: EditorialProjection = {
      centerX,
      centerY,
      radius,
      scale: frame.scale,
      flatten: frame.flatten,
      horizon: frame.horizon,
    };

    let lineWidth = 1.15 * unit;
    let strokeGlow: string | undefined;
    let blur = 0;
    if (frame.active) {
      lineWidth = 4.6 * unit;
      strokeGlow = glow;
    } else if (frame.passed) {
      lineWidth = Math.max(1.4, 2.2 * frame.scale) * unit;
      blur = Math.min(4, (1 - frame.depth) * 9) * unit;
    }

    const result = strokeEditorialRoute(context, route.points, projection, {
      color: theme.line,
      lineWidth,
      alpha: frame.opacity,
      ...(strokeGlow ? { glow: strokeGlow } : {}),
      ...(blur > 0 ? { blur } : {}),
    });
    if (frame.active && result.drawn) activeHead = { x: result.endX, y: result.endY };

    if (frame.opacity > 0.05) {
      const stride = Math.max(1, Math.ceil(route.points.length / 28));
      for (let index = 0; index < route.points.length; index += stride) {
        const projected = projectEditorialPoint(route.points[index], projection);
        obstacles.push({ x: projected.x, y: projected.y, depth: frame.depth });
      }
    }
  }

  const longest = plan.longestRouteIndex >= 0 ? plan.routes[plan.longestRouteIndex] : null;
  const heroProjection: EditorialProjection = {
    centerX,
    centerY,
    radius: radius * 1.06,
    scale: 1,
    flatten: 1,
    horizon: 0,
  };

  // One continuous living thread from just above the text block up into the
  // depth of the web. Its sway phase rides the slow-motion journey cursor, so
  // the S-curve breathes slower around milestones, and it dissolves as the
  // finale takes over.
  const threadAlpha = 1 - smoothstep(0.02, 0.6, finale);
  if (threadAlpha > 0.01 && chronologicalFrames.length > 0) {
    const phase = cursor * THREAD_PHASE_PER_SLOT + progress * THREAD_PHASE_BASE;
    const anchors = buildEditorialThread(
      { centerX, radius, height },
      { phase, obstacles },
    );
    drawEditorialThread(context, anchors, {
      color: threadColor,
      unit,
      alpha: threadAlpha * 0.95,
    });
  }

  if (activeHead) {
    drawRouteHead(context, activeHead.x, activeHead.y, 6.4 * unit, headColor, 1, false);
  }

  // Finale — the longest ride is redrawn thick on top of the settled stack.
  if (longest && finale > 0.02) {
    const reveal = smoothstep(0.08, 0.82, finale);
    const result = strokeEditorialRoute(context, longest.points, heroProjection, {
      color: theme.line,
      lineWidth: 5 * unit,
      alpha: smoothstep(0.02, 0.2, finale),
      glow,
      reveal,
    });
    if (result.drawn && reveal > 0.96) {
      drawRouteHead(context, result.endX, result.endY, 7 * unit, headColor, 1, false);
    }
  }

  drawEditorialHeader(context, width, unit, plan, journeyProgress, finale, theme);
  drawEditorialFooter(
    context,
    width,
    unit,
    plan,
    active.index,
    active.fraction,
    journeyProgress,
    finale,
    theme,
  );

  drawYearWatermark(context, width, height, {
    opacity: 0.82,
    markColor: theme.line,
    wordmarkColor: theme.text,
  });
}

/* -------------------------------------------------------------------------- */
/* Frame entry points                                                         */
/* -------------------------------------------------------------------------- */

/** Template content only — no background, so the exporter can paint video. */
export function drawYearVideoContent(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  config: YearVideoRenderConfig,
) {
  const t = clamp(progress, 0, 1);
  if (config.template === 'route-grid') {
    drawRouteGridContent(context, width, height, t, config);
    return;
  }
  drawEditorialContent(context, width, height, t, config);
}

function mediaSize(source: CanvasImageSource): { width: number; height: number } {
  const candidate = source as {
    videoWidth?: number;
    videoHeight?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    displayWidth?: number;
    displayHeight?: number;
    width?: number;
    height?: number;
  };
  const width =
    candidate.videoWidth ||
    candidate.naturalWidth ||
    candidate.displayWidth ||
    (typeof candidate.width === 'number' ? candidate.width : 0) ||
    0;
  const height =
    candidate.videoHeight ||
    candidate.naturalHeight ||
    candidate.displayHeight ||
    (typeof candidate.height === 'number' ? candidate.height : 0) ||
    0;
  return { width, height };
}

/**
 * Paints one frame of the recap at the given 0 → 1 progress. Pure canvas: the
 * preview and the MP4 exporter call it with the exact same numbers.
 */
export function renderYearVideoFrame(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  progress: number,
  config: YearVideoRenderConfig,
) {
  const t = clamp(progress, 0, 1);
  if (config.template === 'editorial-journey') {
    drawEditorialBackdrop(context, width, height, YEAR_VIDEO_THEMES[config.theme]);
  } else {
    const usesMedia = config.background !== 'dark' && Boolean(config.media);
    const size = config.media ? mediaSize(config.media) : { width: 0, height: 0 };
    if (usesMedia && config.media && size.width > 0 && size.height > 0) {
      paintYearVideoCover(context, config.media, width, height, 0, size.width, size.height);
      paintYearVideoMediaScrim(context, width, height);
    } else {
      paintDarkBackdrop(context, width, height);
    }
  }
  drawYearVideoContent(context, width, height, t, config);
}

/* -------------------------------------------------------------------------- */
/* Media pipeline + MP4 export                                                */
/* -------------------------------------------------------------------------- */

export type YearVideoMedia =
  | { kind: 'none' }
  | { kind: 'photo'; file: File }
  | { kind: 'video'; file: File; width: number; height: number; durationSeconds: number };

export type YearVideoExportStage = 'preparing' | 'rendering';

export type YearVideoExportResult = {
  video: FlyoverVideo;
  /** True when the source audio was copied into the MP4 untouched. */
  audioIncluded: boolean;
  width: number;
  height: number;
  /** `demux` = WebCodecs, `element` = `<video>` + seek fallback, `none` = still. */
  pipeline: 'demux' | 'element' | 'none';
  durationSeconds: number;
};

export type ExportYearVideoOptions = {
  config: YearVideoRenderConfig;
  media?: YearVideoMedia;
  signal?: AbortSignal;
  onProgress?: (value: number) => void;
  onStage?: (stage: YearVideoExportStage) => void;
};

const AUDIO_READ_BATCH_BYTES = 3 * 1024 * 1024;

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type LoadedPhoto = {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
};

async function loadYearVideoPhoto(file: File): Promise<LoadedPhoto> {
  const url = URL.createObjectURL(file);
  const image = document.createElement('img');
  image.decoding = 'async';

  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Foto dari galeri tidak bisa dibaca.'));
      image.src = url;
    });
  } catch (cause) {
    URL.revokeObjectURL(url);
    throw cause;
  }

  return {
    source: image,
    width: image.naturalWidth || image.width,
    height: image.naturalHeight || image.height,
    release: () => {
      image.removeAttribute('src');
      URL.revokeObjectURL(url);
    },
  };
}

type YearAudioSample = ReturnType<typeof selectAudioSamplesForWindow>[number];

type YearAudioPlan = {
  track: HudDemuxAudioTrack;
  samples: YearAudioSample[];
};

type YearVideoPainter = {
  pipeline: 'demux' | 'element';
  /** `null` for the silent `<video>` fallback. */
  demuxer: HudVideoDemuxer | null;
  audioPlan: YearAudioPlan | null;
  draw: (context: CanvasRenderingContext2D, offsetSec: number) => Promise<void>;
  dispose: () => void;
};

function seekYearVideoElement(
  video: HTMLVideoElement,
  timeSec: number,
  signal?: AbortSignal,
): Promise<void> {
  const duration = Number.isFinite(video.duration) ? video.duration : timeSec;
  const clamped = clamp(timeSec, 0, Math.max(0, duration - 0.05));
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

/** Demux + `VideoDecoder` painter; also plans the AAC/Opus passthrough. */
async function createYearVideoDemuxPainter(
  file: File,
  durationSeconds: number,
  signal: AbortSignal | undefined,
  dimensions: { width: number; height: number },
): Promise<YearVideoPainter> {
  const demuxer = await openHudVideoDemuxer(file, signal);
  try {
    const video = demuxer.video;
    if (typeof VideoDecoder === 'undefined') {
      throw new HudVideoSourceError('VideoDecoder tidak tersedia.');
    }
    const support = await VideoDecoder.isConfigSupported({
      codec: video.codec,
      description: video.description,
      codedWidth: video.codedWidth || dimensions.width,
      codedHeight: video.codedHeight || dimensions.height,
    });
    if (!support.supported) throw new HudVideoSourceError('Codec video tidak didukung.');

    const samples = selectVideoSamplesForWindow(video.samples, 0, durationSeconds);
    if (samples.length === 0) {
      throw new HudVideoSourceError('Video tidak berisi frame yang bisa dibaca.');
    }

    let audioPlan: YearAudioPlan | null = null;
    if (demuxer.audio) {
      const audioSamples = selectAudioSamplesForWindow(demuxer.audio.samples, 0, durationSeconds);
      if (audioSamples.length > 0) audioPlan = { track: demuxer.audio, samples: audioSamples };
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
    decoder.configure({
      codec: video.codec,
      description: video.description,
      codedWidth: video.codedWidth || dimensions.width,
      codedHeight: video.codedHeight || dimensions.height,
      optimizeForLatency: true,
    });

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
    void feed().catch((cause) => {
      decodeError = decodeError ?? (cause instanceof Error ? cause : new Error(String(cause)));
      fedAll = true;
    });

    return {
      pipeline: 'demux',
      demuxer,
      audioPlan,
      async draw(context, offsetSec) {
        throwIfAborted(signal);
        const targetUs = Math.round(offsetSec * 1_000_000);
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
          paintYearVideoCover(
            context,
            hold,
            dimensions.width,
            dimensions.height,
            video.rotation,
            Math.max(1, Math.round(hold.displayWidth || hold.codedWidth || 1)),
            Math.max(1, Math.round(hold.displayHeight || hold.codedHeight || 1)),
          );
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
        demuxer.release();
      },
    };
  } catch (cause) {
    demuxer.release();
    throw cause;
  }
}

/** Silent fallback: seek a `<video>` element frame by frame. */
async function createYearVideoElementPainter(
  file: File,
  signal: AbortSignal | undefined,
  dimensions: { width: number; height: number },
): Promise<YearVideoPainter> {
  const url = URL.createObjectURL(file);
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
    demuxer: null,
    audioPlan: null,
    async draw(context, offsetSec) {
      throwIfAborted(signal);
      await seekYearVideoElement(element, offsetSec, signal);
      paintYearVideoCover(
        context,
        element,
        dimensions.width,
        dimensions.height,
        0,
        sourceWidth,
        sourceHeight,
      );
    },
    dispose() {
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    },
  };
}

/** Copies the source audio chunks into the muxer without re-encoding. */
async function muxYearVideoAudio(
  muxer: Muxer<StreamTarget>,
  demuxer: HudVideoDemuxer,
  plan: YearAudioPlan,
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

export function isYearVideoSupported(): boolean {
  return isFlyoverExportSupported();
}

/**
 * Renders the full recap clip at `720×1280` / 30 fps and muxes it into an MP4.
 * A photo background stays a still; gallery video is decoded frame by frame and
 * its AAC/Opus audio is passed through when the muxer accepts it.
 */
export async function exportYearVideoMp4({
  config,
  media = { kind: 'none' },
  signal,
  onProgress,
  onStage,
}: ExportYearVideoOptions): Promise<YearVideoExportResult> {
  const durationSeconds = resolveYearVideoDuration(config.template, config.plan.routes.length);
  const dimensions = { width: YEAR_VIDEO_WIDTH, height: YEAR_VIDEO_HEIGHT };
  const codec = await pickSupportedH264Codec(YEAR_VIDEO_FPS, YEAR_VIDEO_BITRATE, dimensions);
  if (!codec) throw new FlyoverExportUnsupportedError();

  onStage?.('preparing');

  const canvas = document.createElement('canvas');
  canvas.width = dimensions.width;
  canvas.height = dimensions.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Kanvas video tidak tersedia di perangkat ini.');

  let painter: YearVideoPainter | null = null;
  let photo: LoadedPhoto | null = null;

  try {
    if (media.kind === 'photo') {
      photo = await loadYearVideoPhoto(media.file);
    } else if (media.kind === 'video') {
      if (typeof VideoDecoder !== 'undefined') {
        try {
          painter = await createYearVideoDemuxPainter(
            media.file,
            durationSeconds,
            signal,
            dimensions,
          );
        } catch (cause) {
          // A cancelled export must not fall back to the <video> pipeline.
          if (signal?.aborted) throw new FlyoverExportAbortedError();
          painter = null;
          void cause;
        }
      }
      if (!painter) {
        painter = await createYearVideoElementPainter(media.file, signal, dimensions);
      }
    }

    throwIfAborted(signal);
    const audioPlan = painter?.audioPlan ?? null;
    const totalFrames = Math.max(1, Math.round(durationSeconds * YEAR_VIDEO_FPS));
    const frameDurationMicros = Math.round(1_000_000 / YEAR_VIDEO_FPS);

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
        frameRate: YEAR_VIDEO_FPS,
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

    let encoderError: Error | null = null;
    let encoder: VideoEncoder;
    try {
      encoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (cause) => {
          encoderError = cause instanceof Error ? cause : new Error(String(cause));
        },
      });
      encoder.configure(
        buildEncoderConfig(codec, YEAR_VIDEO_FPS, YEAR_VIDEO_BITRATE, dimensions),
      );
    } catch {
      throw new FlyoverExportUnsupportedError();
    }

    let audioIncluded = false;
    try {
      if (media.kind === 'video' && audioPlan) {
        try {
          if (!painter?.demuxer) throw new Error('Audio sumber tidak bisa dibaca.');
          audioIncluded = await muxYearVideoAudio(muxer, painter.demuxer, audioPlan, signal);
        } catch (cause) {
          if (signal?.aborted) throw new FlyoverExportAbortedError();
          audioIncluded = false;
          void cause;
        }
      }

      onStage?.('rendering');
      const videoShare = audioIncluded ? 0.9 : 1;
      const renderConfig: YearVideoRenderConfig = { ...config, media: null };

      for (let index = 0; index < totalFrames; index += 1) {
        throwIfAborted(signal);
        if (encoderError) throw encoderError;
        await waitForEncoderQueue(encoder, signal);

        const progress = totalFrames > 1 ? index / (totalFrames - 1) : 0;

        if (painter) {
          await painter.draw(context, progress * durationSeconds);
          paintYearVideoMediaScrim(context, dimensions.width, dimensions.height);
          drawYearVideoContent(context, dimensions.width, dimensions.height, progress, renderConfig);
        } else if (photo) {
          paintYearVideoCover(
            context,
            photo.source,
            dimensions.width,
            dimensions.height,
            0,
            photo.width,
            photo.height,
          );
          paintYearVideoMediaScrim(context, dimensions.width, dimensions.height);
          drawYearVideoContent(context, dimensions.width, dimensions.height, progress, renderConfig);
        } else {
          renderYearVideoFrame(context, dimensions.width, dimensions.height, progress, {
            ...renderConfig,
            background: 'dark',
          });
        }

        let videoFrame: VideoFrame | null = null;
        try {
          videoFrame = new VideoFrame(canvas, {
            timestamp: Math.round(index * frameDurationMicros),
            duration: frameDurationMicros,
          });
          encoder.encode(videoFrame, { keyFrame: index % YEAR_VIDEO_FPS === 0 });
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
        pipeline: painter ? painter.pipeline : 'none',
        durationSeconds,
      };
    } finally {
      if (encoder.state !== 'closed') encoder.close();
    }
  } finally {
    painter?.dispose();
    photo?.release();
    canvas.width = 0;
    canvas.height = 0;
  }
}
