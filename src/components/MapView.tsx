'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { LocateFixed, Mountain, Square, Download, WifiOff } from 'lucide-react';
import { toLngLatEle, type LngLat, type LngLatEle } from '@/lib/polyline';
import { gpsBadgeText, gpsQuality, type GpsQuality } from '@/lib/metrics';
import { applySky } from '@/lib/mapSky';
import { MAP_PROVIDER_LABELS, type MapProvider } from '@/lib/mapProvider';
import { createActivityMarkerElement } from '@/lib/activityMarker';
import type { ActivityType } from '@/lib/valhalla';
import { registerOfflineMapProtocol, offlineRequestTransform } from '@/lib/offlineMaps';
import { hasOfflineRegions } from '@/lib/offlineMapStorage';
import type { Bounds } from '@/lib/tileMath';
import {
  ESRI_SATELLITE_SOURCE_ID,
  hasMaptilerKey,
  initialMapStyle,
  installTerrain,
  readBaseMapStyle,
  resolveMapStyle,
  subscribeBaseMapStyle,
  writeBaseMapStyle,
  type BaseMapStyle,
} from '@/lib/mapStyle';
import MapLayerSwitcher from '@/components/MapLayerSwitcher';
import {
  HEATMAP_CASING_LAYER_ID,
  HEATMAP_CORE_LAYER_ID,
  HEATMAP_GLOW_LAYER_ID,
  HEATMAP_LINES_SOURCE_ID,
  heatmapCasingPaint,
  heatmapCorePaint,
  heatmapGlowPaint,
} from '@/lib/heatmapRenderer';
import {
  applyCleanAllmovaMapStyle,
  resetCleanAllmovaMapStyleSnapshots,
} from '@/lib/mapStyleSanitizer';
import { updateRouteEndpointMarkers } from '@/lib/routeEndpoints';
import { createGuideEndpointElement } from '@/lib/guideRoute';
import { isValidLngLat } from '@/lib/routeCoordinates';
import type { RouteSegmentForMap } from '@/lib/routeSegments';
import 'maplibre-gl/dist/maplibre-gl.css';

const TERRAIN_SOURCE_ID = 'terrain-source';
const HILLSHADE_LAYER_ID = 'map-hillshade';
const ROUTE_SOURCE_ID = 'route-line';
const ROUTE_CASING_LAYER_ID = 'route-line-casing';
const ROUTE_LAYER_ID = 'route-line-layer';
const ROUTE_OFFTRAIL_SOURCE_ID = 'route-offtrail-line';
const ROUTE_OFFTRAIL_CASING_LAYER_ID = 'route-offtrail-casing';
const ROUTE_OFFTRAIL_LAYER_ID = 'route-offtrail-layer';
const ROUTE_COLOR = '#B9F51E';
const TRACK_SOURCE_ID = 'live-track';
const TRACK_CASING_LAYER_ID = 'live-track-casing';
const TRACK_LAYER_ID = 'live-track-layer';
const TRACK_COLOR = '#22d3ee';
const GUIDE_SOURCE_ID = 'guide-route';
const GUIDE_CASING_LAYER_ID = 'guide-route-casing';
const GUIDE_LAYER_ID = 'guide-route-line';
const GUIDE_COLOR = '#38bdf8';
const DEFAULT_CENTER: [number, number] = [107.6191, -6.9175];
const DEFAULT_ZOOM = 13;
const PITCH_3D = 60;
const FOLLOW_ZOOM = 16.5;
/** Satellite tile failures tolerated before the quiet "switch back" chip shows. */
const SATELLITE_FAILURE_THRESHOLD = 6;

/** Web Mercator metres-per-pixel, used to size the accuracy halo in screen space. */
function metersToPixels(meters: number, latitude: number, zoom: number): number {
  const metersPerPixel = (156543.03392 * Math.cos((latitude * Math.PI) / 180)) / 2 ** zoom;
  if (!Number.isFinite(metersPerPixel) || metersPerPixel <= 0) return 0;
  return meters / metersPerPixel;
}

export type MapViewHandle = {
  flyTo: (center: LngLat, zoom?: number, duration?: number) => void;
  fitCoordinates: (coordinates: (LngLat | LngLatEle)[]) => void;
  toggleDimension: () => void;
  toggleStyle: () => void;
  locate: () => void;
  getCenter: () => LngLat | null;
  getZoom: () => number;
  /** Visible map bounds, used to size an Offline Maps download. */
  getBounds: () => Bounds | null;
};

