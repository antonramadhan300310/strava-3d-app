import type { LngLat } from './polyline';

export type LatLng = { lat: number; lng: number };

export type CoordinateMatch = LatLng & {
  /** `[lng, lat]`, ready for a route waypoint. */
  coords: LngLat;
  /** Human label, e.g. the place name from a Google Maps URL. */
  label: string;
  source: 'coordinates' | 'google-maps';
  /** The point came from geocoding a place name, not a coordinate in the link. */
  approximate?: boolean;
};

export type ResolvedPlaceInput =
  | ({ kind: 'coordinates' } & CoordinateMatch)
  | { kind: 'notice'; message: string }
  | { kind: 'query'; query: string };

export const SHORT_MAPS_LINK_MESSAGE =
  'Link pendek goo.gl tidak memuat koordinat langsung—buka di Google Maps lalu salin titik koordinat atau URL lengkapnya';

export const MAPS_URL_WITHOUT_COORDS_MESSAGE =
  'URL Google Maps ini tidak memuat titik koordinat—buka pin di Google Maps lalu salin koordinatnya';

/**
 * Degrees, whitespace, comma or semicolon between the pair, optional
 * surrounding parentheses. Anchored so free text with two numbers in it is not
 * mistaken for a coordinate.
 */
const COORDINATE_PATTERN =
  /^\s*\(?\s*([+-]?\d{1,3}(?:\.\d+)?)\s*(?:,|;|\s)\s*([+-]?\d{1,3}(?:\.\d+)?)\s*\)?\s*$/;

const LOOSE_PAIR_PATTERN = /([+-]?\d{1,3}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)/;

const GOOGLE_HOST_PATTERN = /(^|\.)google\.[a-z.]+$/i;
const SHORT_LINK_HOSTS = new Set(['maps.app.goo.gl']);
const SCHEME_LESS_URL_PATTERN =
  /^(?:maps\.app\.goo\.gl|goo\.gl|(?:www\.|maps\.)?google\.[a-z.]+)\//i;
