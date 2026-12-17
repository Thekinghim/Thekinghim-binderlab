import { describe, expect, it } from "vitest";

import {
  ORDER_RESULTS,
  deliveredText,
  isFinal,
  isTestEntry,
  orderEntrySchema,
  referenceOf,
  suggestedRefundOre,
  unitExternalId,
  unitsToOrder,
  type OrderEntry,
} from "./orders-model";

const base = (over: Partial<OrderEntry> = {}): OrderEntry =>
  orderEntrySchema.parse({
    id: "3f9a2c1e-0000-4000-8000-000000000001",
    startedMs: 1_765_000_000_000,
    timestampMs: 1_765_000_030_000,
    slotCode: "A1",
    name: "Testpack",
    priceOre: 6900,
    result: "OK",
    fault: null,
    mode: "REAL",
    ...over,
  });

const cart = (results: string[], over: Partial<OrderEntry> = {}) =>
  base({
    items: results.map((result, i) => ({
      code: `A${i + 1}`,
      name: `Pack ${i + 1}`,
      priceOre: 5000 + i * 1000,
      result,
    })),
    ...over,
  });

describe("unitsToOrder: varje utfall och läge", () => {
  const sold = new Set(["OK", "NEEDS_REVIEW", "REFUND_APPROVED", "NO_REFUND"]);
  for (const result of ORDER_RESULTS) {
    for (const mode of ["REAL", "SIMULATOR"] as const) {
      it(`${result} i ${mode}`, () => {
        const units = unitsToOrder(base({ result, mode }));
        const expected = mode === "REAL" && sold.has(result) ? 1 : 0;
        expect(units).toHaveLength(expected);
      });
    }
  }

  it("testköp blir aldrig order, inte ens i REAL-läge", () => {
    expect(unitsToOrder(base({ result: "TEST_OK" }))).toEqual([]);
    expect(isTestEntry({ mode: "REAL", result: "TEST_FAILED" })).toBe(true);
    expect(isTestEntry({ mode: "SIMULATOR", result: "OK" })).toBe(true);
    expect(isTestEntry({ mode: "REAL", result: "OK" })).toBe(false);
  });

  it("ett pack: fack, namn och pris från köpet", () => {
    expect(unitsToOrder(base())).toEqual([
      {
        index: 0,
        externalId: "3f9a2c1e-0000-4000-8000-000000000001:0",
        slotCode: "A1",
        name: "Testpack",
        priceOre: 6900,
        amountOre: 6900,
        uncertain: false,
      },
    ]);
  });

  it("kundvagn: levererade och osäkra pack blir order, ej levererade inte", () => {
    const units = unitsToOrder(
      cart(["DELIVERED", "UNCERTAIN", "NOT_DELIVERED", "NOT_ATTEMPTED"], {
        result: "NEEDS_REVIEW",
      }),
    );
    expect(units.map((u) => [u.index, u.slotCode, u.uncertain])).toEqual([
      [0, "A1", false],
      [1, "A2", true],
    ]);
  });

  it("FAILED, CANCELLED och VOIDED ger inga order även med levererade varor", () => {
    for (const result of ["FAILED", "CANCELLED", "VOIDED"] as const) {
      expect(unitsToOrder(cart(["DELIVERED"], { result }))).toEqual([]);
    }
  });

  it("paidOre fördelas med splitOre över alla betalda pack (summan stämmer)", () => {
    const e = cart(["DELIVERED", "DELIVERED", "DELIVERED"], { paidOre: 16_000 });
    // Priser 5000, 6000, 7000 = 18 000; betalt 16 000.
    const units = unitsToOrder(e);
    expect(units.reduce((s, u) => s + u.amountOre, 0)).toBe(16_000);
    expect(units.map((u) => u.amountOre)).toEqual([4445, 5333, 6222]);
  });

  it("utan paidOre: packets pris", () => {
    const units = unitsToOrder(cart(["DELIVERED", "UNCERTAIN"]));
    expect(units.map((u) => u.amountOre)).toEqual([5000, 6000]);
  });

  it("ordernumret är stabilt: samma köp ger samma nummer", () => {
    const a = unitsToOrder(cart(["DELIVERED", "UNCERTAIN"]));
    const b = unitsToOrder(cart(["DELIVERED", "UNCERTAIN"]));
    expect(a.map((u) => u.externalId)).toEqual(b.map((u) => u.externalId));
    expect(unitExternalId("abc", 2)).toBe("abc:2");
  });
});

describe("hjälpare", () => {
  it("referensen som appen visar", () => {
    expect(referenceOf("3f9a-2c1e-xx")).toBe("3F9A2C");
    expect(referenceOf("--")).toBe("?");
  });

  it("slutliga utfall", () => {
    expect(isFinal("PENDING")).toBe(false);
    expect(isFinal("APPROVED")).toBe(false);
    expect(isFinal("NEEDS_REVIEW")).toBe(true);
  });

  it("2 av 3 levererade", () => {
    expect(
      deliveredText([{ result: "DELIVERED" }, { result: "DELIVERED" }, { result: "UNCERTAIN" }]),
    ).toBe("2 av 3 levererade");
  });

  it("förslaget att återbetala", () => {
    const items = [
      { priceOre: 5000, result: "DELIVERED" },
      { priceOre: 6000, result: "UNCERTAIN" },
    ];
    expect(suggestedRefundOre({ refundOre: 4000, paidOre: 11000, deliveredOre: 5000, items })).toBe(
      4000,
    );
    expect(suggestedRefundOre({ refundOre: null, paidOre: 11000, deliveredOre: 5000, items })).toBe(
      6000,
    );
    expect(suggestedRefundOre({ refundOre: null, paidOre: null, deliveredOre: null, items })).toBe(
      6000,
    );
  });

  it("schemat avvisar okänt utfall och fel fack", () => {
    expect(orderEntrySchema.safeParse({ ...base(), result: "PARTIAL" }).success).toBe(false);
    expect(orderEntrySchema.safeParse({ ...base(), slotCode: "a1" }).success).toBe(false);
  });
});
