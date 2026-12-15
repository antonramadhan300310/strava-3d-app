import maplibregl, { type SkySpecification } from 'maplibre-gl';
import { applyCleanAllmovaMapStyle } from './mapStyleSanitizer';
import { installTerrain, resolveMapStyle, type BaseMapStyle } from './mapStyle';
import type { MapProvider } from './mapProvider';
import type { LngLatEle } from './polyline';
import { isValidRouteCoordinates, normalizeRouteCoordinates } from './routeCoordinates';
import { drawRouteEndpointBadge } from './routeEndpoints';
import { SHARE_SIZES, type ShareSizeKey } from './shareCard';

const ROUTE_SOURCE_ID = 'share-poster-route';
const CASING_LAYER_ID = 'share-poster-casing';
const CORE_LAYER_ID = 'share-poster-core';
const TERRAIN_SOURCE_ID = 'share-poster-terrain';
const HILLSHADE_LAYER_ID = 'share-poster-hillshade';

/** Tilted camera that makes the map read as a 3D poster. */
const POSTER_PITCH = 50;
const POSTER_MAX_ZOOM = 16;
const STYLE_TIMEOUT_MS = 5000;
/** Tiles may still stream in after `fitBounds`; `idle` is the safe capture point. */
const IDLE_TIMEOUT_MS = 2500;
/** The route source is inline GeoJSON, but a style swap can still delay it. */
const ROUTE_SOURCE_TIMEOUT_MS = 2000;
/** Routes shorter than this would zoom into a single building, so pad the bounds. */
const MIN_BOUNDS_SPAN_METERS = 250;
const METERS_PER_DEGREE_LAT = 111_320;

/**
 * A bright blue sky gradient swallows the upper half of a pitched poster, so
 * the frame uses the poster ink instead and lets the 3D terrain fill the rest.
 */
const POSTER_SKY: SkySpecification = {
  'sky-color': '#0D1112',
  'sky-horizon-blend': 0.08,
  'horizon-color': '#1B2426',
  'horizon-fog-blend': 0.12,
  'fog-color': '#0D1112',
  'fog-ground-blend': 0.05,
};

/** Route band (fraction of the frame) left free by the poster typography. */
const ROUTE_BAND: Record<ShareSizeKey, { top: number; bottom: number }> = {
  feed: { top: 0.26, bottom: 0.6 },
  story: { top: 0.2, bottom: 0.65 },
};

export type SharePosterMapInput = {
  coordinates: LngLatEle[];
  size: ShareSizeKey;
  provider: MapProvider;
  /** Carries the user's live layer choice (Outdoor / Satelit HD) into the poster. */
  baseStyle?: BaseMapStyle;
};

/**
 * Renders the route on a tilted MapLibre view in a hidden container and
 * returns the captured frame, or `null` when the basemap cannot be read
 * (offline, blocked tiles, tainted WebGL buffer). The caller falls back to the
 * flat charcoal poster in that case.
 */
