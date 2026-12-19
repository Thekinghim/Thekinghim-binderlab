import { describe, expect, it } from "vitest";

import { consentText, initials, parseReport } from "./model";

const now = new Date("2026-12-19T15:00:00Z");
const at = now.getTime() - 2_000;

describe("platsen från webbläsaren", () => {
  it("med noggrannhet, riktning och fart i km/h", () => {
    expect(
      parseReport({ lat: 57.7, lng: 11.9, accuracy: 8.4, heading: 91.6, speed: 15, at }, now),
    ).toEqual({
      latitude: 57.7,
      longitude: 11.9,
      accuracyM: 8,
      headingDeg: 92,
      speedKmh: 54,
      recordedAt: new Date(at),
    });
  });

  it("ingen riktning när man står still; okänd fart är null", () => {
    expect(parseReport({ lat: 1, lng: 1, heading: 90, speed: 0.2, at }, now)).toMatchObject({
      headingDeg: null,
      speedKmh: 1,
    });
    expect(parseReport({ lat: 1, lng: 1, heading: null, speed: null, at }, now)).toMatchObject({
      headingDeg: null,
      speedKmh: null,
      accuracyM: null,
    });
  });

  it("inget annat än giltiga platser", () => {
    for (const b of [
      null,
      "x",
      { lat: 91, lng: 1, at },
      { lat: 1, lng: "1", at },
      { lat: 1, lng: 1 },
      { lat: 1, lng: 1, at: now.getTime() + 5 * 60_000 },
      { lat: 1, lng: 1, at: now.getTime() - 2 * 3600_000 },
      { lat: Number.NaN, lng: 1, at },
    ]) {
      expect(parseReport(b, now)).toBeNull();
    }
  });
});

describe("godkännandet", () => {
  it("nämner vilka som ser platsen", () => {
    expect(consentText(["Mike"])).toContain("Jag godkänner att Mike i Binderlab ser var jag är");
    expect(consentText([])).toContain("de andra ägarna och adminerna");
  });

  it("initialer", () => {
    expect(initials("William Björkman")).toBe("WB");
    expect(initials("ml.berman")).toBe("MB");
    expect(initials("  ")).toBe("??");
  });
});
