/** Zoom i livebilden. Förskjutningen räknas i px från bildens mitt, i bildens egna riktning. */
export interface Zoom {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}
export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Size {
  readonly width: number;
  readonly height: number;
}

export const MAX_ZOOM = 6;
export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };

const clamp = (v: number, limit: number) => Math.min(limit, Math.max(-limit, v));

/** Zoomar med `factor` så att det som var under `from` hamnar under `to`; aldrig utanför bilden. */
export function zoomAt(z: Zoom, factor: number, from: Point, to: Point, size: Size): Zoom {
  const scale = Math.min(MAX_ZOOM, Math.max(1, z.scale * factor));
  const k = scale / z.scale;
  return {
    scale,
    x: clamp(to.x - (from.x - z.x) * k, (size.width * (scale - 1)) / 2) + 0,
    y: clamp(to.y - (from.y - z.y) * k, (size.height * (scale - 1)) / 2) + 0,
  };
}

/** Skärmens riktning → bildens. I storskärm på en stående telefon ligger bilden på sidan. */
export const toPicture = (p: Point, sideways: boolean): Point =>
  sideways ? { x: p.y, y: -p.x } : p;
