import { describe, expect, it } from "vitest";

import { buildWidgetToday, widgetMachineName } from "./model";

const now = new Date("2026-12-19T15:00:00Z");

describe("svaret till widgeten", () => {
  it("summerar, sorterar automaterna och jämför med förra veckan", () => {
    const r = buildWidgetToday(
      {
        date: "2026-12-19",
        timeZone: "Europe/Stockholm",
        machines: [
          {
            code: "BL-1",
            name: "A",
            store: "Söt och salt Lerum",
            ore: 10_000,
            count: 2,
            lastAt: "2026-12-19T10:00:00.000Z",
          },
          {
            code: "BL-2",
            name: "B",
            store: null,
            ore: 45_050,
            count: 3,
            lastAt: "2026-12-19T14:00:00.000Z",
          },
          { code: "BL-3", name: "C", store: "söt & salt kungälv", ore: 0, count: 0, lastAt: null },
        ],
        yesterdayOre: 30_000,
        lastWeekOre: 40_000,
        syncedAt: null,
        hourOre: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10_049],
      },
      now,
    );
    expect(r.hours).toHaveLength(24);
    expect(r.hours[11]).toBe(100);
    expect(r.hours[12]).toBe(0);
    expect(r.totalKr).toBe(551);
    expect(r.count).toBe(5);
    expect(r.lastAt).toBe("2026-12-19T14:00:00.000Z");
    expect(r.machines.map((m) => [m.name, m.kr])).toEqual([
      ["B", 451],
      ["Lerum", 100],
      ["Kungälv", 0],
    ]);
    expect(r.yesterdayKr).toBe(300);
    expect(r.lastWeekKr).toBe(400);
    expect(r.vsLastWeekPct).toBe(38);
    expect(r.generatedAt).toBe(now.toISOString());
  });

  it("ingen jämförelse när förra veckan var 0, och inga köp alls", () => {
    const r = buildWidgetToday(
      {
        date: "2026-12-19",
        timeZone: "UTC",
        machines: [],
        yesterdayOre: 0,
        lastWeekOre: 0,
        syncedAt: null,
      },
      now,
    );
    expect(r).toMatchObject({
      totalKr: 0,
      count: 0,
      lastAt: null,
      vsLastWeekPct: null,
      machines: [],
    });
  });

  it("namnet: butiken utan Söt och salt, annars automatens namn eller kod", () => {
    expect(widgetMachineName({ code: "X", name: "N", store: "Söt och salt alingsås" })).toBe(
      "Alingsås",
    );
    expect(widgetMachineName({ code: "X", name: "Sega gubben", store: null })).toBe("Sega gubben");
    expect(widgetMachineName({ code: "BL-9", name: " ", store: "" })).toBe("BL-9");
  });

  it("två automater med samma namn får koden efter", () => {
    const r = buildWidgetToday(
      {
        date: "2026-12-19",
        timeZone: "UTC",
        machines: [
          {
            code: "BL-1",
            name: "A",
            store: "Söt och salt Kungälv",
            ore: 200,
            count: 1,
            lastAt: null,
          },
          {
            code: "BL-2",
            name: "B",
            store: "Söt och salt Kungälv",
            ore: 100,
            count: 1,
            lastAt: null,
          },
        ],
        yesterdayOre: 0,
        lastWeekOre: 0,
        syncedAt: null,
      },
      now,
    );
    expect(r.machines.map((m) => m.name)).toEqual(["Kungälv BL-1", "Kungälv BL-2"]);
  });
});