export async function captureSharePosterMap({
  coordinates,
  size,
  provider,
  baseStyle = 'outdoor',
}: SharePosterMapInput): Promise<HTMLCanvasElement | null> {
  if (typeof document === 'undefined') return null;

  // Satelit HD is assembled from a fetched overlay style, so resolve it before
  // the map exists: an offline failure returns null and the flat poster wins.
  let style: Awaited<ReturnType<typeof resolveMapStyle>>;
  try {
    style = await resolveMapStyle(provider, baseStyle);
  } catch {
    return null;
  }

  // Stored polylines are not always `[lng, lat]`; reuse the single parser that
  // also swaps a latitude-first row and drops out-of-range points, but never
  // re-guess the axis order of an already valid track.
  const points = isValidRouteCoordinates(coordinates)
    ? coordinates
    : normalizeRouteCoordinates(coordinates);
  const bounds = posterBounds(points);
  if (!bounds) return null;
  const bearing = routeBearing(points);

  const { width, height } = SHARE_SIZES[size];
  const container = document.createElement('div');
  container.setAttribute('aria-hidden', 'true');
  container.style.cssText = [
    'position:fixed',
    'top:0',
    'left:0',
    `width:${width}px`,
    `height:${height}px`,
    'opacity:0',
    'pointer-events:none',
    'z-index:-1',
  ].join(';');
  document.body.appendChild(container);

  // Read the laid-out size back: a zero-pixel container makes `fitBounds`
  // silently give up and leaves the camera on the initial zoom.
  const viewport = {
    width: container.clientWidth || width,
    height: container.clientHeight || height,
  };

  const map = new maplibregl.Map({
    container,
    style,
    center: bounds.getCenter(),
    zoom: 12,
    pitch: POSTER_PITCH,
    bearing,
    maxPitch: 85,
    interactive: false,
    attributionControl: false,
    // Render at the export resolution (the container is already 1080 px wide)
    // instead of a 3x device pixel ratio, which would quadruple the GPU buffer.
    pixelRatio: 1,
    // The WebGL buffer is cleared after each frame without this flag.
    preserveDrawingBuffer: true,
  });
  map.resize();

  let styleReady = false;
  const onStyleLoad = () => {
    styleReady = true;
    map.resize();
    applyCleanAllmovaMapStyle(map, { isSatellite: baseStyle === 'satellite' });
    applyPosterSky(map);
    installTerrain(map, provider, {
      source: TERRAIN_SOURCE_ID,
      hillshade: HILLSHADE_LAYER_ID,
    });
    installRouteLayers(map, points);
    raiseRouteLayers(map);
    frameRoute(map, points, bounds, bearing, viewport, size);
  };
  map.on('style.load', onStyleLoad);
  // Offline tile failures must stay quiet: the poster falls back to the flat card.
  map.on('error', () => undefined);

  try {
    await waitFor(map, 'load', STYLE_TIMEOUT_MS);
    // `load` can time out while the style itself is ready (slow sprites), and
    // `isStyleLoaded()` is already false during the first render, so only the
    // style event decides whether the frame is usable.
    if (!styleReady) return null;

    map.resize();
    frameRoute(map, points, bounds, bearing, viewport, size);
    map.triggerRepaint();
    // Wait for the map to settle *and* for the inline route source to be
    // parsed. A short route can reach `idle` before its line is uploaded to the
    // GPU, which is what produced a poster with buildings but no green line.
    await waitFor(map, 'idle', IDLE_TIMEOUT_MS);
    await waitForRouteSource(map, ROUTE_SOURCE_TIMEOUT_MS);
    raiseRouteLayers(map);
    map.triggerRepaint();
    await waitForAnimationFrames(2);

    const frame = copyCanvas(map);
    if (!frame) return null;
    drawEndpoints(frame, map, points);
    return frame;
  } catch {
    return null;
  } finally {
    map.off('style.load', onStyleLoad);
    map.remove();
    container.remove();
  }
}

function installRouteLayers(map: maplibregl.Map, points: LngLatEle[]) {
  if (!map.getSource(ROUTE_SOURCE_ID)) {
    map.addSource(ROUTE_SOURCE_ID, {
      type: 'geojson',
      data: {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: points.map(([lng, lat]) => [lng, lat]),
        },
      },
    });
  }
  if (!map.getLayer(CASING_LAYER_ID)) {
    map.addLayer({
      id: CASING_LAYER_ID,
      type: 'line',
      source: ROUTE_SOURCE_ID,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#0D1112',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 12, 14, 18, 18, 24],
        'line-opacity': 0.95,
      },
    });
  }
  if (!map.getLayer(CORE_LAYER_ID)) {
    map.addLayer({
      id: CORE_LAYER_ID,
      type: 'line',
      source: ROUTE_SOURCE_ID,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#B9F51E',
        'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 14, 11, 18, 15],
      },
    });
  }
}

/**
 * Route layers must sit above every basemap layer, including the 3D building
 * `fill-extrusion` layers and labels a style may add after our own layers.
 * `moveLayer` without a `beforeId` appends to the top; casing first, then core.
 */