type Props = {
  /** Which tile stack to render (chosen in the provider modal). */
  provider: MapProvider;
  /** Opens the provider modal again from the floating badge. */
  onProviderBadgeClick: () => void;
  active: boolean;
  waypoints?: LngLat[];
  route?: LngLatEle[] | null;
  /** Per-leg planner modes: solid for `snap`, dashed for `straight`. */
  routeSegments?: RouteSegmentForMap[] | null;
  onMapClick?: (lngLat: LngLat) => void;
  /** Latest GPS fix, drawn as the blue dot with an accuracy halo. */
  livePosition?: { lng: number; lat: number; accuracy: number } | null;
  /** Recorded track drawn live on top of the map. */
  liveTrack?: LngLatEle[] | null;
  /** Accuracy of the latest fix in metres; `null` while no fix has arrived. */
  gpsAccuracy?: number | null;
  /** While true, the camera follows the blue dot until the user pans away. */
  followEnabled?: boolean;
  /** Shows the GPS signal badge; enabled on the Record tab. */
  showGpsStatus?: boolean;
  /** Drives the live activity badge icon. */
  activityType?: ActivityType;
  /** Selects the basemap treatment (Hike highlights trails and relief). */
  sportMode?: ActivityType;
  /** Personal heatmap drawn beneath the active route line and waypoint markers. */
  heatmap?: HeatmapLayers | null;
  /** Follow Route guide polyline, drawn beneath the live track as a dashed line. */
  guideRoute?: LngLat[] | null;
  /** Bumped when a guide route is (re)selected, to frame its full extent. */
  guideFitToken?: number;
  /** Rendered above the map controls in the top-right column (the bell). */
  topRightAccessory?: React.ReactNode;
  /** Opens the Offline Maps manager (PRO-gated inside). */
  onOpenOfflineMaps?: () => void;
  /** Shows the PRO badge on the Offline Maps chip for a FREE account. */
  offlineMapsLocked?: boolean;
};

export type HeatmapLayers = {
  visible: boolean;
  lines: GeoJSON.FeatureCollection<GeoJSON.LineString> | null;
};

const EMPTY_LINE: GeoJSON.Feature<GeoJSON.LineString> = {
  type: 'Feature',
  properties: {},
  geometry: { type: 'LineString', coordinates: [] },
};

const EMPTY_LINES: GeoJSON.FeatureCollection<GeoJSON.LineString> = {
  type: 'FeatureCollection',
  features: [],
};

const EMPTY_TRACK: GeoJSON.Feature<GeoJSON.LineString> = {
  type: 'Feature',
  properties: {},
  geometry: { type: 'LineString', coordinates: [] },
};

const EMPTY_HEATMAP_LINES: GeoJSON.FeatureCollection<GeoJSON.LineString> = {
  type: 'FeatureCollection',
  features: [],
};

const GPS_BADGE_STYLES: Record<GpsQuality, string> = {
  good: 'bg-emerald-500/95 text-white',
  fair: 'bg-amber-400/95 text-slate-900',
  poor: 'bg-[#151B1D]/90 text-slate-100',
};

