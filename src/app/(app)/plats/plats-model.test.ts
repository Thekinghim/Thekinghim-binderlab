import { describe, expect, it } from "vitest";

import { agoText, fitView, project } from "./plats-model";

describe("kartan", () => {
  it("projicerar Göteborg till rätt ruta vid zoom 10", () => {
    const p = project({ lat: 57.7089, lng: 11.9746 }, 10);
    expect(Math.floor(p.x / 256)).toBe(546);
    expect(Math.floor(p.y / 256)).toBe(309);
  });

  it("passar in punkterna, en punkt nära, ingen punkt i Göteborgstrakten", () => {
    const two = fitView(
      [
        { lat: 57.7, lng: 11.97 },
        { lat: 57.87, lng: 11.98 },
      ],
      400,
      380,
    );
    expect(two.zoom).toBeGreaterThanOrEqual(9);
    expect(two.zoom).toBeLessThanOrEqual(12);
    expect(two.center.lat).toBeCloseTo(57.785, 3);
    expect(fitView([{ lat: 1, lng: 2 }], 400, 380)).toEqual({
      zoom: 14,
      center: { lat: 1, lng: 2 },
    });
    expect(fitView([], 400, 380).zoom).toBe(9);
  });

  it("hur länge sedan", () => {
    const now = Date.parse("2026-12-19T15:00:00Z");
    expect(agoText("2026-12-19T14:59:30Z", now)).toBe("nyss");
    expect(agoText("2026-12-19T14:56:00Z", now)).toBe("för 4 min sedan");
    expect(agoText("2026-12-19T13:00:00Z", now)).toBe("för 2 tim sedan");
    expect(agoText("2026-12-18T15:00:00Z", now)).toBe("för 1 dag sedan");
  });
});
