/**
 * Order vars butiksandel räknas på vårt inköpspris eftersom pris mot kund saknas
 * (reservregeln i profit-split.ts). Bara underlag för ägarens varningar: uträkningen
 * ändras inte.
 */

import { describe, expect, it } from "vitest";

import { shareCostFallbacks } from "./share-fallback";
import { buildLedger } from "./ledger";
import { shareCostFallsBack } from "./profit-split";
import { agreement, NO_TAX, order, placement } from "./testing/fixtures";
import type { PurchasePrice } from "./types";

const split = agreement("s-1", "2026-01-01", null, {
  commissionBp: 5_000,
  commissionBase: "profit_after_costs",
});
const commission = agreement("s-2", "2026-01-01", null, { commissionBp: 2_000 });

function cp(
  titleId: string,
  unitCostOre: number,
  customerPriceOre: number | null,
  validFrom = "2026-01-01",
): PurchasePrice {
  return { titleId, unitCostOre, customerPriceOre, validFrom };
}

const NOV = { start: "2026-11-01", end: "2026-11-30" };

function sources(prices: PurchasePrice[], orders = defaultOrders()) {
  return {
    orders,
    prices,
    agreements: [split, commission],
    placements: [
      placement("m-1", "s-1", "2026-01-01", null),
      placement("m-2", "s-2", "2026-01-01", null),
    ],
    settings: NO_TAX,
  };
}

function defaultOrders() {
  return [
    order({ id: "a1", businessDate: "2026-11-02", titleId: "t-a", machineId: "m-1" }),
    order({ id: "a2", businessDate: "2026-11-05", titleId: "t-a", machineId: "m-1" }),
    order({ id: "b1", businessDate: "2026-11-03", titleId: "t-b", machineId: "m-1" }),
    // Före datumet: andelen räknas alltid på vårt pris, ingen varning.
    order({ id: "a0", businessDate: "2026-10-31", titleId: "t-a", machineId: "m-1" }),
    // Butik med provision: pris mot kund påverkar inget.
    order({ id: "c1", businessDate: "2026-11-04", titleId: "t-c", machineId: "m-2" }),
    // Ingen automat.
    order({ id: "a9", businessDate: "2026-11-06", titleId: "t-a", machineId: null }),
  ];
}

describe("shareCostFallsBack", () => {
  it("från 1 nov. 2026 med inköpspris men utan pris mot kund", () => {
    expect(shareCostFallsBack(cp("t", 1_000, null), "2026-11-01")).toBe(true);
    expect(shareCostFallsBack({ unitCostOre: 1_000 }, "2026-12-24")).toBe(true);
    expect(shareCostFallsBack(cp("t", 1_000, null), "2026-10-31")).toBe(false);
    expect(shareCostFallsBack(cp("t", 1_000, 1_200), "2026-11-01")).toBe(false);
    expect(shareCostFallsBack(cp("t", 1_000, 0), "2026-11-01")).toBe(false);
    expect(shareCostFallsBack(null, "2026-11-01")).toBe(false);
  });
});

describe("shareCostFallbacks", () => {
  it("titlar sålda i butik med vinstdelning från 1 nov. utan pris mot kund", () => {
    const out = shareCostFallbacks(
      sources([cp("t-a", 1_000, null), cp("t-b", 1_000, 1_500), cp("t-c", 1_000, null)]),
      { start: "2026-10-01", end: "2026-11-30" },
    );
    expect(out).toEqual([
      {
        titleId: "t-a",
        orders: 2,
        storeIds: ["s-1"],
        orderIds: ["a1", "a2"],
        dates: ["2026-11-02", "2026-11-05"],
      },
    ]);
  });

  it("perioden avgör vilket pris som gällde: pris mot kund från en senare period", () => {
    const out = shareCostFallbacks(
      sources([cp("t-a", 1_000, null), cp("t-a", 1_000, 1_400, "2026-11-04"), cp("t-b", 1, 2)]),
      NOV,
    );
    expect(out.map((t) => [t.titleId, t.orderIds])).toEqual([["t-a", ["a1"]]]);
  });

  it("utan inköpspris och med pris mot kund 0 kr: ingen varning", () => {
    expect(shareCostFallbacks(sources([cp("t-a", 1_000, 0)]), NOV)).toEqual([]);
  });

  it("begränsas till valda butiker och till perioden", () => {
    const prices = [cp("t-a", 1_000, null), cp("t-b", 1_000, null)];
    expect(shareCostFallbacks(sources(prices), NOV, ["s-2"])).toEqual([]);
    expect(
      shareCostFallbacks(sources(prices), NOV, new Set(["s-1"])).map((t) => t.titleId),
    ).toEqual(["t-a", "t-b"]);
    expect(shareCostFallbacks(sources(prices), { start: "2026-10-01", end: "2026-10-31" })).toEqual(
      [],
    );
  });

  it("ändrar inte uträkningen: andelen räknas fortfarande på vårt pris", () => {
    const s = sources([cp("t-a", 1_000, null), cp("t-b", 1_000, null)]);
    const ledger = buildLedger({ ...s, period: NOV });
    const split = ledger.profitSplits.find((x) => x.storeId === "s-1")!;
    expect(split.result.purchasesOre).toBe(split.ourPurchasesOre);
    expect(shareCostFallbacks(s, NOV).reduce((n, t) => n + t.orders, 0)).toBe(3);
  });
});
