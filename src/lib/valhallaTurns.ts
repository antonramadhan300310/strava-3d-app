import { decodePolyline, type LngLat } from './polyline';
import type { RouteTurn, RouteTurnDirection } from './guideRoute';

/**
 * Valhalla maneuver extraction shared by both routing entry points
 * (`fetchRoute` in `valhalla.ts` and `planRoute`/`planRouteSegment` in
 * `routePlannerEngine.ts`). DOM-free and network-free, so the Node tests can
 * load it without a platform stub.
 */

export type ValhallaManeuver = {
  /** Valhalla maneuver type code, see `mapValhallaManeuverType`. */
  type?: number;
  instruction?: string;
  /** Leg length in kilometres (`directions_options.units = 'kilometers'`). */
  length?: number;
  /** Index of the maneuver start inside the leg's shape. */
  begin_shape_index?: number;
  street_names?: string[];
  street_name?: string;
};

export type ValhallaLeg = {
  shape?: string;
  maneuvers?: ValhallaManeuver[];
};

const EARTH_RADIUS_METERS = 6371008.8;

function shapeSegmentMeters(from: LngLat, to: LngLat): number {
  const lat1 = (from[1] * Math.PI) / 180;
  const lat2 = (to[1] * Math.PI) / 180;
  const dLat = lat2 - lat1;
  const dLng = ((to[0] - from[0]) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

function shapeCumulativeMeters(shape: LngLat[]): number[] {
  const cumulative = [0];
  for (let i = 1; i < shape.length; i += 1) {
    cumulative.push(cumulative[i - 1] + shapeSegmentMeters(shape[i - 1], shape[i]));
  }
  return cumulative;
}

/**
 * Valhalla maneuver codes mapped to the compact guide vocabulary.
 * `null` covers start/none/transit/ferry maneuvers that are not turns.
 * Docs: https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/
 */
export function mapValhallaManeuverType(type: number | undefined): RouteTurnDirection | null {
  switch (type) {
    case 9: // slight right
    case 18: // ramp right
    case 23: // stay right
    case 38: // merge right
      return 'slight-right';
    case 10: // right
    case 11: // sharp right
    case 20: // exit right
      return 'right';
    case 16: // slight left
    case 19: // ramp left
    case 24: // stay left
    case 39: // merge left
      return 'slight-left';
    case 14: // sharp left
    case 15: // left
    case 21: // exit left
      return 'left';
    case 12: // uturn right
    case 13: // uturn left
      return 'uturn';
    case 8: // continue
    case 17: // ramp straight
    case 22: // stay straight
    case 25: // merge
    case 26: // roundabout enter
    case 27: // roundabout exit
      return 'straight';
    case 4: // destination
    case 5: // destination right
    case 6: // destination left
      return 'arrive';
    default:
      return null;
  }
}

function fallbackInstruction(direction: RouteTurnDirection): string {
  switch (direction) {
    case 'left':
      return 'Belok kiri';
    case 'slight-left':
      return 'Agak ke kiri';
    case 'right':
      return 'Belok kanan';
    case 'slight-right':
      return 'Agak ke kanan';
    case 'uturn':
      return 'Putar balik';
    default:
      return 'Lurus';
  }
}

function readStreetName(maneuver: ValhallaManeuver): string | undefined {
  const candidate = maneuver.street_names?.find(
    (name) => typeof name === 'string' && name.trim() && name.trim() !== '-',
  );
  const raw = candidate ?? maneuver.street_name;
  if (typeof raw !== 'string') return undefined;
  const name = raw.trim();
  return name && name !== '-' ? name : undefined;
}

/**
 * Flattens `trip.legs[].maneuvers` into ride-ordered turns with an absolute
 * `alongMeters`. Leg shapes are decoded at precision 6 and their cumulative
 * lengths are chained so a multi-waypoint plan keeps one distance axis.
 *
 * "Continue straight" and arrival maneuvers are dropped: they are not turns,
 * and alerting on them would only add noise on the watch.
 */
export function readValhallaTurns(legs: ValhallaLeg[] | undefined): RouteTurn[] {
  const turns: RouteTurn[] = [];
  let legOffset = 0;

  for (const leg of legs ?? []) {
    const shape = leg.shape ? decodePolyline(leg.shape, 6) : [];
    const cumulative = shapeCumulativeMeters(shape);

    for (const maneuver of leg.maneuvers ?? []) {
      const direction = mapValhallaManeuverType(maneuver.type);
      if (!direction || direction === 'straight' || direction === 'arrive') continue;

      const begin = maneuver.begin_shape_index ?? 0;
      const index = Math.min(Math.max(0, begin), Math.max(0, cumulative.length - 1));
      const streetName = readStreetName(maneuver);
      const instruction = maneuver.instruction?.trim() || fallbackInstruction(direction);

      turns.push({
        alongMeters: Math.round(legOffset + cumulative[index]),
        direction,
        instruction,
        ...(streetName ? { streetName } : {}),
      });
    }

    legOffset += cumulative[cumulative.length - 1] ?? 0;
  }

  return turns;
}
