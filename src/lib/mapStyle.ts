import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { MapProvider } from './mapProvider';

export const BASE_MAP_STYLE_STORAGE_KEY = 'tracker3d_base_map_style';

/**
 * Older builds offered a second base layer and stored the choice under this
 * key. That layer no longer exists, so a stale value is dropped and the map
 * always starts on Outdoor instead of resolving a style the app does not build.
 */
export function clearLegacyBaseMapStyle(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(BASE_MAP_STYLE_STORAGE_KEY);
  } catch {
    // Storage can be blocked (private mode); Outdoor is the only style anyway.
  }
}

const MAPTILER_KEY = process.env.NEXT_PUBLIC_MAPTILER_KEY ?? '';
export const hasMaptilerKey = MAPTILER_KEY.length > 0;

const MAPTILER_OUTDOOR_STYLE = `https://api.maptiler.com/maps/outdoor-v2/style.json?key=${MAPTILER_KEY}`;
const MAPTILER_TERRAIN_URL = `https://api.maptiler.com/tiles/terrain-rgb-v2/tiles.json?key=${MAPTILER_KEY}`;

/** Free vector basemap used by the Open Data stack. */
const OPEN_DATA_OUTDOOR_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const AWS_TERRAIN_TILES =
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

/** Exposed so Offline Maps can download the same DEM the live map renders. */
export const OPEN_DATA_TERRAIN_TILE_TEMPLATE = AWS_TERRAIN_TILES;
export const MAPTILER_TERRAIN_TILEJSON = MAPTILER_TERRAIN_URL;

export const TERRAIN_EXAGGERATION = 1.5;

export const FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#0D1112' } }],
};

/**
 * Style handed to `new maplibregl.Map()` / `setStyle()`.
 *
 * The Open Data stack renders the OpenFreeMap vector map; MapTiler swaps in its
 * Outdoor style and falls back to a flat dark background without a key.
 */
export function initialMapStyle(provider: MapProvider): string | StyleSpecification {
  if (provider === 'maptiler') {
    return hasMaptilerKey ? MAPTILER_OUTDOOR_STYLE : FALLBACK_STYLE;
  }
  return OPEN_DATA_OUTDOOR_STYLE;
}

/**
 * Installs the DEM, 3D terrain and a soft hillshade on top of whichever base
 * style is loaded. Called from `style.load`, because `setStyle` drops them.
 */
export function installTerrain(
  map: MapLibreMap,
  provider: MapProvider,
  ids: { source: string; hillshade: string },
): void {
  try {
    if (!map.getSource(ids.source)) {
      if (provider === 'maptiler') {
        if (!hasMaptilerKey) return;
        map.addSource(ids.source, {
          type: 'raster-dem',
          url: MAPTILER_TERRAIN_URL,
          tileSize: 256,
        });
      } else {
        map.addSource(ids.source, {
          type: 'raster-dem',
          encoding: 'terrarium',
          tiles: [AWS_TERRAIN_TILES],
          tileSize: 256,
          maxzoom: 15,
        });
      }
    }

    map.setTerrain({ source: ids.source, exaggeration: TERRAIN_EXAGGERATION });

    if (!map.getLayer(ids.hillshade)) {
      const firstSymbol = map.getStyle()?.layers?.find((layer) => layer.type === 'symbol');
      map.addLayer(
        {
          id: ids.hillshade,
          type: 'hillshade',
          source: ids.source,
          paint: {
            'hillshade-exaggeration': 0.45,
            'hillshade-shadow-color': '#0D1112',
            'hillshade-highlight-color': '#ffffff',
            'hillshade-accent-color': '#94a3b8',
          },
        },
        firstSymbol?.id,
      );
    }
  } catch {
    // Terrain is a progressive enhancement: the map stays usable without it.
  }
}
