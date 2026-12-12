/**
 * Priset för en vara i en Vndy-automat: rena regler (./price-set-model.ts).
 */

import { describe, expect, it } from "vitest";

import { VNDY_IDEMPOTENCY_KEY } from "./client";
import {
  parsePriceKr,
  planVndyPrice,
  priceKrText,
  pricePlanFingerprint,
  priceRoute,
  vndyDraftKey,
  vndyPriceKey,
  type PriceLane,
} from "./price-set-model";

const LANES: PriceLane[] = [
  { slotNo: 12, productId: "p_etb", name: "Elite Trainer Box", priceOre: 79900, hidden: false },
  {
    slotNo: 13,
    productId: "p_30",
    name: "30th Celebration Booster",
    priceOre: 7900,
    hidden: false,
  },
  {
    slotNo: 14,
    productId: "p_30",
    name: "30th Celebration Booster",
    priceOre: 8900,
    hidden: false,
  },
  { slotNo: 15, productId: "p_30", name: "30th Celebration Booster", priceOre: 7900, hidden: true },
  { slotNo: 16, productId: "p_box", name: "Booster Box", priceOre: 149900, hidden: false },
];

const plan = (over: Partial<Parameters<typeof planVndyPrice>[0]> = {}) =>
  planVndyPrice({
    lanes: LANES,
    productId: "p_30",
    priceOre: 9900,
    titleId: "t_30",
    unitCostOre: 6000,
    otherPrices: [9900, 9900],
    ...over,
  });

describe("priset i kronor", () => {
  it("tolkar heltal, decimaler, mellanslag och kr", () => {
    expect(parsePriceKr("149")).toBe(14900);
    expect(parsePriceKr("149,50")).toBe(14950);
    expect(parsePriceKr("149.5")).toBe(14950);
    expect(parsePriceKr("1 299 kr")).toBe(129900);
    expect(parsePriceKr("2 200")).toBe(220000);
  });

  it("nekar tomt, noll, negativt, tre decimaler och text", () => {
    for (const bad of ["", "0", "-5", "1,999", "abc", "12,3,4"])
      expect(parsePriceKr(bad)).toBeNull();
    expect(parsePriceKr(149)).toBeNull();
  });

  it("texten visar öre bara när de finns", () => {
    expect(priceKrText(14900)).toBe("149 kr");
    expect(priceKrText(14950)).toBe("149,50 kr");
    expect(priceKrText(129900)).toBe("1 299 kr");
  });
});

describe("planen", () => {
  it("alla synliga fack med varan, gammalt → nytt pris; dolda fack ändras inte", () => {
    const p = plan();
    expect(p.lanes).toEqual([
      { slotNo: 13, fromOre: 7900, toOre: 9900 },
      { slotNo: 14, fromOre: 8900, toOre: 9900 },
    ]);
    expect(p.changes).toHaveLength(2);
    expect(p.hiddenSlots).toEqual([15]);
    expect(p.route).toBe("slot");
    expect(p.productName).toBe("30th Celebration Booster");
  });

  it("marginalen mot inköpspriset", () => {
    const p = plan();
    expect(p.unitCostOre).toBe(6000);
    expect(p.marginOre).toBe(3900);
    expect(p.marginPct).toBe(39.4);
    expect(plan({ unitCostOre: null }).marginOre).toBeNull();
  });

  it("fack som redan har priset ändras inte", () => {
    const p = plan({ priceOre: 8900 });
    expect(p.changes).toEqual([{ slotNo: 13, fromOre: 7900, toOre: 8900 }]);
  });

  it("upp till 1000 kr i facket, över det via planogrammet", () => {
    expect(priceRoute(100_000)).toBe("slot");
    expect(priceRoute(100_001)).toBe("planogram");
    expect(plan({ productId: "p_box", priceOre: 219900 }).route).toBe("planogram");
  });

  it("varnar (stoppar inte) under inköpspriset, kritiskt under hälften", () => {
    expect(plan({ priceOre: 5000 }).warnings).toMatchObject([
      { rule: "under_inkop", severity: "warning" },
    ]);
    expect(plan({ priceOre: 2900 }).warnings).toMatchObject([
      { rule: "under_inkop", severity: "critical" },
    ]);
    expect(plan().warnings).toEqual([]);
  });

  it("varnar långt under vanligt pris utan inköpspris", () => {
    const p = plan({ unitCostOre: null, priceOre: 4900, otherPrices: [9900, 9900, 9900] });
    expect(p.warnings).toMatchObject([{ rule: "langt_under", severity: "warning" }]);
  });

  it("varan utan titel: inga varningar", () => {
    expect(plan({ titleId: null, priceOre: 100 }).warnings).toEqual([]);
  });

  it("nekar en vara som inte finns i ett synligt fack, och orimliga priser", () => {
    expect(() => plan({ productId: "p_saknas" })).toThrow(/synligt fack/);
    expect(() =>
      plan({ lanes: LANES.map((l) => (l.productId === "p_30" ? { ...l, hidden: true } : l)) }),
    ).toThrow(/synligt fack/);
    expect(() => plan({ priceOre: 0 })).toThrow();
    expect(() => plan({ priceOre: 1_000_001 })).toThrow(/högst/);
  });
});

describe("fingeravtryck och nycklar", () => {
  it("samma plan ger samma fingeravtryck; ett ändrat pris i Vndy ett annat", () => {
    const a = pricePlanFingerprint("m1", plan());
    expect(pricePlanFingerprint("m1", plan())).toBe(a);
    const changed = LANES.map((l) => (l.slotNo === 14 ? { ...l, priceOre: 9500 } : l));
    expect(pricePlanFingerprint("m1", plan({ lanes: changed }))).not.toBe(a);
    expect(pricePlanFingerprint("m1", plan({ priceOre: 9800 }))).not.toBe(a);
    expect(pricePlanFingerprint("m2", plan())).not.toBe(a);
  });

  it("nycklarna är giltiga Idempotency-Key och skiljer sig per fack och steg", () => {
    const id = "6f1c2a1e-6c43-4d0f-9a43-2d3b8e6c1f00";
    const k13 = vndyPriceKey(id, 13, 9900);
    expect(k13).toMatch(VNDY_IDEMPOTENCY_KEY);
    expect(vndyPriceKey(id, 14, 9900)).not.toBe(k13);
    expect(vndyDraftKey(id, "stage")).toMatch(VNDY_IDEMPOTENCY_KEY);
    expect(vndyDraftKey(id, "apply")).not.toBe(vndyDraftKey(id, "stage"));
  });
});
