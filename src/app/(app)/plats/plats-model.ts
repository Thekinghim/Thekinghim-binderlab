/**
 * "Var är vi" (/plats): rena funktioner för kartan och texterna. Testas i plats-model.test.ts.
 * Kartan använder OpenStreetMaps rutor (256 px, Web Mercator).
 */

export const TILE = 256;
export const MIN_ZOOM = 3;
export const MAX_ZOOM = 17;

export interface MapPoint {
  readonly lat: number;
  readonly lng: number;
}

/** Punkten i "världspixlar" vid en zoomnivå. */
export function project(p: MapPoint, zoom: number): { x: number; y: number } {
  const scale = TILE * 2 ** zoom;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, p.lat));
  const s = Math.sin((lat * Math.PI) / 180);
  return {
    x: ((p.lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale,
  };
}

/** Den största zoomen där alla punkter ryms med marginal; mitten är mitt i punkterna. */
export function fitView(
  points: readonly MapPoint[],
  width: number,
  height: number,
  margin = 48,
): { zoom: number; center: MapPoint } {
  if (points.length === 0) return { zoom: 9, center: { lat: 57.75, lng: 12.1 } };
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const center = {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lng: (Math.min(...lngs) + Math.max(...lngs)) / 2,
  };
  if (points.length === 1) return { zoom: 14, center };
  for (let z = 15; z > MIN_ZOOM; z--) {
    const xy = points.map((p) => project(p, z));
    const w = Math.max(...xy.map((q) => q.x)) - Math.min(...xy.map((q) => q.x));
    const h = Math.max(...xy.map((q) => q.y)) - Math.min(...xy.map((q) => q.y));
    if (w <= width - 2 * margin && h <= height - 2 * margin) return { zoom: z, center };
  }
  return { zoom: MIN_ZOOM, center };
}

/** "nyss", "för 4 min sedan", "för 2 tim sedan", "för 3 dagar sedan". */
export function agoText(iso: string, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return "nyss";
  const m = Math.round(s / 60);
  if (m < 60) return `för ${m} min sedan`;
  const h = Math.round(m / 60);
  if (h < 24) return `för ${h} tim sedan`;
  const d = Math.round(h / 24);
  return d === 1 ? "för 1 dag sedan" : `för ${d} dagar sedan`;
}

/** Äldre än så visas platsen blekt på kartan (telefonen har inte hörts av på länge). */
export const STALE_MS = 30 * 60_000;
