import { describe, expect, it } from "vitest";

import { agoText, bounds, distanceM, motionText, shouldSend } from "./plats-model";

describe("spårningen", () => {
  it("avstånd i meter", () => {
    const d = distanceM({ lat: 57.7, lng: 11.97 }, { lat: 57.701, lng: 11.97 });
    expect(Math.round(d)).toBe(111);
  });

  it("skickar oftare i rörelse, aldrig oftare än var 4:e sekund, alltid var 30:e", () => {
    expect(shouldSend(3_000, 500, 20)).toBe(false);
    expect(shouldSend(6_000, 40, 10)).toBe(true);
    expect(shouldSend(6_000, 5, 10)).toBe(false);
    expect(shouldSend(10_000, 10, 0)).toBe(false);
    expect(shouldSend(10_000, 30, null)).toBe(true);
    expect(shouldSend(31_000, 0, 0)).toBe(true);
    expect(shouldSend(Infinity, 0, null)).toBe(true);
  });

  it("texterna", () => {
    const now = Date.parse("2026-12-19T15:00:00Z");
    expect(agoText("2026-12-19T14:59:30Z", now)).toBe("nyss");
    expect(agoText("2026-12-19T14:56:00Z", now)).toBe("för 4 min sedan");
    expect(motionText(54)).toBe("Kör · 54 km/h");
    expect(motionText(5)).toBe("Går");
    expect(motionText(0)).toBe("Står still");
    expect(motionText(null)).toBeNull();
  });

  it("gränserna runt punkterna", () => {
    expect(
      bounds([
        { lat: 57.7, lng: 11.9 },
        { lat: 57.9, lng: 12.1 },
      ]),
    ).toEqual([
      [11.9, 57.7],
      [12.1, 57.9],
    ]);
    expect(bounds([])).toBeNull();
  });
});
