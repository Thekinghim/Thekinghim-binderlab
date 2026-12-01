import { describe, expect, it } from "vitest";

import {
  commonSalePrice,
  parseTargetInput,
  realShareBp,
  targetCustomerPrice,
  targetFraction,
  targetText,
} from "./customer-price-target";

const third = { cardFeeBp: 400, commissionBp: 5000, targetBp: 3333 };

describe("targetCustomerPrice: ägarens siffror (4 % kortavgift, 50 % avtal, en tredjedel)", () => {
  it("179 kr, inköp 90 kr → 117 kr", () => {
    expect(targetCustomerPrice({ ...third, salePriceOre: 17_900, unitCostOre: 9_000 })).toEqual({
      kind: "ok",
      customerPriceOre: 11_700,
    });
  });
  it("299 kr, inköp 145,36 kr → 193 kr", () => {
    expect(targetCustomerPrice({ ...third, salePriceOre: 29_900, unitCostOre: 14_536 })).toEqual({
      kind: "ok",
      customerPriceOre: 19_300,
    });
  });
  it("59 kr, inköp 25 kr → 36 kr", () => {
    expect(targetCustomerPrice({ ...third, salePriceOre: 5_900, unitCostOre: 2_500 })).toEqual({
      kind: "ok",
      customerPriceOre: 3_600,
    });
  });
  it("butiken får då ungefär en tredjedel av den verkliga vinsten", () => {
    const share = realShareBp({
      salePriceOre: 17_900,
      unitCostOre: 9_000,
      customerPriceOre: 11_700,
      cardFeeBp: 400,
      commissionBp: 5000,
    })!;
    expect(Math.abs(share - 3333)).toBeLessThan(100);
  });
  it("målandel = avtalets andel / 2 ger exakt hälften av vägen mellan nettopris och inköp", () => {
    // s/c = 1/2: kundpris = (Pn + u) / 2 = (100 + 50) / 2 = 75 kr.
    expect(
      targetCustomerPrice({
        salePriceOre: 10_000,
        unitCostOre: 5_000,
        cardFeeBp: 0,
        commissionBp: 5000,
        targetBp: 2500,
      }),
    ).toEqual({ kind: "ok", customerPriceOre: 7_500 });
  });
  it("halva kronor avrundas uppåt", () => {
    // Pn 101 kr, u 50 kr, s/c 1/2: (101 + 50) / 2 = 75,50 → 76 kr.
    expect(
      targetCustomerPrice({
        salePriceOre: 10_100,
        unitCostOre: 5_000,
        cardFeeBp: 0,
        commissionBp: 5000,
        targetBp: 2500,
      }),
    ).toEqual({ kind: "ok", customerPriceOre: 7_600 });
  });
});

describe("targetCustomerPrice: kantfall", () => {
  it("förlust: nettopriset uppåt till hela kronor (butikens del 0 kr, inköpet syns inte)", () => {
    // 59 kr × 0,96 = 56,64 kr < inköp 60 kr → 57 kr.
    expect(targetCustomerPrice({ ...third, salePriceOre: 5_900, unitCostOre: 6_000 })).toEqual({
      kind: "loss",
      customerPriceOre: 5_700,
    });
  });
  it("avtal utan andel hoppas över", () => {
    expect(
      targetCustomerPrice({ ...third, commissionBp: 0, salePriceOre: 5_900, unitCostOre: 2_500 }),
    ).toEqual({ kind: "skip", reason: "no_commission" });
  });
  it("målandel lika med eller över avtalets andel hoppas över (kundpriset vore vårt inköp)", () => {
    for (const targetBp of [5000, 6000]) {
      expect(
        targetCustomerPrice({ ...third, targetBp, salePriceOre: 5_900, unitCostOre: 2_500 }),
      ).toEqual({ kind: "skip", reason: "target_too_high" });
    }
  });
  it("ogiltiga tal hoppas över", () => {
    expect(targetCustomerPrice({ ...third, salePriceOre: 0, unitCostOre: 2_500 }).kind).toBe(
      "skip",
    );
    expect(targetCustomerPrice({ ...third, salePriceOre: 5_900, unitCostOre: -1 }).kind).toBe(
      "skip",
    );
    expect(targetCustomerPrice({ ...third, salePriceOre: 5_900.5, unitCostOre: 1 }).kind).toBe(
      "skip",
    );
  });
});

describe("commonSalePrice", () => {
  it("det pris flest automater har", () => {
    expect(commonSalePrice([17_900, 17_900, 19_900])).toEqual({ priceOre: 17_900, mixed: true });
  });
  it("vid lika många det högsta", () => {
    expect(commonSalePrice([17_900, 19_900])).toEqual({ priceOre: 19_900, mixed: true });
  });
  it("ett pris", () => {
    expect(commonSalePrice([5_900, 5_900])).toEqual({ priceOre: 5_900, mixed: false });
  });
  it("inga priser", () => {
    expect(commonSalePrice([])).toBeNull();
    expect(commonSalePrice([0])).toBeNull();
  });
});

describe("målandelen som text och inmatning", () => {
  it("3333 är exakt en tredjedel", () => {
    expect(targetFraction(3333)).toEqual({ num: 1, den: 3 });
    expect(targetFraction(2500)).toEqual({ num: 2500, den: 10_000 });
    expect(targetText(3333)).toBe("33 %");
    expect(targetText(2500)).toBe("25 %");
    expect(targetText(1250)).toBe("12,5 %");
  });
  it("tolkar det ägaren skriver", () => {
    expect(parseTargetInput("33")).toBe(3333);
    expect(parseTargetInput("33 %")).toBe(3333);
    expect(parseTargetInput("33,33")).toBe(3333);
    expect(parseTargetInput("1/3")).toBe(3333);
    expect(parseTargetInput("25")).toBe(2500);
    expect(parseTargetInput("12,5")).toBe(1250);
    expect(parseTargetInput("0")).toBeNull();
    expect(parseTargetInput("100")).toBeNull();
    expect(parseTargetInput("abc")).toBeNull();
  });
});