function raiseRouteLayers(map: maplibregl.Map) {
  for (const id of [CASING_LAYER_ID, CORE_LAYER_ID]) {
    try {
      if (map.getLayer(id)) map.moveLayer(id);
    } catch {
      // A style swap in flight can remove the layer between the check and move.
    }
  }
}

/**
 * Validates and pads the route bounds. A one-kilometre track or a repeated
 * single point otherwise collapses to a zero-span box, which fits at max zoom
 * or drifts to the world view instead of the activity.
 */
function posterBounds(points: LngLatEle[]): maplibregl.LngLatBounds | null {
  if (points.length < 2) return null;

  const bounds = new maplibregl.LngLatBounds();
  for (const [lng, lat] of points) {
    if (Number.isFinite(lng) && Number.isFinite(lat)) bounds.extend([lng, lat]);
  }
  if (bounds.isEmpty()) return null;

  const sw = bounds.getSouthWest();
  const ne = bounds.getNorthEast();
  const minLatSpan = MIN_BOUNDS_SPAN_METERS / METERS_PER_DEGREE_LAT;
  const midLat = (sw.lat + ne.lat) / 2;
  const minLngSpan = minLatSpan / Math.max(Math.cos((midLat * Math.PI) / 180), 0.05);
  const padLat = Math.max(0, minLatSpan - (ne.lat - sw.lat)) / 2;
  const padLng = Math.max(0, minLngSpan - (ne.lng - sw.lng)) / 2;
  if (padLat > 0 || padLng > 0) {
    bounds.extend([sw.lng - padLng, sw.lat - padLat]);
    bounds.extend([ne.lng + padLng, ne.lat + padLat]);
  }
  return bounds;
}

/**
 * Locks the camera to the route band in one synchronous jump, then corrects
 * the pitch foreshortening with a bounded screen-space pass. Every step is
 * clamped so a bad projection can never leave the camera on the world view.
 */
function frameRoute(
  map: maplibregl.Map,
  points: LngLatEle[],
  bounds: maplibregl.LngLatBounds,
  bearing: number,
  viewport: { width: number; height: number },
  size: ShareSizeKey,
) {
  const free = ROUTE_BAND[size];
  const band = {
    left: viewport.width * 0.06,
    right: viewport.width * 0.94,
    top: viewport.height * free.top,
    bottom: viewport.height * free.bottom,
  };

  map.fitBounds(bounds, {
    padding: {
      top: band.top,
      bottom: viewport.height - band.bottom,
      left: band.left,
      right: viewport.width - band.right,
    },
    pitch: POSTER_PITCH,
    bearing,
    maxZoom: POSTER_MAX_ZOOM,
    duration: 0,
    animate: false,
    linear: true,
  });

  refineFrame(map, points, band, bearing);
}

function refineFrame(
  map: maplibregl.Map,
  points: LngLatEle[],
  band: { left: number; right: number; top: number; bottom: number },
  bearing: number,
) {
  for (let pass = 0; pass < 4; pass += 1) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [lng, lat] of points) {
      const point = map.project([lng, lat]);
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
      if (point.x < minX) minX = point.x;
      if (point.x > maxX) maxX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.y > maxY) maxY = point.y;
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;

    const scale = Math.min(
      (band.right - band.left) / Math.max(maxX - minX, 1),
      (band.bottom - band.top) / Math.max(maxY - minY, 1),
    );
    if (!Number.isFinite(scale) || scale <= 0) return;

    const dx = (minX + maxX) / 2 - (band.left + band.right) / 2;
    const dy = (minY + maxY) / 2 - (band.top + band.bottom) / 2;
    if (Math.abs(scale - 1) < 0.02 && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;

    const zoom = Math.min(
      Math.max(map.getZoom() + Math.log2(scale), map.getZoom() - 2),
      Math.min(map.getZoom() + 2, POSTER_MAX_ZOOM),
    );
    const centre = map.project(map.getCenter());
    map.jumpTo({
      center: map.unproject([centre.x + dx, centre.y + dy]),
      zoom,
      pitch: POSTER_PITCH,
      bearing,
    });
  }
}

