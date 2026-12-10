'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import { getProfile, type ActivityType } from '@/lib/valhalla';
import {
  buildElevationProfile,
  elevationGainOf,
  elevationLossOf,
  estimateSportMetrics,
  haversineMeters,
  planRouteSegment,
  route3dDistanceMeters,
  type ElevationSample,
  type SportEstimate,
} from '@/lib/routePlannerEngine';
import {
  appendPlannedSegments,
  appendWaypoint,
  defaultRoutingModeForSport,
  emptySegmentPlan,
  mergeSegmentCoordinates,
  routeSegmentsForMap,
  summarizeRoutingMode,
  undoLastWaypoint,
  type PlannedSegment,
  type SegmentPlanState,
  type SegmentRoutingMode,
} from '@/lib/routeSegments';
import { buildGpx, gpxFileName, readGpxFile } from '@/lib/gpx';
import { exportGpxFile, gpxExportMessage } from '@/lib/exportGpx';
import { isSupabaseConfigured, savePlannedRoute } from '@/lib/supabase';
import type { LngLat, LngLatEle } from '@/lib/polyline';
import type { MapViewHandle } from '@/components/MapView';

export type RouteMetrics = {
  distanceMeters: number;
  elevationGainMeters: number;
  durationSeconds: number;
  estimate: SportEstimate;
  elevationProfile: ElevationSample[];
};

type ImportedRoute = {
  coordinates: LngLatEle[];
  name: string | null;
};

function geometryLength(coordinates: LngLatEle[]): number {
  let meters = 0;
  for (let i = 1; i < coordinates.length; i += 1) {
    meters += haversineMeters(coordinates[i - 1], coordinates[i]);
  }
  return meters;
}

