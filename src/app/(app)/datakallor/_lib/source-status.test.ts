import { describe, expect, it } from "vitest";

import {
  awishCardStatus,
  awishLiveOf,
  nayaxFetchStatus,
  type AwishStatusSource,
} from "./source-status";

const TZ = "Europe/Stockholm";
// 12:00 i Stockholm.
const NOW = new Date("2026-12-06T11:00:00Z");
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const sp = (s: string) => s.replace(/ /g, " ");

const awish = (over: Partial<AwishStatusSource> = {}): AwishStatusSource => ({
  orders: 1200,
  lastSyncedAt: ago(3),
  credentials: { appIdLast4: "1234", appSecretLast4: "abcd", appKeyLast4: "wxyz" },
  lastRun: { at: ago(3), ok: true, message: null },
  historyDone: true,
  ...over,
});

describe("Awish-kortet på Datakällor", () => {
  it("grönt när hämtningen går", () => {
    const s = awishCardStatus(awish(), TZ, NOW);
    expect(s.status).toBe("ok");
    expect(sp(s.text)).toBe("Hämtat 11:57 · 1 200 order.");
  });

  it("rött när schemat inte har kört på 20 min, fast senaste körningen lyckades", () => {
    const s = awishCardStatus(
      awish({ lastSyncedAt: ago(20), lastRun: { at: ago(20), ok: true, message: null } }),
      TZ,
      NOW,
    );
    expect(s.status).toBe("critical");
    expect(sp(s.text)).toBe("Har inte hämtat sedan 11:40 – schemat går inte. 1 200 order.");
  });

  it("datum när det är från i går", () => {
    const s = awishCardStatus(
      awish({ lastSyncedAt: "2026-12-05T07:12:00Z", lastRun: null }),
      TZ,
      NOW,
    );
    expect(s.status).toBe("critical");
    expect(sp(s.text)).toMatch(/^Har inte hämtat sedan i går 08:12 – schemat går inte\./);
  });

  it("felet från Awish går först när körningarna misslyckas", () => {
    const s = awishCardStatus(
      awish({
        lastSyncedAt: ago(40),
        lastRun: { at: ago(2), ok: false, message: "Awish svarade med fel." },
      }),
      TZ,
      NOW,
    );
    expect(s.status).toBe("critical");
    expect(sp(s.text)).toMatch(/^Awish svarade med fel\./);
  });

  it("inte kopplad, och inte hämtat än", () => {
    expect(awishCardStatus(awish({ credentials: null }), TZ, NOW).status).toBe("neutral");
    const s = awishCardStatus(awish({ lastSyncedAt: null, lastRun: null }), TZ, NOW);
    expect(s.status).toBe("neutral");
    expect(sp(s.text)).toBe("Inte hämtat än · 1 200 order.");
  });

  it("den gröna pricken bygger på Awish-källans egen senaste hämtning", () => {
    expect(awishLiveOf(awish(), NOW)).toBe(true);
    expect(awishLiveOf(awish({ lastSyncedAt: ago(20) }), NOW)).toBe(false);
    expect(awishLiveOf(awish({ lastRun: { at: ago(1), ok: false, message: null } }), NOW)).toBe(
      false,
    );
    expect(awishLiveOf(awish({ credentials: null }), NOW)).toBe(false);
    expect(awishLiveOf(null, NOW)).toBe(false);
  });
});

describe("Nayax-hämtningen (Lynx och inloggningen)", () => {
  it("grönt när senaste hämtningen är färsk", () => {
    expect(nayaxFetchStatus({ lastOkAt: ago(4), lastErrorAt: null }, NOW)).toBe("ok");
  });

  it("rött efter 15 min utan hämtning (schemat går inte)", () => {
    expect(nayaxFetchStatus({ lastOkAt: ago(20), lastErrorAt: null }, NOW)).toBe("stopped");
  });

  it("fel när ett nyare fel finns, neutralt utan hämtning", () => {
    expect(nayaxFetchStatus({ lastOkAt: ago(30), lastErrorAt: ago(2) }, NOW)).toBe("error");
    expect(nayaxFetchStatus({ lastOkAt: null, lastErrorAt: null }, NOW)).toBe("none");
  });
});
