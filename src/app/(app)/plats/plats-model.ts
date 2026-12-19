/**
 * "Var är vi" (/plats): rena funktioner för kartan, spårningen och texterna. Testas i
 * plats-model.test.ts.
 */

export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

/** Nyckeln i localStorage: den här telefonen delar (per organisation och person). */
/** Händelse på window när man börjar dela på /plats (LocationReporter startar då). */
export const SHARING_EVENT = "binderlab:plats-start";

/** localStorage: har personen redan svarat på frågan om att dela (på alla sidor)? */
export function askedKey(scope: string): string {
  return `binderlab:plats-fragad:${scope}`;
}

export function sharingKey(scope: string): string {
  return `binderlab:plats:${scope}`;
}

/** Avstånd i meter (haversine). */
export function distanceM(a: LatLng, b: LatLng): number {
  const r = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Ska platsen skickas nu? Oftare när man rör sig: i rörelse var 5:e sekund (minst 15 m),
 * annars när man flyttat 25 m, och alltid minst var 30:e sekund (så att "nyss" stämmer).
 */
export function shouldSend(sinceMs: number, movedM: number, speedMs: number | null): boolean {
  if (sinceMs < 4_000) return false;
  if (sinceMs >= 30_000) return true;
  const moving = speedMs !== null && speedMs >= 1;
  if (moving) return sinceMs >= 5_000 && movedM >= 15;
  return movedM >= 25;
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

/** Live (grön prick) om platsen är högst 2 minuter gammal. */
export const LIVE_MS = 2 * 60_000;
/** Äldre än så visas platsen blekt (Binderlab har inte varit öppet på telefonen på länge). */
export const STALE_MS = 30 * 60_000;

/** "Kör · 54 km/h", "Går", "Står still" eller null (okänt). */
export function motionText(speedKmh: number | null): string | null {
  if (speedKmh === null) return null;
  if (speedKmh >= 12) return `Kör · ${speedKmh} km/h`;
  if (speedKmh >= 3) return "Går";
  return "Står still";
}

/** Gränserna runt punkterna, för att passa in kartan. */
export function bounds(points: readonly LatLng[]): [[number, number], [number, number]] | null {
  if (points.length === 0) return null;
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  return [
    [Math.min(...lngs), Math.min(...lats)],
    [Math.max(...lngs), Math.max(...lats)],
  ];
}
