export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371.0088;
const DEG_TO_RAD = Math.PI / 180;

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;

  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function gridCell(lat: number, lng: number, sizeDeg: number): string {
  return `${Math.floor(lat / sizeDeg)}:${Math.floor(lng / sizeDeg)}`;
}

/** Coarser cells used for surge pricing (roughly 2 km at Bengaluru's latitude). */
export function zoneKey(lat: number, lng: number): string {
  return `${Math.floor(lat / 0.02)}:${Math.floor(lng / 0.02)}`;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export interface EtaInput {
  orderStatus: string;
  rider: LatLng | null;
  restaurant: LatLng;
  dropoff: LatLng;
  speedKmh: number;
  bufferSeconds: number;
  stopsBefore?: number;
}

export interface EtaResult {
  etaSeconds: number;
  distanceKm: number;
}

/**
 * Straight-line distance converted to riding time. It is deliberately simple:
 * pickup leg (if any) + dropoff leg, a fixed handover buffer, and an extra
 * two minutes for each earlier drop on a batched route.
 */
export function estimateEta(input: EtaInput): EtaResult | null {
  const { orderStatus, rider, restaurant, dropoff } = input;

  if (orderStatus === 'DELIVERED') {
    return { etaSeconds: 0, distanceKm: 0 };
  }
  if (!rider) return null;
  if (!['READY', 'PICKED_UP'].includes(orderStatus)) return null;

  let distanceKm: number;
  if (orderStatus === 'PICKED_UP') {
    distanceKm = haversineKm(rider, dropoff);
  } else {
    distanceKm = haversineKm(rider, restaurant) + haversineKm(restaurant, dropoff);
  }

  const travelSeconds = (distanceKm / Math.max(1, input.speedKmh)) * 3600;
  const stopsPenalty = Math.max(0, input.stopsBefore ?? 0) * 120;
  const etaSeconds = Math.max(30, Math.round(travelSeconds + input.bufferSeconds + stopsPenalty));
  return { etaSeconds, distanceKm: round(distanceKm, 3) };
}

/** Cosine similarity of two lat/lng vectors. Good enough for "same direction" checks. */
export function directionSimilarity(from: LatLng, a: LatLng, b: LatLng): number {
  const v1 = { x: a.lng - from.lng, y: a.lat - from.lat };
  const v2 = { x: b.lng - from.lng, y: b.lat - from.lat };
  const m1 = Math.hypot(v1.x, v1.y);
  const m2 = Math.hypot(v2.x, v2.y);
  if (m1 < 1e-9 || m2 < 1e-9) return 1;
  return (v1.x * v2.x + v1.y * v2.y) / (m1 * m2);
}

export function pointAtRadius(center: LatLng, radiusKm: number, angle: number): LatLng {
  // Equirectangular approximation is plenty for placing simulated actors.
  const dLat = (radiusKm / 111.32) * Math.cos(angle);
  const dLng = (radiusKm / (111.32 * Math.cos(center.lat * DEG_TO_RAD))) * Math.sin(angle);
  return { lat: center.lat + dLat, lng: center.lng + dLng };
}