/** A Google Maps URL anywhere inside pasted share text, with or without a scheme. */
const GOOGLE_MAPS_URL_IN_TEXT_PATTERN =
  /(?:https?:\/\/)?(?:maps\.app\.goo\.gl|goo\.gl|(?:www\.|maps\.)?google\.[a-z.]+)\/[^\s<>"'`]+/gi;

const GOOGLE_PIN_PATTERN = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/;
const GOOGLE_AT_PATTERN = /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/;
const GOOGLE_PLACE_PATTERN = /\/maps\/place\/([^/?#]+)/i;

const EARTH_RADIUS_M = 6_371_000;

export function isValidLatitude(value: number): boolean {
  return Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLongitude(value: number): boolean {
  return Number.isFinite(value) && value >= -180 && value <= 180;
}

export function isValidLatLng(lat: number, lng: number): boolean {
  return isValidLatitude(lat) && isValidLongitude(lng);
}

/** Parses raw pasted coordinates; returns `null` for anything else. */
export function parseCoordinates(input: string): LatLng | null {
  const match = input.trim().match(COORDINATE_PATTERN);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  return isValidLatLng(lat, lng) ? { lat, lng } : null;
}

function parseUrl(input: string): URL | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : SCHEME_LESS_URL_PATTERN.test(trimmed)
      ? `https://${trimmed}`
      : null;
  if (!candidate) return null;
  try {
    return new URL(candidate);
  } catch {
    return null;
  }
}

export function isShortMapsLink(input: string): boolean {
  const url = parseUrl(input);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return SHORT_LINK_HOSTS.has(host) || (host === 'goo.gl' && url.pathname.startsWith('/maps'));
}

export function isGoogleMapsUrl(input: string): boolean {
  const url = parseUrl(input);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  const isGoogleHost = GOOGLE_HOST_PATTERN.test(host) || /^maps\.google\.[a-z.]+$/i.test(host);
  return isGoogleHost && (url.pathname.includes('/maps') || host.startsWith('maps.google.'));
}

/** Strips sentence punctuation that share text leaves glued to the URL. */
function trimUrlTail(value: string): string {
  return value.replace(/[)\].,;:!?'"»]+$/g, '');
}

/**
 * Finds a Google Maps URL inside pasted text, e.g. a WhatsApp share such as
 * `Basecamp Gunung Putri https://maps.app.goo.gl/xxxx`. Returns a scheme-qualified
 * URL, or `null` when the text holds no Google Maps link.
 */
export function extractGoogleMapsUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const matches = trimmed.match(GOOGLE_MAPS_URL_IN_TEXT_PATTERN) ?? [];
  for (const raw of matches) {
    const cleaned = trimUrlTail(raw.trim());
    if (!cleaned) continue;
    const candidate = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
    if (isShortMapsLink(candidate) || isGoogleMapsUrl(candidate)) return candidate;
  }
  return null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value.replace(/\+/g, ' ');
  }
}

function parseCoordinatePair(value: string): LatLng | null {
  const direct = parseCoordinates(value);
  if (direct) return direct;
  const match = value.match(LOOSE_PAIR_PATTERN);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  return isValidLatLng(lat, lng) ? { lat, lng } : null;
}

function pickCoordinates(input: string, url: URL): LatLng | null {
  // A dropped pin is the most precise source; `!3d!4d` beats the map centre.
  for (const pattern of [GOOGLE_PIN_PATTERN, GOOGLE_AT_PATTERN]) {
    const match = input.match(pattern);
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (isValidLatLng(lat, lng)) return { lat, lng };
  }
  for (const key of ['q', 'll', 'destination', 'daddr', 'query']) {
    const value = url.searchParams.get(key);
    if (!value) continue;
    const pair = parseCoordinatePair(value);
    if (pair) return pair;
  }
  return null;
}

export type GoogleMapsMatch = LatLng & { label: string | null };

export function parseGoogleMapsUrl(input: string): GoogleMapsMatch | null {
  const trimmed = input.trim();
  if (!isGoogleMapsUrl(trimmed)) return null;
  const url = parseUrl(trimmed);
  if (!url) return null;

  const coords = pickCoordinates(trimmed, url);
  if (!coords) return null;

  const placeMatch = url.pathname.match(GOOGLE_PLACE_PATTERN);
  const placeName = placeMatch ? safeDecode(placeMatch[1]).trim() : '';
  return {
    ...coords,
    label: placeName ? `${placeName} (Google Maps)` : null,
  };
}

export function formatCoordinateLabel(lat: number, lng: number): string {
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

/**
 * Instant, offline interpretation of a search box value: a pasted coordinate,
 * a Google Maps URL (also when embedded in share text), a short-link notice, or
 * a normal text query.
 */
export function resolvePlaceInput(input: string): ResolvedPlaceInput {
  const trimmed = input.trim();
  if (!trimmed) return { kind: 'query', query: '' };

  const urlCandidate = extractGoogleMapsUrl(trimmed) ?? trimmed;

  if (isShortMapsLink(urlCandidate)) {
    return { kind: 'notice', message: SHORT_MAPS_LINK_MESSAGE };
  }

  if (isGoogleMapsUrl(urlCandidate)) {
    const match = parseGoogleMapsUrl(urlCandidate);
    if (!match) return { kind: 'notice', message: MAPS_URL_WITHOUT_COORDS_MESSAGE };
    return {
      kind: 'coordinates',
      ...match,
      coords: [match.lng, match.lat],
      label: match.label ?? formatCoordinateLabel(match.lat, match.lng),
      source: 'google-maps',
    };
  }

  const coords = parseCoordinates(trimmed);
  if (coords) {
    return {
      kind: 'coordinates',
      ...coords,
      coords: [coords.lng, coords.lat],
      label: formatCoordinateLabel(coords.lat, coords.lng),
      source: 'coordinates',
    };
  }

  return { kind: 'query', query: normalizeIndonesianQuery(trimmed) };
}

const ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bjln\.?\s+/gi, 'Jalan '],
  [/\bjl\.?\s+/gi, 'Jalan '],
  [/\bkomp\.?\s+/gi, 'Komplek '],
  [/\bgg\.?\s+/gi, 'Gang '],
  [/\bgn\.?\s+/gi, 'Gunung '],
  [/\bkec\.?\s+/gi, 'Kecamatan '],
  [/\bkab\.?\s+/gi, 'Kabupaten '],
  [/\brsud?\b/gi, 'Rumah Sakit'],
];

/** Expands the Indonesian address abbreviations people actually type. */
export function normalizeIndonesianQuery(input: string): string {
  let result = input.trim().replace(/\s+/g, ' ');
  for (const [pattern, replacement] of ABBREVIATIONS) {
    result = result.replace(pattern, replacement);
  }
  return result.replace(/\s+/g, ' ').trim();
}

/** Great-circle distance in metres. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const toRad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** `450 m`, `2,4 km`, `12 km` — Indonesian decimal comma. */
export function formatDistanceMeters(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `${Math.round(meters)} m`;
  const km = meters / 1000;
  const text = km < 10 ? km.toFixed(1).replace('.', ',') : String(Math.round(km));
  return `${text} km`;
}
