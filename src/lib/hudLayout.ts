/**
 * Adaptive HUD layout + auto-contrast maths for the borderless HUD video.
 *
 * The exporter used to author the HUD in a fixed 720×1280 design space and
 * scale it down, which squashed every metric into a narrow column when the
 * footage was landscape. This module derives the geometry from the real canvas
 * size instead: one size unit `u` (1 at the 720 px reference side), an aspect
 * bucket, a gauge radius and safe margins that keep the middle 60–70 % clear
 * without ever clipping an edge element.
 *
 * It also owns the pure half of the local-luminance auto-contrast: the caller
 * hands in the raw RGBA pixels of a tiny 32×32 copy of the frame, and gets back
 * which of the four HUD corners need a dark halo.
 *
 * DOM- and canvas-free on purpose so `scripts/hud-highlights.test.mjs` can
 * import the real file.
 */

export type HudAspect = 'portrait' | 'landscape' | 'square';

/** The two borderless presets, kept free of the exporter's heavy imports. */
export type HudPresetId = 'cockpit' | 'minimal';

export type HudLayout = {
  width: number;
  height: number;
  aspect: HudAspect;
  /** Size unit; 1 at the 720 px reference side. */
  u: number;
  /** Font multiplier, slightly tighter on landscape footage. */
  fontScale: number;
  /** Safe margin from every edge. */
  margin: number;
  gaugeRadius: number;
  gaugeCenterY: number;
  /** Baseline of the thin route progress line at the bottom edge. */
  progressY: number;
};

export const HUD_ZONES = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'] as const;
export type HudZone = (typeof HUD_ZONES)[number];
export type HudZoneLuminance = Record<HudZone, number>;
export type HudContrastZones = Record<HudZone, boolean>;

/** Width of the scratch copy the luminance is sampled from. */
export const HUD_LUMINANCE_SAMPLE_SIZE = 32;
/** Above this average relative luminance a corner gets the dark halo. */
export const HUD_LUMINANCE_THRESHOLD = 0.62;
export const HUD_HALO_SHADOW_COLOR = 'rgba(0, 0, 0, 0.92)';

const REFERENCE_SIDE = 720;
const REFERENCE_GAUGE_RADIUS_RATIO = 310 / REFERENCE_SIDE;
const REFERENCE_GAUGE_CENTER_RATIO = 650 / 1280;
const LANDSCAPE_GAUGE_RADIUS_RATIO = 0.3;
const LANDSCAPE_FONT_SCALE = 0.82;
/** Wider than 1.12 or taller than 1/1.12 is no longer a square clip. */
const ASPECT_TOLERANCE = 1.12;

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function detectHudAspect(width: number, height: number): HudAspect {
  const w = Math.max(1, finiteOrNull(width) ?? 0);
  const h = Math.max(1, finiteOrNull(height) ?? 0);
  const ratio = w / h;
  if (ratio > ASPECT_TOLERANCE) return 'landscape';
  if (ratio < 1 / ASPECT_TOLERANCE) return 'portrait';
  return 'square';
}

/** Geometry for one output canvas; portrait/square reproduce the old design. */
export function hudLayoutFor(width: number, height: number): HudLayout {
  const w = Math.max(2, Math.round(finiteOrNull(width) ?? 0) || 2);
  const h = Math.max(2, Math.round(finiteOrNull(height) ?? 0) || 2);
  const aspect = detectHudAspect(w, h);
  const side = Math.min(w, h);
  const u = side / REFERENCE_SIDE;
  const landscape = aspect === 'landscape';

  return {
    width: w,
    height: h,
    aspect,
    u,
    fontScale: landscape ? u * LANDSCAPE_FONT_SCALE : u,
    margin: Math.round(56 * u),
    gaugeRadius:
      side * (landscape ? LANDSCAPE_GAUGE_RADIUS_RATIO : REFERENCE_GAUGE_RADIUS_RATIO),
    gaugeCenterY: h * REFERENCE_GAUGE_CENTER_RATIO,
    progressY: h - 18 * u,
  };
}

/**
 * Average relative luminance (0 → 1) of the four corner quadrants of a small
 * RGBA sample. A malformed buffer resolves to zeros so the caller keeps the
 * plain white text instead of guessing.
 */
export function hudZoneLuminance(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
): HudZoneLuminance {
  const zones: HudZoneLuminance = { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 };
  const w = Math.floor(finiteOrNull(width) ?? 0);
  const h = Math.floor(finiteOrNull(height) ?? 0);
  if (w <= 0 || h <= 0 || pixels.length < w * h * 4) return zones;

  const sums = { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 };
  const counts = { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 };
  const halfWidth = w / 2;
  const halfHeight = h / 2;

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const index = (y * w + x) * 4;
      const luminance =
        (0.2126 * (pixels[index] as number) +
          0.7152 * (pixels[index + 1] as number) +
          0.0722 * (pixels[index + 2] as number)) /
        255;
      const zone: HudZone =
        y < halfHeight
          ? x < halfWidth
            ? 'topLeft'
            : 'topRight'
          : x < halfWidth
            ? 'bottomLeft'
            : 'bottomRight';
      sums[zone] += luminance;
      counts[zone] += 1;
    }
  }

  for (const zone of HUD_ZONES) {
    zones[zone] = counts[zone] > 0 ? sums[zone] / counts[zone] : 0;
  }
  return zones;
}

/** Corners whose footage is too bright for white text without a halo. */
export function resolveHudContrastZones(
  luminance: HudZoneLuminance | null | undefined,
  threshold: number = HUD_LUMINANCE_THRESHOLD,
): HudContrastZones {
  const limit = clamp(finiteOrNull(threshold) ?? HUD_LUMINANCE_THRESHOLD, 0, 1);
  const read = (zone: HudZone) => {
    const value = finiteOrNull(luminance?.[zone]) ?? 0;
    return value > limit;
  };
  return {
    topLeft: read('topLeft'),
    topRight: read('topRight'),
    bottomLeft: read('bottomLeft'),
    bottomRight: read('bottomRight'),
  };
}

export function hudContrastActive(zones: HudContrastZones | null | undefined): boolean {
  if (!zones) return false;
  return HUD_ZONES.some((zone) => zones[zone]);
}

/** Thin, sharp halo for one corner; `null` keeps the plain soft overlay text. */
export function hudContrastShadow(
  active: boolean,
  scale = 1,
): { color: string; blur: number; offsetY: number } | null {
  if (!active) return null;
  const safeScale = Math.max(0.25, finiteOrNull(scale) ?? 1);
  return {
    color: HUD_HALO_SHADOW_COLOR,
    blur: Math.max(3, 7 * safeScale),
    offsetY: 0,
  };
}

/**
 * Preset suggestion for one sport: cycling and hiking read best with the edge
 * gauges (speed / grade + elevation), running and walking with the quiet
 * bottom band.
 */
export function recommendHudPreset(sportType: string): HudPresetId {
  const sport = (sportType ?? '').trim().toLowerCase();
  if (sport === 'run' || sport === 'running' || sport === 'walking' || sport === 'walk') {
    return 'minimal';
  }
  return 'cockpit';
}