/** Heading from the first fix to the last, so the route runs up the poster. */
function routeBearing(points: LngLatEle[]): number {
  const start = points[0];
  const end = points[points.length - 1];
  const deltaLng = ((end[0] - start[0]) * Math.PI) / 180;
  const lat1 = (start[1] * Math.PI) / 180;
  const lat2 = (end[1] * Math.PI) / 180;
  const y = Math.sin(deltaLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLng);
  const bearing = (Math.atan2(y, x) * 180) / Math.PI;
  if (!Number.isFinite(bearing)) return 0;
  // A loop that ends next to its start has no meaningful heading.
  if (Math.hypot(end[0] - start[0], end[1] - start[1]) < 1e-5) return 0;
  // Keep basemap labels upright: a southbound route runs down, not upside down.
  if (bearing > 90) return bearing - 180;
  if (bearing < -90) return bearing + 180;
  return bearing;
}

function applyPosterSky(map: maplibregl.Map) {
  if (typeof map.setSky !== 'function') return;
  try {
    map.setSky(POSTER_SKY);
  } catch {
    // A style that rejects the sky spec still renders the map itself.
  }
}

function drawEndpoints(frame: HTMLCanvasElement, map: maplibregl.Map, points: LngLatEle[]) {
  const ctx = frame.getContext('2d');
  if (!ctx) return;

  // `map.project` returns CSS pixels while the snapshot is the backing store.
  const scale = frame.width / Math.max(map.getCanvas().clientWidth, 1);
  const radius = Math.max(16, map.getCanvas().clientWidth * 0.026) * scale;
  const first = map.project([points[0][0], points[0][1]]);
  const last = map.project([points[points.length - 1][0], points[points.length - 1][1]]);

  drawRouteEndpointBadge(ctx, 'start', first.x * scale, first.y * scale, radius);
  drawRouteEndpointBadge(ctx, 'finish', last.x * scale, last.y * scale, radius * 1.1);
}

/** Copies the WebGL frame into a 2D canvas, or null when the buffer is tainted. */
function copyCanvas(map: maplibregl.Map): HTMLCanvasElement | null {
  const source = map.getCanvas();
  if (source.width === 0 || source.height === 0) return null;

  const snapshot = document.createElement('canvas');
  snapshot.width = source.width;
  snapshot.height = source.height;
  const ctx = snapshot.getContext('2d');
  if (!ctx) return null;

  try {
    ctx.drawImage(source, 0, 0);
    // Tiles served without CORS headers taint the buffer; this throws instead
    // of handing a blank poster to the export.
    snapshot.toDataURL('image/png');
  } catch {
    return null;
  }
  return snapshot;
}

function waitFor(map: maplibregl.Map, event: 'load' | 'idle', timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      map.off(event, finish);
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    map.once(event, finish);
  });
}

/**
 * Resolves once the route GeoJSON has been parsed and uploaded, or after the
 * timeout. Waiting on `sourcedata` rather than `idle` alone covers the case
 * where the map settles before the inline source is ready.
 */
function waitForRouteSource(map: maplibregl.Map, timeoutMs: number): Promise<void> {
  if (map.getSource(ROUTE_SOURCE_ID) && map.isSourceLoaded(ROUTE_SOURCE_ID)) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      map.off('sourcedata', onSourceData);
      window.clearTimeout(timer);
      resolve();
    };
    const onSourceData = () => {
      if (map.getSource(ROUTE_SOURCE_ID) && map.isSourceLoaded(ROUTE_SOURCE_ID)) finish();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    map.on('sourcedata', onSourceData);
  });
}

/** Lets the compositor paint the repainted frame before reading the buffer. */
function waitForAnimationFrames(count: number): Promise<void> {
  if (typeof requestAnimationFrame === 'undefined') {
    return new Promise((resolve) => window.setTimeout(resolve, 16 * count));
  }
  return new Promise((resolve) => {
    let remaining = count;
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
