import { describe, expect, it, vi } from "vitest";

import type { PayoutRecord } from "@/server/accounting/queries";

vi.mock("server-only", () => ({}));

const { providerPayouts, uncoveredRanges } = await import("./incoming");

const payout = (p: Partial<PayoutRecord>) =>
  ({
    provider: "loomis",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-10",
    paidOn: "2026-12-12",
    amountOre: 100,
    ...p,
  }) as PayoutRecord;

describe("providerPayouts", () => {
  it("utan utbetalning: från månadens början", () => {
    expect(providerPayouts([payout({ provider: "nayax" })], "loomis", "2026-12-29")).toEqual({
      last: null,
      receivedMonthOre: 0,
      from: "2026-12-01",
    });
  });

  it("senast inkommen och sist betalda dag kan vara olika utbetalningar", () => {
    const r = providerPayouts(
      [
        payout({ periodEnd: "2026-12-20", paidOn: "2026-12-21", amountOre: 300 }),
        payout({ periodEnd: "2026-12-10", paidOn: "2026-12-23", amountOre: 200 }),
        payout({ periodEnd: "2026-11-30", paidOn: "2026-11-30", amountOre: 900 }),
      ],
      "loomis",
      "2026-12-29",
    );
    expect(r).toEqual({
      last: { amountOre: 200, date: "2026-12-23", coveredTo: "2026-12-20" },
      receivedMonthOre: 500,
      from: "2026-12-21",
    });
  });

  it("utan betaldag räknas periodens sista dag", () => {
    const r = providerPayouts([payout({ paidOn: null })], "loomis", "2026-12-29");
    expect(r.last?.date).toBe("2026-12-10");
  });
});

describe("uncoveredRanges", () => {
  const r = (periodStart: string, periodEnd: string) => payout({ periodStart, periodEnd });
  it("hittar dagarna mellan utbetalningar, oavsett ordning", () => {
    expect(uncoveredRanges([r("2026-12-16", "2026-12-20"), r("2026-12-01", "2026-12-10")])).toEqual(
      [{ start: "2026-12-11", end: "2026-12-15" }],
    );
  });
  it("inget när de ligger direkt efter varandra eller inuti varandra", () => {
    expect(
      uncoveredRanges([
        r("2026-12-01", "2026-12-20"),
        r("2026-12-03", "2026-12-05"),
        r("2026-12-21", "2026-12-22"),
      ]),
    ).toEqual([]);
    expect(uncoveredRanges([])).toEqual([]);
  });
});
