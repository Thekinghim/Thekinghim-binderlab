import { describe, expect, it } from "vitest";

import { MAX_ZOOM, NO_ZOOM, toPicture, zoomAt } from "./camera-zoom";

const size = { width: 800, height: 400 };
const at = (x: number, y: number) => ({ x, y });

describe("zoom i livebilden", () => {
  it("det man zoomar in på ligger kvar under fingret", () => {
    const z = zoomAt(NO_ZOOM, 2, at(100, 50), at(100, 50), size);
    expect(z).toEqual({ scale: 2, x: -100, y: -50 });
    // Punkten (100, 50) i bilden ritas på x + 100·2 = 100.
    expect(z.x + 100 * z.scale).toBe(100);
    expect(zoomAt(z, 1.5, at(100, 50), at(100, 50), size)).toEqual({ scale: 3, x: -200, y: -100 });
  });
  it("bilden följer fingret men går aldrig utanför kanten", () => {
    const z = zoomAt(NO_ZOOM, 2, at(0, 0), at(0, 0), size);
    expect(zoomAt(z, 1, at(0, 0), at(30, -20), size)).toEqual({ scale: 2, x: 30, y: -20 });
    expect(zoomAt(z, 1, at(0, 0), at(9999, -9999), size)).toEqual({ scale: 2, x: 400, y: -200 });
  });
  it("mellan 1 och max; utzoomad ligger bilden i mitten", () => {
    const z = zoomAt(NO_ZOOM, 99, at(300, 100), at(300, 100), size);
    expect(z.scale).toBe(MAX_ZOOM);
    expect(zoomAt(z, 0.001, at(5, 5), at(5, 5), size)).toEqual(NO_ZOOM);
  });
  it("stående telefon: nedåt på skärmen är åt höger i bilden", () => {
    expect(toPicture(at(0, 10), true)).toEqual({ x: 10, y: -0 });
    expect(toPicture(at(10, 0), true)).toEqual({ x: 0, y: -10 });
    expect(toPicture(at(3, 4), false)).toEqual({ x: 3, y: 4 });
  });
});
