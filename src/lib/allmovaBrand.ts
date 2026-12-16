/**
 * Single source of truth for the ALLMOVA brand mark.
 *
 * The mark is pure SVG/Canvas so the same geometry drives the React logo, the
 * share poster, the transparent stickers and the MP4 watermark. Nothing here
 * touches native code or adds a dependency, so it ships over OTA.
 */

export const ALLMOVA_LIME = '#B9F51E';
export const ALLMOVA_LIME_HOVER = '#A5E012';
export const ALLMOVA_LIME_BRIGHT = '#D5FF24';
export const ALLMOVA_LIME_DEEP = '#69D900';
export const ALLMOVA_CHARCOAL = '#0D1112';
export const ALLMOVA_SURFACE = '#151B1D';
export const ALLMOVA_OLIVE = '#1E2E16';
export const ALLMOVA_WHITE = '#FFFFFF';
export const ALLMOVA_WHITE_SHADE = '#D9E0E2';

export const ALLMOVA_WORDMARK = 'ΛLLMOVA';
export const ALLMOVA_WORDMARK_LETTERS = 'LLMOVA';
export const ALLMOVA_TAGLINE = 'EVERY MOVE MATTERS.';

/** Square canvas the standalone icon is centred in. */
export const ALLMOVA_MARK_VIEWBOX = 512;

/** Tight bounding box of the artwork inside the 512 × 512 icon canvas. */
export const ALLMOVA_MARK_CONTENT = { x: 45, y: 80, width: 435, height: 285 } as const;

export const ALLMOVA_MARK_LIME_PATHS = [
  'M105 290 L230 95 Q240 80 256 80 L285 80 L345 174 L300 174 L258 119 L165 290 Z',
  'M45 365 C130 260 240 215 440 180 C465 176 480 185 452 198 C280 245 170 290 135 365 Z',
] as const;

export const ALLMOVA_MARK_WHITE_PATHS = [
  'M160 365 L248 270 L285 310 L245 365 Z',
  'M290 240 L390 365 L335 365 L270 280 Z',
] as const;

/**
 * Per-path boxes so the canvas gradient matches SVG `objectBoundingBox`
 * behaviour: each shape gets the full lime/white ramp, not a slice of a
 * gradient shared by the whole artwork.
 */
const MARK_LIME_BOXES = [
  { x: 105, y: 80, width: 240, height: 210 },
  { x: 45, y: 176, width: 435, height: 189 },
] as const;

const MARK_WHITE_BOXES = [
  { x: 160, y: 270, width: 125, height: 95 },
  { x: 270, y: 240, width: 120, height: 125 },
] as const;

/** Lockup boxes used by the SVG component and the canvas watermark. */
export const ALLMOVA_COMPACT_BOX = { width: 300, height: 64 } as const;
export const ALLMOVA_FULL_BOX = { width: 380, height: 120 } as const;

export type AllmovaLogoVariant = 'full' | 'compact' | 'icon-only';

const FALLBACK_FONT_STACK =
  '"Plus Jakarta Sans","Segoe UI",Roboto,system-ui,-apple-system,sans-serif';

let cachedCanvasFontStack: string | null = null;

/**
 * Canvas cannot resolve CSS variables, so the next/font family name is read
 * from the document once and reused for every frame of a video export.
 */
export function allmovaFontStack(): string {
  if (cachedCanvasFontStack) return cachedCanvasFontStack;
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return FALLBACK_FONT_STACK;
  }
  const family = getComputedStyle(document.body)
    .getPropertyValue('--font-plus-jakarta')
    .trim();
  cachedCanvasFontStack = family
    ? `${family},${FALLBACK_FONT_STACK}`
    : FALLBACK_FONT_STACK;
  return cachedCanvasFontStack;
}

export type AllmovaMarkSvgOptions = {
  /** Rendered pixel size of the square icon. */
  size?: number;
  className?: string;
  title?: string;
  /** Keeps gradient ids unique when several marks share a document. */
  idPrefix?: string;
  /** Draws the charcoal rounded tile behind the mark (favicon / app icon). */
  tile?: boolean;
};

