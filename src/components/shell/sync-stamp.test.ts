import { describe, expect, it } from "vitest";

import { dayStamp, newerSync, syncLabel, syncStamp } from "./sync-stamp";

const TZ = "Europe/Stockholm";
// 12:00 i Stockholm (CET, UTC+1).
const NOW = new Date("2026-12-06T11:00:00Z");
const sp = (s: string | null) => (s ?? "").replace(/ /g, " ");

describe("syncStamp", () => {
  it("bara klockslaget i dag", () => {
    expect(syncStamp("2026-12-06T10:15:00Z", NOW, TZ)).toBe("11:15");
  });

  it("'i går' när synken är från i går (en gammal synk ser inte ut som i dag)", () => {
    expect(syncStamp("2026-12-05T22:10:00Z", NOW, TZ)).toBe("i går 23:10");
  });

  it("datum och tid när den är äldre", () => {
    expect(sp(syncStamp("2026-12-03T22:10:00Z", NOW, TZ))).toBe("3 dec. 23:10");
  });

  it("dagen räknas i organisationens tidszon", () => {
    // 23:30 UTC den 5:e är 00:30 den 6:e i Stockholm: i dag.
    expect(syncStamp("2026-12-05T23:30:00Z", NOW, TZ)).toBe("00:30");
  });

  it("null för en ogiltig tid", () => {
    expect(syncStamp("nej", NOW, TZ)).toBeNull();
  });
});

describe("syncLabel", () => {
  it("failed och stale är problem med datum", () => {
    expect(syncLabel("failed", "2026-12-05T22:10:00Z", NOW, TZ)).toEqual({
      text: "Awish svarar inte · senast i går 23:10",
      tone: "critical",
      problem: true,
    });
    expect(syncLabel("stale", "2026-12-06T10:15:00Z", NOW, TZ)).toEqual({
      text: "Gammal data · hämtat 11:15",
      tone: "warning",
      problem: true,
    });
  });

  it("ok är lugnt", () => {
    expect(syncLabel("ok", "2026-12-06T10:58:00Z", NOW, TZ)).toMatchObject({
      text: "Hämtat 11:58",
      problem: false,
    });
    expect(syncLabel(undefined, null, NOW, TZ).text).toBe("Inget hämtat än");
    expect(syncLabel("no-orders", null, NOW, TZ).text).toBe("Ansluten · inga order än");
  });
});

describe("newerSync: skalet följer sidan efter en klientnavigering", () => {
  const layout = {
    syncedAt: "2026-12-06T10:58:00Z",
    syncState: "ok" as const,
    checkedAt: "2026-12-06T11:00:00Z",
  };

  it("en senare ögonblicksbild från sidan vinner (skalet ritas inte om vid navigering)", () => {
    const live = {
      syncedAt: "2026-12-06T10:58:00Z",
      syncState: "stale" as const,
      checkedAt: "2026-12-06T11:40:00Z",
    };
    expect(newerSync(layout, live)).toEqual(live);
  });

  it("en äldre ögonblicksbild ändrar inget (skalet har ritats om efter den)", () => {
    const live = {
      syncedAt: "2026-12-06T09:00:00Z",
      syncState: "stale" as const,
      checkedAt: "2026-12-06T10:00:00Z",
    };
    expect(newerSync(layout, live)).toEqual(layout);
    expect(newerSync(layout, null)).toEqual(layout);
  });
});

describe("dayStamp", () => {
  it("'i dag' före klockslaget, annars som syncStamp", () => {
    expect(dayStamp("2026-12-06T08:39:00Z", NOW, TZ)).toBe("i dag 09:39");
    expect(dayStamp("2026-12-05T22:10:00Z", NOW, TZ)).toBe("i går 23:10");
    expect(sp(dayStamp("2026-12-03T22:10:00Z", NOW, TZ))).toBe("3 dec. 23:10");
    expect(dayStamp("nej", NOW, TZ)).toBeNull();
  });
});
