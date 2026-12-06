import { describe, expect, it } from "vitest";

import {
  VNDY_ERROR_MINUTES,
  VNDY_STALE_MINUTES,
  vndyLine,
  vndyPushLine,
  watchLines,
  type VndySourceFacts,
} from "./index";

const NOW = new Date("2026-12-06T12:00:00Z");
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const when = (iso: string) => `<${iso.slice(11, 16)}>`;

const source = (over: Partial<VndySourceFacts> = {}): VndySourceFacts => ({
  id: "v1",
  createdAt: ago(48 * 60),
  savedAt: ago(24 * 60),
  lastOkAt: ago(3),
  lastErrorAt: null,
  lastError: null,
  ...over,
});

describe("vakten för Vndy", () => {
  it("hämtning som fungerar ger ingen rad", () => {
    expect(vndyLine(source(), NOW, when)).toBeNull();
  });

  it("fel en kort stund larmar inte, fel som håller i sig larmar kritiskt", () => {
    expect(
      vndyLine(source({ lastOkAt: ago(10), lastErrorAt: ago(1), lastError: "x" }), NOW, when),
    ).toBeNull();
    const line = vndyLine(
      source({
        lastOkAt: ago(VNDY_ERROR_MINUTES + 1),
        lastErrorAt: ago(1),
        lastError: "Token nekad.",
      }),
      NOW,
      when,
    );
    expect(line).toMatchObject({ key: "vndy:v1", level: "critical", href: "/datakallor#vndy" });
    expect(line?.detail).toContain("Token nekad.");
  });

  it("ingen lyckad hämtning på en halvtimme larmar; aldrig hämtat räknas från token", () => {
    expect(vndyLine(source({ lastOkAt: ago(VNDY_STALE_MINUTES + 1) }), NOW, when)?.title).toContain(
      "sedan",
    );
    expect(vndyLine(source({ lastOkAt: null, savedAt: ago(5) }), NOW, when)).toBeNull();
    expect(vndyLine(source({ lastOkAt: null, savedAt: ago(60) }), NOW, when)?.title).toBe(
      "Köpen har aldrig hämtats från Vndy",
    );
  });

  it("ingår i vaktens rader", () => {
    const lines = watchLines(
      {
        reach: null,
        selfCheck: null,
        sync: [],
        alertRun: null,
        vndy: [source({ lastOkAt: ago(90) })],
      },
      NOW,
      when,
    );
    expect(lines.map((l) => l.key)).toContain("vndy:v1");
  });

  it("påfyllningar som inte nått Vndy: larmar efter 30 min, med Försök igen", () => {
    expect(vndyPushLine(source(), NOW, when)).toBeNull();
    expect(vndyPushLine(source({ pushPendingSince: [ago(10)] }), NOW, when)).toBeNull();
    const line = vndyPushLine(source({ pushPendingSince: [ago(45), ago(5)] }), NOW, when);
    expect(line).toMatchObject({
      key: "vndy:push:v1",
      level: "critical",
      href: "/datakallor#vndy",
      title: "Påfyllningarna i 2 automater har inte nått Vndy",
    });
    expect(line?.detail).toContain("försöker igen själv");
    expect(line?.detail).toContain("Försök igen");
    const stopped = vndyPushLine(source({ pushPendingSince: [ago(25 * 60)] }), NOW, when);
    expect(stopped?.detail).toContain("slutat försöka");
    expect(
      watchLines(
        {
          reach: null,
          selfCheck: null,
          sync: [],
          alertRun: null,
          vndy: [source({ pushPendingSince: [ago(45)] })],
        },
        NOW,
        when,
      ).map((l) => l.key),
    ).toContain("vndy:push:v1");
  });
});
