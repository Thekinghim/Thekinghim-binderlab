import { describe, expect, it } from "vitest";

import {
  SCHEDULE_MAX_AGE_MINUTES,
  scheduleStopped,
  staleReadTag,
  stockToneOf,
  syncedAtOf,
  syncStateOf,
} from "./data-status";
import type { SyncSourceFacts } from "./index";

const NOW = new Date("2026-12-06T12:00:00Z");
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const source = (over: Partial<SyncSourceFacts> = {}): SyncSourceFacts => ({
  id: "s1",
  name: "Awish",
  lastSuccessAt: ago(3),
  lastRunAt: ago(3),
  lastError: null,
  failures: 0,
  createdAt: ago(60 * 24 * 30),
  ...over,
});

describe("syncStateOf: samma regel som vakten", () => {
  it("ok när hämtningen går, och utan schemalagda källor", () => {
    expect(syncStateOf([source()], NOW)).toBe("ok");
    expect(syncStateOf([], NOW)).toBe("ok");
  });

  it("stale när schemat inte har kört på 45 min (inget fel sparat)", () => {
    expect(syncStateOf([source({ lastSuccessAt: ago(45), lastRunAt: ago(45) })], NOW)).toBe(
      "stale",
    );
  });

  it("failed när Awish svarar med fel i körningar som går", () => {
    const failing = source({ lastSuccessAt: ago(40), lastRunAt: ago(2), lastError: "13" });
    expect(syncStateOf([failing], NOW)).toBe("failed");
  });

  it("failed efter tre misslyckade körningar i rad, även inom 30 min", () => {
    expect(syncStateOf([source({ failures: 3, lastError: "fel" })], NOW)).toBe("failed");
  });

  it("den sämsta källan bestämmer", () => {
    expect(
      syncStateOf(
        [source(), source({ id: "s2", lastSuccessAt: ago(90), lastRunAt: ago(90) })],
        NOW,
      ),
    ).toBe("stale");
  });

  it("en ny källa som aldrig har lyckats räknas från när den kopplades", () => {
    expect(syncStateOf([source({ lastSuccessAt: null, createdAt: ago(5) })], NOW)).toBe("ok");
    expect(
      syncStateOf([source({ lastSuccessAt: null, lastRunAt: null, createdAt: ago(60) })], NOW),
    ).toBe("stale");
  });
});

describe("syncedAtOf", () => {
  it("den källa som släpar mest, null utan lyckad hämtning", () => {
    expect(
      syncedAtOf([source({ lastSuccessAt: ago(2) }), source({ lastSuccessAt: ago(50) })]),
    ).toBe(ago(50));
    expect(syncedAtOf([source({ lastSuccessAt: null })])).toBeNull();
  });
});

describe("scheduleStopped (Datakällor)", () => {
  it("efter 15 min utan hämtning", () => {
    expect(SCHEDULE_MAX_AGE_MINUTES).toBe(15);
    expect(scheduleStopped(ago(10), NOW)).toBe(false);
    expect(scheduleStopped(ago(20), NOW)).toBe(true);
    expect(scheduleStopped(null, NOW)).toBe(false);
  });
});

describe("lagret från Awish", () => {
  it("gult efter 30 min, rött efter 2 h", () => {
    expect(stockToneOf(ago(10), NOW)).toBe("ok");
    expect(stockToneOf(ago(45), NOW)).toBe("warning");
    expect(stockToneOf(ago(150), NOW)).toBe("critical");
    expect(stockToneOf(null, NOW)).toBe("critical");
  });

  it("taggen på kortet bara när automaten släpar", () => {
    expect(staleReadTag(ago(10), NOW)).toBeNull();
    expect(staleReadTag(ago(45), NOW)).toBe("läst för 45 min sedan");
    expect(staleReadTag(ago(185), NOW)).toBe("läst för 3 h sedan");
    expect(staleReadTag(ago(60 * 50), NOW)).toBe("läst för 2 dygn sedan");
    expect(staleReadTag(null, NOW)).toBeNull();
  });
});