export function useRouteBuilder(mapRef: React.RefObject<MapViewHandle | null>) {
  const { user } = useAuth();
  const [plan, setPlan] = useState<SegmentPlanState>(emptySegmentPlan);
  const [activityType, setActivityType] = useState<ActivityType>('cycling');
  const [routingMode, setRoutingMode] = useState<SegmentRoutingMode>('snap');
  const [imported, setImported] = useState<ImportedRoute | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const requestId = useRef(0);
  // The map tap handler must see the toggle value immediately, before the
  // state update that renders the active button has committed.
  const routingModeRef = useRef<SegmentRoutingMode>(routingMode);

  useEffect(() => {
    routingModeRef.current = routingMode;
  }, [routingMode]);

  const mergedCoordinates = useMemo<LngLatEle[] | null>(() => {
    if (plan.segments.length === 0) return null;
    return mergeSegmentCoordinates(plan.segments);
  }, [plan.segments]);

  const coordinates = imported?.coordinates ?? mergedCoordinates;

  useEffect(() => {
    if (imported) return;

    const { waypoints, segmentModes, segments } = plan;

    if (waypoints.length < 2) {
      if (segments.length > 0) setPlan((current) => ({ ...current, segments: [] }));
      setLoading(false);
      return;
    }

    const missing = waypoints.length - 1 - segments.length;
    if (missing <= 0) {
      setLoading(false);
      return;
    }

    const id = ++requestId.current;
    let cancelled = false;
    setLoading(true);
    setError(null);

    void (async () => {
      const planned: PlannedSegment[] = [];
      let fellBack = false;
      try {
        for (let index = segments.length; index < waypoints.length - 1; index += 1) {
          const segment = await planRouteSegment(
            waypoints[index],
            waypoints[index + 1],
            activityType,
            segmentModes[index] ?? 'snap',
          );
          if (cancelled || id !== requestId.current) return;
          planned.push(segment);
          if (segment.usedStraightFallback) fellBack = true;
        }

        setPlan((current) => appendPlannedSegments(current, planned));
        if (fellBack) {
          setInfo('Jalur peta tidak ditemukan, memakai garis lurus.');
        } else if (planned.some((segment) => segment.provider === 'osrm')) {
          setInfo('Rute dihitung lewat server cadangan (OSRM).');
        }
      } catch (cause) {
        if (cancelled || id !== requestId.current) return;
        setError(cause instanceof Error ? cause.message : 'Rute gagal dihitung.');
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [plan, activityType, imported]);

  const metrics = useMemo<RouteMetrics | null>(() => {
    if (!coordinates || coordinates.length < 2) return null;

    // Hike reports the terrain-following distance; other sports stay planar.
    const distanceMeters =
      activityType === 'hike' ? route3dDistanceMeters(coordinates) : geometryLength(coordinates);
    const elevationGainMeters = elevationGainOf(coordinates);
    const descentMeters = activityType === 'hike' ? elevationLossOf(coordinates) : 0;

    const estimate = estimateSportMetrics(activityType, distanceMeters, elevationGainMeters, {
      descentMeters,
      distance3DMeters: distanceMeters,
    });

    return {
      distanceMeters,
      elevationGainMeters,
      durationSeconds: estimate.durationSeconds,
      estimate,
      elevationProfile: buildElevationProfile(coordinates),
    };
  }, [coordinates, activityType]);

  const addWaypoint = useCallback((lngLat: LngLat) => {
    setImported(null);
    setError(null);
    setInfo(null);
    const mode = routingModeRef.current;
    setPlan((current) => appendWaypoint(current, lngLat, mode));
  }, []);

  const undo = useCallback(() => {
    setImported(null);
    setError(null);
    setInfo(null);
    setPlan(undoLastWaypoint);
  }, []);

  const clear = useCallback(() => {
    setImported(null);
    setPlan(emptySegmentPlan());
    setError(null);
    setInfo(null);
  }, []);

  const changeActivityType = useCallback((next: ActivityType) => {
    setActivityType(next);
    setInfo(null);
    const nextMode = defaultRoutingModeForSport(next);
    routingModeRef.current = nextMode;
    setRoutingMode(nextMode);
    // The sport profile changes the costing, so existing legs are re-planned
    // while keeping the mode the user chose for each one.
    setPlan((current) =>
      current.segments.length > 0 ? { ...current, segments: [] } : current,
    );
  }, []);

  const changeRoutingMode = useCallback((next: SegmentRoutingMode) => {
    routingModeRef.current = next;
    setRoutingMode(next);
    setInfo(
      next === 'straight'
        ? 'Mode Off-Trail aktif: segmen berikutnya memakai garis lurus.'
        : 'Mode Ikuti Jalur aktif: segmen berikutnya menempel jalan dan setapak.',
    );
  }, []);

  const importGpx = useCallback(
    async (file: File) => {
      setError(null);
      setInfo(null);
      try {
        const parsed = await readGpxFile(file);
        setPlan(emptySegmentPlan());
        setImported({ coordinates: parsed.coordinates, name: parsed.name });
        setInfo(`GPX diimpor: ${parsed.name ?? file.name} (${parsed.coordinates.length} titik).`);
        mapRef.current?.fitCoordinates(parsed.coordinates);
      } catch (cause) {
        setImported(null);
        setError(cause instanceof Error ? cause.message : 'GPX gagal dibaca.');
      }
    },
    [mapRef],
  );

  const exportGpx = useCallback(
    async (title: string) => {
      if (!coordinates) {
        setError('Belum ada rute untuk diekspor.');
        return;
      }
      setError(null);
      try {
        const result = await exportGpxFile(
          gpxFileName(title),
          buildGpx(title, coordinates, {
            sportType: activityType,
            distanceMeters: metrics?.distanceMeters,
            elevationGainMeters: metrics?.elevationGainMeters,
            durationSeconds: metrics?.durationSeconds,
          }),
        );
        setInfo(gpxExportMessage(result));
      } catch (cause) {
        setError(
          cause instanceof Error
            ? `Gagal mengekspor GPX: ${cause.message}`
            : 'Gagal mengekspor GPX. Coba lagi.',
        );
      }
    },
    [coordinates, activityType, metrics],
  );

  const saveRoute = useCallback(
    async (title: string) => {
      if (!coordinates || !metrics) {
        throw new Error('Belum ada rute untuk disimpan.');
      }
      if (!isSupabaseConfigured) {
        throw new Error(
          'Server ALLMOVA belum dikonfigurasi. Hubungi admin aplikasi.',
        );
      }
      if (!user) throw new Error('Sesi login tidak ditemukan. Silakan masuk kembali.');

      await savePlannedRoute({
        userId: user.id,
        title,
        activityType,
        distanceMeters: Math.round(metrics.distanceMeters),
        elevationGain: metrics.elevationGainMeters,
        durationSeconds: metrics.durationSeconds,
        coordinates,
        routingMode: summarizeRoutingMode(plan.segments),
        elevationProfile: metrics.elevationProfile,
      });
      setInfo(`Rute "${title}" tersimpan di Cloud ALLMOVA.`);
    },
    [coordinates, metrics, activityType, plan.segments, user],
  );

  const suggestedTitle = useMemo(() => {
    if (imported?.name) return imported.name;
    const profile = getProfile(activityType);
    const stamp = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
    return `${profile.label} ${stamp}`;
  }, [imported, activityType]);

  const provider = useMemo(() => {
    if (imported) return 'import' as const;
    if (plan.segments.length === 0) return null;
    if (plan.segments.some((segment) => segment.provider === 'straight')) return 'straight' as const;
    if (plan.segments.some((segment) => segment.provider === 'osrm')) return 'osrm' as const;
    return 'valhalla' as const;
  }, [imported, plan.segments]);

  const mapSegments = useMemo(() => routeSegmentsForMap(plan.segments), [plan.segments]);

  return {
    waypoints: plan.waypoints,
    segments: plan.segments,
    mapSegments,
    coordinates,
    metrics,
    activityType,
    routingMode,
    provider,
    isImported: Boolean(imported),
    hasStraightSegments: plan.segments.some((segment) => segment.routingMode === 'straight'),
    loading,
    error,
    info,
    suggestedTitle,
    addWaypoint,
    undo,
    clear,
    changeActivityType,
    changeRoutingMode,
    importGpx,
    exportGpx,
    saveRoute,
    dismissError: useCallback(() => setError(null), []),
    dismissInfo: useCallback(() => setInfo(null), []),
  };
}

export type RouteBuilderState = ReturnType<typeof useRouteBuilder>;