/** Serialises the icon to an SVG string for data URLs and non-React callers. */
export function allmovaMarkSvg(options: AllmovaMarkSvgOptions = {}): string {
  const {
    size = ALLMOVA_MARK_VIEWBOX,
    className,
    title = 'ALLMOVA',
    idPrefix = 'allmova-mark',
    tile = false,
  } = options;
  const limeId = `${idPrefix}-lime`;
  const whiteId = `${idPrefix}-white`;
  const offsetX = (ALLMOVA_MARK_VIEWBOX - ALLMOVA_MARK_CONTENT.width) / 2;
  const offsetY = (ALLMOVA_MARK_VIEWBOX - ALLMOVA_MARK_CONTENT.height) / 2;
  const content = [
    ...ALLMOVA_MARK_LIME_PATHS.map((d) => `<path d="${d}" fill="url(#${limeId})"/>`),
    ...ALLMOVA_MARK_WHITE_PATHS.map((d) => `<path d="${d}" fill="url(#${whiteId})"/>`),
  ].join('');
  const tileRect = tile
    ? `<rect width="${ALLMOVA_MARK_VIEWBOX}" height="${ALLMOVA_MARK_VIEWBOX}" rx="112" fill="${ALLMOVA_CHARCOAL}"/>`
    : '';

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ALLMOVA_MARK_VIEWBOX} ${ALLMOVA_MARK_VIEWBOX}" width="${size}" height="${size}"`,
    className ? ` class="${className}"` : '',
    ` role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    '<defs>',
    `<linearGradient id="${limeId}" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${ALLMOVA_LIME_BRIGHT}"/>`,
    `<stop offset="100%" stop-color="${ALLMOVA_LIME_DEEP}"/>`,
    '</linearGradient>',
    `<linearGradient id="${whiteId}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${ALLMOVA_WHITE}"/>`,
    `<stop offset="100%" stop-color="${ALLMOVA_WHITE_SHADE}"/>`,
    '</linearGradient>',
    '</defs>',
    tileRect,
    `<svg x="${offsetX}" y="${offsetY}" width="${ALLMOVA_MARK_CONTENT.width}" height="${ALLMOVA_MARK_CONTENT.height}" viewBox="${ALLMOVA_MARK_CONTENT.x} ${ALLMOVA_MARK_CONTENT.y} ${ALLMOVA_MARK_CONTENT.width} ${ALLMOVA_MARK_CONTENT.height}">${content}</svg>`,
    '</svg>',
  ].join('');
}

let cachedMarkDataUrl: string | null = null;