const MapView = forwardRef<MapViewHandle, Props>(function MapView(
  {
    provider,
    onProviderBadgeClick,
    active,
    waypoints = [],
    route = null,
    routeSegments = null,
    onMapClick,
    livePosition = null,
    liveTrack = null,
    gpsAccuracy = null,
    followEnabled = false,
    showGpsStatus = false,
    activityType = 'cycling',
    sportMode = activityType,
    heatmap = null,
    guideRoute = null,
    guideFitToken = 0,
    topRightAccessory = null,
    onOpenOfflineMaps,
    offlineMapsLocked = false,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<maplibregl.Marker[]>([]);
  const routeEndpointMarkersRef = useRef<maplibregl.Marker[]>([]);
  const guideMarkersRef = useRef<maplibregl.Marker[]>([]);
  const guideRef = useRef<LngLat[] | null>(guideRoute);
  const userMarkerRef = useRef<maplibregl.Marker | null>(null);
  const userMarkerKeyRef = useRef<string | null>(null);
  const haloRef = useRef<HTMLDivElement | null>(null);
  const routeRef = useRef<LngLatEle[] | null>(route);
  const routeSegmentsRef = useRef<RouteSegmentForMap[] | null>(routeSegments);
  const trackRef = useRef<LngLatEle[] | null>(liveTrack);
  const clickRef = useRef(onMapClick);
  const positionRef = useRef(livePosition);
  const providerRef = useRef(provider);
  const heatmapRef = useRef(heatmap);
  /** Last line collection pushed to the GPU, so unchanged filters skip re-parsing. */
  const appliedHeatmapRef = useRef<{ lines: unknown }>({
    lines: null,
  });
  const [mapStyle, setMapStyle] = useState<BaseMapStyle>('outdoor');
  const mapStyleRef = useRef<BaseMapStyle>('outdoor');
  const [is3D, setIs3D] = useState(true);
  const sportModeRef = useRef(sportMode);
  const is3DRef = useRef(is3D);
  const [locating, setLocating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [autoFollow, setAutoFollow] = useState(followEnabled);
  const [offline, setOffline] = useState(false);
  const [hasSavedOffline, setHasSavedOffline] = useState(false);
  /** Set after repeated Esri tile failures so the user gets a one-tap way back. */
  const [satelliteTilesFailed, setSatelliteTilesFailed] = useState(false);
  const satelliteFailuresRef = useRef(0);
  /** Provider+style currently handed to MapLibre, to avoid reloading on mount. */
  const appliedStyleRef = useRef(`${provider}:outdoor`);

  routeRef.current = route;
  routeSegmentsRef.current = routeSegments;
  trackRef.current = liveTrack;
  guideRef.current = guideRoute;
  clickRef.current = onMapClick;
  positionRef.current = livePosition;
  is3DRef.current = is3D;
  sportModeRef.current = sportMode;
  mapStyleRef.current = mapStyle;
  providerRef.current = provider;
  heatmapRef.current = heatmap;

  useEffect(() => {
    if (!followEnabled) setAutoFollow(false);
    else setAutoFollow(true);
  }, [followEnabled]);

  useEffect(() => {
    let cancelled = false;
    setOffline(navigator.onLine === false);
    void hasOfflineRegions().then((value) => {
      if (!cancelled) setHasSavedOffline(value);
    });
    const goOnline = () => setOffline(false);
    const goOffline = () => {
      setOffline(true);
      void hasOfflineRegions().then((value) => setHasSavedOffline(value));
    };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      cancelled = true;
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    registerOfflineMapProtocol();
    const map = new maplibregl.Map({
      container: containerRef.current,
      style: initialMapStyle(providerRef.current, mapStyleRef.current),
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      pitch: PITCH_3D,
      bearing: 0,
      attributionControl: { compact: true },
      transformRequest: (url, resourceType) => offlineRequestTransform(url, resourceType),
    });

    mapRef.current = map;
    map.touchZoomRotate.enableRotation();
    map.dragRotate.enable();

    // setStyle() discards custom sources and layers, so they are all rebuilt here.
    const ensureRouteLayers = () => {
      if (!map.getSource(ROUTE_SOURCE_ID)) {
        map.addSource(ROUTE_SOURCE_ID, {
          type: 'geojson',
          data: EMPTY_LINE,
          lineMetrics: true,
        });
      }
      if (!map.getLayer(ROUTE_CASING_LAYER_ID)) {
        map.addLayer({
          id: ROUTE_CASING_LAYER_ID,
          type: 'line',
          source: ROUTE_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': '#0D1112',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7.5, 14, 10, 18, 12.5],
            'line-opacity': 0.94,
          },
        });
      }
      if (!map.getLayer(ROUTE_LAYER_ID)) {
        map.addLayer({
          id: ROUTE_LAYER_ID,
          type: 'line',
          source: ROUTE_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': ROUTE_COLOR,
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4.8, 14, 6.8, 18, 8.5],
            'line-opacity': 1,
          },
        });
      }
      // Off-trail legs reuse the neon line but dashed, so the planner shows at a
      // glance which parts follow a mapped path and which cut straight across.
      if (!map.getSource(ROUTE_OFFTRAIL_SOURCE_ID)) {
        map.addSource(ROUTE_OFFTRAIL_SOURCE_ID, {
          type: 'geojson',
          data: EMPTY_LINES,
        });
      }
      if (!map.getLayer(ROUTE_OFFTRAIL_CASING_LAYER_ID)) {
        map.addLayer({
          id: ROUTE_OFFTRAIL_CASING_LAYER_ID,
          type: 'line',
          source: ROUTE_OFFTRAIL_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'butt' },
          paint: {
            'line-color': '#0D1112',
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7.5, 14, 10, 18, 12.5],
            'line-opacity': 0.94,
            'line-dasharray': [2, 1.6],
          },
        });
      }
      if (!map.getLayer(ROUTE_OFFTRAIL_LAYER_ID)) {
        map.addLayer({
          id: ROUTE_OFFTRAIL_LAYER_ID,
          type: 'line',
          source: ROUTE_OFFTRAIL_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'butt' },
          paint: {
            'line-color': ROUTE_COLOR,
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4.8, 14, 6.8, 18, 8.5],
            'line-opacity': 1,
            'line-dasharray': [2, 1.6],
          },
        });
      }
      if (!map.getSource(TRACK_SOURCE_ID)) {
        map.addSource(TRACK_SOURCE_ID, {
          type: 'geojson',
          data: EMPTY_TRACK,
          lineMetrics: true,
        });
      }
      if (!map.getLayer(TRACK_CASING_LAYER_ID)) {
        map.addLayer({
          id: TRACK_CASING_LAYER_ID,
          type: 'line',
          source: TRACK_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#0D1112', 'line-width': 10, 'line-opacity': 0.45 },
        });
      }
      if (!map.getLayer(TRACK_LAYER_ID)) {
        map.addLayer({
          id: TRACK_LAYER_ID,
          type: 'line',
          source: TRACK_SOURCE_ID,
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': TRACK_COLOR, 'line-width': 6 },
        });
      }
      applyRoute(map, routeRef.current, routeSegmentsRef.current);
      applyTrack(map, trackRef.current);
      ensureHeatmapLayers(map);
      appliedHeatmapRef.current = { lines: null };
      applyHeatmap(map, heatmapRef.current, appliedHeatmapRef);
      // Added last so the guide sits under the heatmap, planning line and track.
      ensureGuideLayers(map);
      applyGuideRoute(map, guideRef.current);
    };

    map.on('style.load', () => {
      if (is3DRef.current) applySky(map);
      // setStyle rebuilt every base layer, so the saved originals are stale.
      resetCleanAllmovaMapStyleSnapshots(map);
      installTerrain(map, providerRef.current, {
        source: TERRAIN_SOURCE_ID,
        hillshade: HILLSHADE_LAYER_ID,
      });
      // Runs after terrain so Hike can raise the existing hillshade layer.
      applyCleanAllmovaMapStyle(map, {
        isSatellite: mapStyleRef.current === 'satellite',
        sportMode: sportModeRef.current,
      });
      ensureRouteLayers();
      routeEndpointMarkersRef.current = updateRouteEndpointMarkers(
        map,
        routeRef.current,
        routeEndpointMarkersRef.current,
      );
    });

    map.on('click', (event) => {
      clickRef.current?.([event.lngLat.lng, event.lngLat.lat]);
    });

    // Panning by hand means the user wants to look elsewhere; following would
    // fight their finger, so it stays off until "Lokasi Saya" is tapped.
    map.on('dragstart', () => setAutoFollow(false));

    return () => {
      for (const marker of markersRef.current) marker.remove();
      markersRef.current = [];
      for (const marker of routeEndpointMarkersRef.current) marker.remove();
      routeEndpointMarkersRef.current = [];
      for (const marker of guideMarkersRef.current) marker.remove();
      guideMarkersRef.current = [];
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      userMarkerKeyRef.current = null;
      haloRef.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Restores the last layer choice after mount (SSR markup is always Outdoor),
  // and follows a change made from another screen (e.g. the Activities flyover).
  useEffect(() => {
    const apply = (next: BaseMapStyle) => {
      if (next === mapStyleRef.current) return;
      mapStyleRef.current = next;
      setMapStyle(next);
    };

    apply(readBaseMapStyle());
    return subscribeBaseMapStyle(apply);
  }, []);

  // Tile failures are expected on a ridge with no signal: swallow them so the
  // map never throws, and offer a one-tap return to the standard basemap once
  // the satellite raster keeps failing.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const onError = (event: maplibregl.MapEventType['error']) => {
      const error = event.error as { message?: string; url?: string } | null | undefined;
      const detail = `${error?.message ?? ''} ${error?.url ?? ''}`.toLowerCase();
      // A 4xx/5xx carries the tile URL; a dead connection only says "failed to
      // fetch", which on Satelit HD means the imagery (and DEM) are missing.
      const fromEsri = detail.includes('arcgisonline');
      const networkDown = /failed to fetch|networkerror|load failed|err_internet_disconnected/.test(
        detail,
      );
      if (!fromEsri && !networkDown) return;
      satelliteFailuresRef.current += 1;
      if (satelliteFailuresRef.current >= SATELLITE_FAILURE_THRESHOLD) {
        setSatelliteTilesFailed(true);
      }
    };

    const onSourceData = (event: maplibregl.MapSourceDataEvent) => {
      if (event.sourceId !== ESRI_SATELLITE_SOURCE_ID || !event.isSourceLoaded) return;
      satelliteFailuresRef.current = 0;
      setSatelliteTilesFailed(false);
    };

    map.on('error', onError);
    map.on('sourcedata', onSourceData);
    return () => {
      map.off('error', onError);
      map.off('sourcedata', onSourceData);
    };
  }, []);

  // Reloads the base style when the provider or Outdoor/Satellite choice
  // changes. `setStyle` fires `style.load`, which re-installs terrain, sky and
  // the route layers on top of the new base map.
  useEffect(() => {
    const key = `${provider}:${mapStyle}`;
    if (appliedStyleRef.current === key) return;
    appliedStyleRef.current = key;

    const map = mapRef.current;
    if (!map) return;

    let cancelled = false;
    void resolveMapStyle(provider, mapStyle).then((style) => {
      if (cancelled || mapRef.current !== map) return;
      map.setStyle(style, { diff: false });
    });
    return () => {
      cancelled = true;
    };
  }, [provider, mapStyle]);

  const resizeHalo = useCallback(() => {
    const map = mapRef.current;
    const halo = haloRef.current;
    const position = positionRef.current;
    if (!map || !halo) return;

    const meters = position && Number.isFinite(position.accuracy) ? position.accuracy : 0;
    const latitude = position?.lat ?? 0;
    const diameter = metersToPixels(meters, latitude, map.getZoom()) * 2;
    const size = Math.min(Math.max(diameter, 0), 4000);
    halo.style.width = `${size}px`;
    halo.style.height = `${size}px`;
  }, []);

  // The live marker is created once per mode/activity and then only moved, so
  // it never flickers between GPS fixes. Switching sport swaps the badge icon.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!livePosition) {
      userMarkerRef.current?.remove();
      userMarkerRef.current = null;
      userMarkerKeyRef.current = null;
      haloRef.current = null;
      return;
    }

    const key = showGpsStatus ? `badge:${activityType}` : 'dot';

    if (!userMarkerRef.current || userMarkerKeyRef.current !== key) {
      userMarkerRef.current?.remove();

      const element = document.createElement('div');
      element.className = 'pointer-events-none relative flex items-center justify-center';

      const halo = document.createElement('div');
      halo.className =
        'absolute rounded-full bg-sky-400/20 ring-1 ring-sky-300/40 transition-[width,height] duration-300';
      halo.style.transform = 'translate(-50%, -50%)';
      halo.style.left = '50%';
      halo.style.top = '50%';
      haloRef.current = halo;
      element.appendChild(halo);

      if (showGpsStatus) {
        element.appendChild(createActivityMarkerElement(activityType, { pulse: true }));
      } else {
        const dot = document.createElement('div');
        dot.className =
          'relative h-4 w-4 rounded-full border-2 border-white bg-sky-500 shadow-[0_0_12px_rgba(56,189,248,0.9)]';
        element.appendChild(dot);
      }

      userMarkerRef.current = new maplibregl.Marker({
        element,
        anchor: 'center',
        rotationAlignment: 'viewport',
        pitchAlignment: 'viewport',
      })
        .setLngLat([livePosition.lng, livePosition.lat])
        .addTo(map);
      userMarkerKeyRef.current = key;
    } else {
      userMarkerRef.current.setLngLat([livePosition.lng, livePosition.lat]);
    }

    resizeHalo();
  }, [livePosition, showGpsStatus, activityType, resizeHalo]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.on('zoom', resizeHalo);
    return () => {
      map.off('zoom', resizeHalo);
    };
  }, [resizeHalo]);

  // Smart auto-follow: only recentres while following is on, so a manual drag
  // is never overridden.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !livePosition || !autoFollow) return;
    map.easeTo({
      center: [livePosition.lng, livePosition.lat],
      zoom: Math.max(map.getZoom(), FOLLOW_ZOOM),
      duration: 800,
    });
  }, [livePosition, autoFollow]);

  useEffect(() => {
    if (active) mapRef.current?.resize();
  }, [active]);

  useEffect(() => {
    if (mapRef.current) applyRoute(mapRef.current, route, routeSegments);
  }, [route, routeSegments]);

  // Switching sport repaints the same basemap instead of reloading the style.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    applyCleanAllmovaMapStyle(map, {
      isSatellite: mapStyleRef.current === 'satellite',
      sportMode,
    });
  }, [sportMode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    routeEndpointMarkersRef.current = updateRouteEndpointMarkers(
      map,
      route,
      routeEndpointMarkersRef.current,
    );
  }, [route]);

  useEffect(() => {
    if (mapRef.current) applyTrack(mapRef.current, liveTrack);
  }, [liveTrack]);

  // Guide line + S/F badges. Markers are rebuilt from scratch so removing or
  // replacing a route never leaves a stale endpoint behind.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    // A single bad pair would make `LngLat` throw and blank the whole app, so
    // the guide is filtered before it ever reaches MapLibre.
    const safeGuide = (guideRoute ?? []).filter(([lng, lat]) => isValidLngLat(lng, lat));
    applyGuideRoute(map, safeGuide.length > 1 ? safeGuide : null);

    for (const marker of guideMarkersRef.current) marker.remove();
    guideMarkersRef.current = [];

    if (safeGuide.length < 2) return;
    const first = safeGuide[0];
    const last = safeGuide[safeGuide.length - 1];
    const create = (role: 'start' | 'finish', coordinate: LngLat) =>
      new maplibregl.Marker({
        element: createGuideEndpointElement(role),
        anchor: 'center',
        rotationAlignment: 'viewport',
        pitchAlignment: 'viewport',
      })
        .setLngLat(coordinate)
        .addTo(map);

    guideMarkersRef.current = [create('start', first), create('finish', last)];
  }, [guideRoute]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    applyHeatmap(map, heatmap, appliedHeatmapRef);
  }, [heatmap]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    for (const marker of markersRef.current) marker.remove();
    markersRef.current = waypoints.map((position, index) => {
      const element = document.createElement('div');
      element.className =
        'flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-[#B9F51E] hover:bg-[#A5E012] text-[11px] font-bold text-[#0D1112] shadow-lg';
      element.textContent = String(index + 1);
      // Markers live inside the canvas container, so an un-stopped tap would
      // also register as a map click and add a duplicate waypoint.
      element.addEventListener('click', (event) => event.stopPropagation());
      return new maplibregl.Marker({ element, anchor: 'center' }).setLngLat(position).addTo(map);
    });
  }, [waypoints]);

  const toggleDimension = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const next = !is3D;
    map.easeTo({ pitch: next ? PITCH_3D : 0, duration: 600 });
    if (next) applySky(map);
    setIs3D(next);
  }, [is3D]);

  const changeMapStyle = useCallback((next: BaseMapStyle) => {
    satelliteFailuresRef.current = 0;
    setSatelliteTilesFailed(false);
    writeBaseMapStyle(next);
    setMapStyle(next);
  }, []);

  const toggleStyle = useCallback(() => {
    changeMapStyle(mapStyleRef.current === 'outdoor' ? 'satellite' : 'outdoor');
  }, [changeMapStyle]);

  const flyTo = useCallback((center: LngLat, zoom = 16, duration = 1200) => {
    mapRef.current?.flyTo({ center, zoom, duration });
  }, []);

  const getCenter = useCallback((): LngLat | null => {
    const map = mapRef.current;
    if (!map) return null;
    const center = map.getCenter();
    return [center.lng, center.lat];
  }, []);

  const getZoom = useCallback((): number => mapRef.current?.getZoom() ?? DEFAULT_ZOOM, []);

  const getBounds = useCallback((): Bounds | null => {
    const bounds = mapRef.current?.getBounds();
    if (!bounds) return null;
    return {
      west: bounds.getWest(),
      south: bounds.getSouth(),
      east: bounds.getEast(),
      north: bounds.getNorth(),
    };
  }, []);

  const fitCoordinates = useCallback((coordinates: (LngLat | LngLatEle)[]) => {
    const map = mapRef.current;
    if (!map) return;

    const safe = coordinates.filter(([lng, lat]) => isValidLngLat(lng, lat));
    if (safe.length === 0) return;

    try {
      const bounds = safe.reduce(
        (acc, [lng, lat]) => acc.extend([lng, lat] as LngLat),
        new maplibregl.LngLatBounds([safe[0][0], safe[0][1]], [safe[0][0], safe[0][1]]),
      );
      map.fitBounds(bounds, { padding: 64, maxZoom: 16, duration: 1200 });
    } catch {
      // Out-of-range data is dropped above; a throw here must not kill the map.
    }
  }, []);

  // Smart zoom: framing the whole guide route on selection. Once recording
  // starts, the auto-follow effect takes the camera back to the blue dot.
  const guideFitRef = useRef(guideFitToken);
  useEffect(() => {
    if (guideFitToken === guideFitRef.current) return;
    guideFitRef.current = guideFitToken;
    if (!guideRoute || guideRoute.length < 2) return;
    setAutoFollow(false);
    fitCoordinates(guideRoute);
  }, [guideFitToken, guideRoute, fitCoordinates]);

  const locate = useCallback(() => {
    setAutoFollow(true);

    // A live fix is already on the map; recentre on it without a fresh request.
    if (livePosition) {
      mapRef.current?.easeTo({
        center: [livePosition.lng, livePosition.lat],
        zoom: Math.max(mapRef.current.getZoom(), FOLLOW_ZOOM),
        duration: 800,
      });
      setNotice(null);
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setNotice('Perangkat ini tidak mendukung layanan lokasi.');
      return;
    }

    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        setNotice(null);
        flyTo([position.coords.longitude, position.coords.latitude]);
      },
      (error) => {
        setLocating(false);
        setNotice(
          error.code === error.PERMISSION_DENIED
            ? 'Izin lokasi ditolak. Aktifkan izin lokasi untuk aplikasi ini.'
            : 'Lokasi tidak tersedia saat ini. Coba lagi di area terbuka.',
        );
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  }, [flyTo, livePosition]);

  useImperativeHandle(
    ref,
    () => ({
      flyTo,
      fitCoordinates,
      toggleDimension,
      toggleStyle,
      locate,
      getCenter,
      getZoom,
      getBounds,
    }),
    [flyTo, fitCoordinates, toggleDimension, toggleStyle, locate, getCenter, getZoom, getBounds],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  const quality = gpsQuality(gpsAccuracy);

  return (
    <div className="absolute inset-0">
      <div ref={containerRef} className="h-full w-full" />

      <div
        className="pointer-events-none absolute inset-x-0 top-0 flex flex-col items-center gap-2 px-4 pt-[calc(env(safe-area-inset-top)+1rem)]"
        aria-live="polite"
      >
        {offline && (
          <p className="flex items-center gap-1.5 rounded-full border border-amber-300/40 bg-amber-400/95 px-3 py-1.5 text-[11px] font-bold text-[#0D1112] shadow-lg">
            <WifiOff size={13} />
            {hasSavedOffline ? 'Mode Offline • peta tersimpan' : 'Mode Offline'}
          </p>
        )}
        {provider === 'maptiler' && !hasMaptilerKey && (
          <p className="rounded-full bg-amber-500/90 px-4 py-1.5 text-center text-xs font-medium text-slate-900 shadow-lg">
            NEXT_PUBLIC_MAPTILER_KEY belum diatur — peta dasar tidak dapat dimuat.
          </p>
        )}
        {satelliteTilesFailed && mapStyle === 'satellite' && (
          <button
            type="button"
            onClick={() => changeMapStyle('outdoor')}
            className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-amber-300/40 bg-amber-400/95 px-3 py-1.5 text-[11px] font-bold text-[#0D1112] shadow-lg active:scale-95"
          >
            <WifiOff size={13} />
            Satelit tidak tersedia — pakai peta standar
          </button>
        )}
        {showGpsStatus && (
          <p
            className={`flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-semibold shadow-lg ${
              GPS_BADGE_STYLES[quality]
            }`}
            role="status"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                quality === 'poor' ? 'animate-pulse bg-slate-400' : 'bg-white'
              }`}
            />
            {gpsBadgeText(gpsAccuracy)}
          </p>
        )}
        {notice && (
          <p className="rounded-full bg-[#151B1D]/90 px-4 py-1.5 text-center text-xs font-medium text-slate-100 shadow-lg">
            {notice}
          </p>
        )}
      </div>

      <div className="absolute right-3 top-[calc(env(safe-area-inset-top)+1rem)] flex flex-col items-end gap-3">
        {topRightAccessory}
        {onOpenOfflineMaps && (
          <button
            type="button"
            onClick={onOpenOfflineMaps}
            aria-label="Buka Peta Offline"
            title="Peta Offline"
            className="flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-zinc-950/90 px-2.5 text-[10px] font-semibold text-white shadow-md backdrop-blur transition active:scale-95"
          >
            <Download size={14} />
            Peta Offline
            {offlineMapsLocked && (
              <span className="rounded-full bg-[#B9F51E] px-1.5 py-0.5 text-[8px] font-bold text-[#0D1112]">
                PRO
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={onProviderBadgeClick}
          aria-label="Ganti mesin peta"
          title="Ganti mesin peta"
          className="rounded-full border border-white/15 bg-[#151B1D]/85 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-slate-100 shadow-lg backdrop-blur transition active:scale-95"
        >
          {MAP_PROVIDER_LABELS[provider]}
        </button>
        <FloatingButton label={is3D ? 'Tampilan 2D' : 'Tampilan 3D'} onClick={toggleDimension}>
          {is3D ? <Square size={20} /> : <Mountain size={20} />}
        </FloatingButton>
        <MapLayerSwitcher value={mapStyle} onChange={changeMapStyle} />
        <FloatingButton label="Lokasi Saya" onClick={locate} busy={locating}>
          <LocateFixed size={20} />
        </FloatingButton>
      </div>
    </div>
  );
});

/**
 * The Follow Route polyline: a charcoal casing under a dashed cyan line, both
 * below the neon planning line and the live track so the recording always wins
 * visually.
 */
function ensureGuideLayers(map: maplibregl.Map) {
  const before = map.getLayer(HEATMAP_CASING_LAYER_ID)
    ? HEATMAP_CASING_LAYER_ID
    : map.getLayer(ROUTE_CASING_LAYER_ID)
      ? ROUTE_CASING_LAYER_ID
      : undefined;

  if (!map.getSource(GUIDE_SOURCE_ID)) {
    map.addSource(GUIDE_SOURCE_ID, { type: 'geojson', data: EMPTY_LINE });
  }

  if (!map.getLayer(GUIDE_CASING_LAYER_ID)) {
    map.addLayer(
      {
        id: GUIDE_CASING_LAYER_ID,
        type: 'line',
        source: GUIDE_SOURCE_ID,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#0D1112',
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 5.5, 14, 8, 18, 10.5],
          'line-opacity': 0.55,
        },
      },
      before,
    );
  }

  if (!map.getLayer(GUIDE_LAYER_ID)) {
    map.addLayer(
      {
        id: GUIDE_LAYER_ID,
        type: 'line',
        source: GUIDE_SOURCE_ID,
        layout: { 'line-join': 'round', 'line-cap': 'butt' },
        paint: {
          'line-color': GUIDE_COLOR,
          'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 14, 4.2, 18, 5.4],
          'line-opacity': 0.95,
          'line-dasharray': [2, 1.6],
        },
      },
      before,
    );
  }
}

function applyGuideRoute(map: maplibregl.Map, guideRoute: LngLat[] | null) {
  const source = map.getSource(GUIDE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  if (!source) return;
  source.setData({
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: guideRoute && guideRoute.length > 1 ? guideRoute : [],
    },
  });
}

function applyRoute(
  map: maplibregl.Map,
  route: LngLatEle[] | null,
  segments: RouteSegmentForMap[] | null = null,
) {
  const source = map.getSource(ROUTE_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  const offTrailSource = map.getSource(ROUTE_OFFTRAIL_SOURCE_ID) as
    | maplibregl.GeoJSONSource
    | undefined;

  if (segments && segments.length > 0) {
    // Solid line only covers snapped legs; off-trail legs get the dashed layer
    // so neither pass draws over the other.
    const features = (mode: RouteSegmentForMap['mode']) =>
      segments
        .filter((segment) => segment.mode === mode && segment.coordinates.length > 1)
        .map(
          (segment): GeoJSON.Feature<GeoJSON.LineString> => ({
            type: 'Feature',
            properties: {},
            geometry: { type: 'LineString', coordinates: segment.coordinates },
          }),
        );

    source?.setData({ type: 'FeatureCollection', features: features('snap') });
    offTrailSource?.setData({ type: 'FeatureCollection', features: features('straight') });
    return;
  }

  source?.setData({
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: route && route.length > 1 ? route.map(toLngLatEle) : [],
    },
  });
  offTrailSource?.setData(EMPTY_LINES);
}

function applyTrack(map: maplibregl.Map, track: LngLatEle[] | null) {
  const source = map.getSource(TRACK_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  if (!source) return;
  source.setData({
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: track && track.length > 1 ? track.map(toLngLatEle) : [],
    },
  });
}

/**
 * Three stacked vector passes (charcoal casing → neon glow → neon core) sit
 * directly under the route casing, so the active planning line, live track and
 * HTML waypoint markers always stay readable on top.
 *
 * All three render the same `LineString` source at the native screen resolution
 * of the current zoom, which removes the blocky point grid the old raster
 * heatmap showed when zoomed out. Colours are data-driven from the segment
 * `weight`, so the busiest streets burn laser red over the cyan once-ridden ones.
 */
function ensureHeatmapLayers(map: maplibregl.Map) {
  const before = map.getLayer(ROUTE_CASING_LAYER_ID) ? ROUTE_CASING_LAYER_ID : undefined;

  if (!map.getSource(HEATMAP_LINES_SOURCE_ID)) {
    map.addSource(HEATMAP_LINES_SOURCE_ID, { type: 'geojson', data: EMPTY_HEATMAP_LINES });
  }

  const layers = [
    { id: HEATMAP_CASING_LAYER_ID, paint: heatmapCasingPaint() },
    { id: HEATMAP_GLOW_LAYER_ID, paint: heatmapGlowPaint() },
    { id: HEATMAP_CORE_LAYER_ID, paint: heatmapCorePaint() },
  ];

  for (const layer of layers) {
    if (map.getLayer(layer.id)) continue;
    map.addLayer(
      {
        id: layer.id,
        type: 'line',
        source: HEATMAP_LINES_SOURCE_ID,
        layout: { visibility: 'none', 'line-join': 'round', 'line-cap': 'round' },
        paint: layer.paint,
      },
      before,
    );
  }
}

function applyHeatmap(
  map: maplibregl.Map,
  heatmap: HeatmapLayers | null | undefined,
  appliedRef?: { current: { lines: unknown } },
) {
  const linesSource = map.getSource(HEATMAP_LINES_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  if (!linesSource) return;

  // Hidden or signed-out means the source itself is emptied, not merely hidden:
  // the previous account's geometry must not linger in the WebGL buffers.
  const lines = heatmap?.visible ? heatmap.lines ?? EMPTY_HEATMAP_LINES : EMPTY_HEATMAP_LINES;

  if (!appliedRef || appliedRef.current.lines !== lines) {
    linesSource.setData(lines);
    if (appliedRef) appliedRef.current.lines = lines;
  }

  const visibility = heatmap?.visible ? 'visible' : 'none';

  for (const layerId of [HEATMAP_CASING_LAYER_ID, HEATMAP_GLOW_LAYER_ID, HEATMAP_CORE_LAYER_ID]) {
    if (!map.getLayer(layerId)) continue;
    map.setLayoutProperty(layerId, 'visibility', visibility);
  }
}

export function FloatingButton({
  label,
  onClick,
  busy = false,
  disabled = false,
  children,
}: {
  label: string;
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-busy={busy}
      disabled={busy || disabled}
      className="flex h-12 w-12 items-center justify-center rounded-full border border-white/15 bg-[#151B1D]/85 text-slate-100 shadow-xl backdrop-blur transition active:scale-95 active:bg-[#1E2E16] disabled:opacity-40"
    >
      {busy ? (
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-slate-500 border-t-slate-100" />
      ) : (
        children
      )}
    </button>
  );
}

export default MapView;
