/**
 * "Video Rekap Tahunan" renderer + 9:16 MP4 exporter.
 *
 * Two cinematic templates share the same pure plan (`yearVideoPlan.ts`) and the
 * same WebCodecs + `mp4-muxer` pipeline the HUD / flyover exporters use:
 *
 *  - `route-grid` (12 s): liquid year fill, running total KM and the rider's own
 *    GPS mini-routes filling the top and bottom bands, then the year's stats.
 *  - `editorial-journey` (15 s): every route drawn chronologically on top of the
 *    previous ones, cumulative counters and milestone titles, closing on a
 *    zoom-out with the longest route lit up.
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
  formatYearVideoKm,
  interpolateYearVideoCumulative,
  selectYearVideoGridRoutes,
  yearVideoRouteAtProgress,
  type YearVideoCumulativePoint,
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

export type YearVideoTemplateMeta = { label: string; hint: string };

export const YEAR_VIDEO_TEMPLATES: Record<YearVideoTemplate, YearVideoTemplateMeta> = {
  'route-grid': {
    label: 'Route Grid',
    hint: 'Tahun liquid, KM berjalan, grid rute GPS',
  },
  'editorial-journey': {
    label: 'Editorial Journey',
    hint: 'Rute menumpuk kronologis + momen sorotan',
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
    line: '#D9381E',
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
  context.font = font(options.size, options.weight ?? 600);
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
) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || radius <= 0) return;
  context.save();
  context.globalAlpha *= alpha;
  context.fillStyle = color;
  context.shadowColor = color;
  context.shadowBlur = radius * 3;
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

/** Share of the clip that lays the routes down before the zoom-out. */
const EDITORIAL_GATHER_END = 0.75;
/** Most recent routes kept in the pseudo-depth stack; older ones fall away. */
const EDITORIAL_STACK_MAX = 40;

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
}