/** `data:` URL of the icon, handy for `<img>`, canvas and share sheets. */
export function allmovaMarkDataUrl(): string {
  if (!cachedMarkDataUrl) {
    cachedMarkDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      allmovaMarkSvg(),
    )}`;
  }
  return cachedMarkDataUrl;
}

type MarkPaths = { lime: Path2D[]; white: Path2D[] };

let cachedMarkPaths: MarkPaths | null = null;

function markPaths(): MarkPaths {
  if (!cachedMarkPaths) {
    cachedMarkPaths = {
      lime: ALLMOVA_MARK_LIME_PATHS.map((d) => new Path2D(d)),
      white: ALLMOVA_MARK_WHITE_PATHS.map((d) => new Path2D(d)),
    };
  }
  return cachedMarkPaths;
}

/**
 * Draws the icon into a box, centred and aspect-fit. `color` swaps the lime
 * gradient for a flat fill (used by monochrome sticker variants).
 */
export function drawAllmovaMarkOnCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  color?: string,
) {
  const { x: contentX, y: contentY, width: contentWidth, height: contentHeight } =
    ALLMOVA_MARK_CONTENT;
  const scale = Math.min(width / contentWidth, height / contentHeight);
  const drawnWidth = contentWidth * scale;
  const drawnHeight = contentHeight * scale;

  ctx.save();
  ctx.translate(x + (width - drawnWidth) / 2, y + (height - drawnHeight) / 2);
  ctx.scale(scale, scale);
  ctx.translate(-contentX, -contentY);

  const paths = markPaths();

  if (color) {
    ctx.fillStyle = color;
    for (const path of paths.lime) ctx.fill(path);
    for (const path of paths.white) ctx.fill(path);
  } else {
    paths.lime.forEach((path, index) => {
      const box = MARK_LIME_BOXES[index];
      const gradient = ctx.createLinearGradient(
        box.x,
        box.y,
        box.x + box.width,
        box.y + box.height,
      );
      gradient.addColorStop(0, ALLMOVA_LIME_BRIGHT);
      gradient.addColorStop(1, ALLMOVA_LIME_DEEP);
      ctx.fillStyle = gradient;
      ctx.fill(path);
    });

    paths.white.forEach((path, index) => {
      const box = MARK_WHITE_BOXES[index];
      const gradient = ctx.createLinearGradient(box.x, box.y, box.x, box.y + box.height);
      gradient.addColorStop(0, ALLMOVA_WHITE);
      gradient.addColorStop(1, ALLMOVA_WHITE_SHADE);
      ctx.fillStyle = gradient;
      ctx.fill(path);
    });
  }

  ctx.restore();
}

/** Lambda is drawn as a path so it never depends on Greek glyph coverage. */
export function allmovaLambdaPath(size: number): string {
  const width = size * 0.62;
  const height = size * 0.7;
  const thickness = size * 0.15;
  return [
    'M0 0',
    `L${width / 2} ${-height}`,
    `L${width} 0`,
    `L${width - thickness} 0`,
    `L${width / 2} ${-height * 0.5}`,
    `L${thickness} 0`,
    'Z',
  ].join(' ');
}

function drawWordmark(
  ctx: CanvasRenderingContext2D,
  size: number,
  color: string,
) {
  const width = size * 0.62;
  const height = size * 0.7;
  const thickness = size * 0.15;

  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(width / 2, -height);
  ctx.lineTo(width, 0);
  ctx.lineTo(width - thickness, 0);
  ctx.lineTo(width / 2, -height * 0.5);
  ctx.lineTo(thickness, 0);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();

  ctx.fillText(ALLMOVA_WORDMARK_LETTERS, width + size * 0.04, 0);
}

function drawTrackedTagline(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  color: string,
) {
  const text = ALLMOVA_TAGLINE;
  const moveStart = text.indexOf('MOVE');
  const moveEnd = moveStart + 'MOVE'.length;
  const tracking = 4.5 * scale;

  ctx.save();
  ctx.font = `700 ${12 * scale}px ${allmovaFontStack()}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let cursor = x;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    ctx.fillStyle = index >= moveStart && index < moveEnd ? ALLMOVA_LIME : color;
    ctx.fillText(char, cursor, y);
    cursor += ctx.measureText(char).width + tracking;
  }
  ctx.restore();
}

export type AllmovaLogoDrawOptions = {
  variant?: AllmovaLogoVariant;
  /** Multiplied into the current `globalAlpha`; 0.78 for the video watermark. */
  opacity?: number;
  /** Flat fill for the icon instead of the lime/white gradients. */
  markColor?: string;
  wordmarkColor?: string;
  taglineColor?: string;
};

/**
 * Draws the vector logo onto an HTML5 canvas. `scale` is relative to the
 * compact lockup box (300 × 64), which is what the watermark metrics use.
 */
export function drawAllmovaLogoOnCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  options: AllmovaLogoDrawOptions = {},
) {
  const {
    variant = 'full',
    opacity = 1,
    markColor,
    wordmarkColor = ALLMOVA_WHITE,
    taglineColor = ALLMOVA_WHITE,
  } = options;

  ctx.save();
  ctx.globalAlpha *= opacity;

  if (variant === 'icon-only') {
    drawAllmovaMarkOnCanvas(ctx, x, y, 64 * scale, 64 * scale, markColor);
    ctx.restore();
    return;
  }

  const isFull = variant === 'full';
  const layout = isFull
    ? { markY: 10, markWidth: 108, markHeight: 72, wordX: 120, baseline: 68, size: 52 }
    : { markY: 4, markWidth: 84, markHeight: 56, wordX: 100, baseline: 48, size: 40 };

  drawAllmovaMarkOnCanvas(
    ctx,
    x,
    y + layout.markY * scale,
    layout.markWidth * scale,
    layout.markHeight * scale,
    markColor,
  );

  ctx.save();
  ctx.translate(x + layout.wordX * scale, y + layout.baseline * scale);
  ctx.transform(1, 0, -0.1405, 1, 0, 0);
  ctx.font = `800 ${layout.size * scale}px ${allmovaFontStack()}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  drawWordmark(ctx, layout.size * scale, wordmarkColor);
  ctx.restore();

  if (isFull) {
    drawTrackedTagline(ctx, x + 122 * scale, y + 102 * scale, scale, taglineColor);
  }

  ctx.restore();
}