function findMilestone(plan: YearVideoPlan, routeIndex: number): YearVideoMilestone | null {
  for (const milestone of plan.milestones) {
    if (milestone.routeIndex === routeIndex) return milestone;
  }
  return null;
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
  const active = yearVideoRouteAtProgress(plan, gather);

  const zoom = 1 - 0.22 * smoothstep(0, 1, finale);
  const centerX = width / 2;
  const centerY = lerp(DESIGN_HEIGHT * 0.4, DESIGN_HEIGHT * 0.37, smoothstep(0, 1, finale)) * unit;
  const radius = 224 * unit * zoom;
  const stackStart = Math.max(0, plan.routes.length - EDITORIAL_STACK_MAX);
  const gathering = finale <= 0;
  const glow = withAlpha(theme.line, 0.55);

  for (let index = stackStart; index < plan.routes.length; index += 1) {
    const route = plan.routes[index];
    if (gathering && active.index >= 0 && route.index > active.index) continue;
    const isCurrent = gathering && route.index === active.index;
    const reveal = isCurrent ? Math.max(0.02, active.fraction) : 1;
    const stroke = strokeRoute(context, route.points, centerX, centerY, radius, {
      color: isCurrent ? theme.line : theme.muted,
      lineWidth: isCurrent ? 4.4 : 1.8,
      reveal,
      alpha: isCurrent ? 1 : 0.55,
      glow: isCurrent ? glow : undefined,
    });
    if (isCurrent && stroke.drawn) {
      drawRouteHead(context, stroke.endX, stroke.endY, 6 * unit, theme.line);
    }
  }

  const longest = plan.longestRouteIndex >= 0 ? plan.routes[plan.longestRouteIndex] : null;
  if (longest && finale > 0.02) {
    const reveal = smoothstep(0.08, 0.82, finale);
    const stroke = strokeRoute(context, longest.points, centerX, centerY, radius, {
      color: theme.line,
      lineWidth: 4.6,
      reveal,
      alpha: 1,
      glow,
    });
    if (stroke.drawn) drawRouteHead(context, stroke.endX, stroke.endY, 6.4 * unit, theme.line);
  }

  drawText(context, String(plan.year), 40 * unit, 86 * unit, {
    size: 34 * unit,
    weight: 800,
    color: theme.text,
    align: 'left',
  });
  drawText(context, 'YEAR IN SPORT', 40 * unit, 116 * unit, {
    size: 13 * unit,
    weight: 700,
    color: theme.muted,
    align: 'left',
  });

  const monthAlpha = 1 - smoothstep(0, 0.14, finale);
  if (monthAlpha > 0.01) {
    const counter = interpolateYearVideoCumulative(plan, gather);
    const label = counter?.monthLabel ?? 'JAN';
    drawText(context, label, 680 * unit, 84 * unit, {
      size: 60 * unit,
      weight: 800,
      color: theme.text,
      align: 'right',
      alpha: monthAlpha,
    });
    context.save();
    context.globalAlpha *= monthAlpha;
    context.fillStyle = theme.line;
    context.fillRect(548 * unit, 116 * unit, 132 * unit, 3.4 * unit);
    context.restore();
  }

  const longestAlpha = smoothstep(0.16, 0.36, finale);
  if (longest && longestAlpha > 0.01) {
    drawText(context, longest.dayLabel, 680 * unit, 84 * unit, {
      size: 44 * unit,
      weight: 800,
      color: theme.line,
      align: 'right',
      alpha: longestAlpha,
    });
    drawText(context, `${formatYearVideoKm(longest.distanceKm)} KM`, 680 * unit, 118 * unit, {
      size: 22 * unit,
      weight: 700,
      color: theme.muted,
      align: 'right',
      alpha: longestAlpha,
    });
    drawText(context, 'RUTE TERJAUH', 680 * unit, 46 * unit, {
      size: 12 * unit,
      weight: 700,
      color: theme.muted,
      align: 'right',
      alpha: longestAlpha,
    });
  }

  const milestone = gathering && active.index >= 0 ? findMilestone(plan, active.index) : null;
  if (milestone) {
    const fadeIn = clamp((active.fraction - 0.05) / 0.18, 0, 1);
    const fadeOut = clamp((0.94 - active.fraction) / 0.18, 0, 1);
    const milestoneAlpha =
      Math.min(fadeIn, fadeOut) * (1 - smoothstep(0, 0.18, finale));
    if (milestoneAlpha > 0.01) {
      drawText(context, milestone.title.toUpperCase(), width / 2, 902 * unit, {
        size: 25 * unit,
        weight: 800,
        color: theme.line,
        alpha: milestoneAlpha,
        maxWidth: width - 140 * unit,
      });
      drawText(context, milestone.label, width / 2, 934 * unit, {
        size: 16 * unit,
        weight: 700,
        color: theme.muted,
        alpha: milestoneAlpha,
      });
    }
  }

  const counterProgress = finale > 0 ? 1 : gather;
  const cumulative: YearVideoCumulativePoint | null =
    interpolateYearVideoCumulative(plan, counterProgress);

  if (cumulative) {
    drawText(context, 'TOTAL JARAK', width / 2, 972 * unit, {
      size: 13 * unit,
      weight: 700,
      color: theme.muted,
    });
    drawText(context, formatYearVideoKm(cumulative.cumulativeKm), width / 2, 1052 * unit, {
      size: 126 * unit,
      weight: 800,
      color: theme.text,
    });
    drawText(
      context,
      `${formatInteger(cumulative.cumulativeActivities)} Sesi · ${formatHours(
        cumulative.cumulativeHours,
      )} Jam · ${formatInteger(cumulative.cumulativeElevationM)} m`,
      width / 2,
      1122 * unit,
      {
        size: 23 * unit,
        weight: 600,
        color: theme.muted,
        maxWidth: width - 150 * unit,
      },
    );
  }

  context.save();
  context.fillStyle = withAlpha(theme.text === '#FFFFFF' ? '#FFFFFF' : '#1C1917', 0.12);
  context.fillRect(40 * unit, 1252 * unit, 640 * unit, 2.6 * unit);
  context.fillStyle = theme.line;
  context.fillRect(40 * unit, 1252 * unit, 640 * unit * clamp(progress, 0, 1), 2.6 * unit);
  context.restore();

  drawYearWatermark(context, width, height, {
    opacity: 0.88,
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
  const durationSeconds = YEAR_VIDEO_DURATIONS[config.template];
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
