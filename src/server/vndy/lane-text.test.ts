import { describe, expect, it } from "vitest";

import { NBSP } from "@/lib/format";

import { countTodoTitle, laneEventText, priceFlagText, type LaneEventTextInput } from "./lane-text";

const e = (over: Partial<LaneEventTextInput>): LaneEventTextInput => ({
  kind: "pris",
  oldName: null,
  newName: null,
  oldPriceOre: null,
  newPriceOre: null,
  oldFlag: null,
  newFlag: null,
  oldQuantity: null,
  newQuantity: null,
  tradeNo: null,
  ...over,
});

describe("laneEventText", () => {
  it("priset bara för ägare och admin", () => {
    const row = e({ kind: "pris", oldPriceOre: 79900, newPriceOre: 2900 });
    expect(laneEventText(row, true)).toBe(`Pris 799${NBSP}kr → 29${NBSP}kr`);
    expect(laneEventText(row, false)).toBe("Priset ändrades");
    expect(laneEventText(row, false)).not.toMatch(/kr/);
  });
  it("ny vara med priset för ägaren", () => {
    const row = e({
      kind: "vara",
      oldName: "Box",
      newName: "Toploader",
      oldPriceOre: 79900,
      newPriceOre: 2900,
    });
    expect(laneEventText(row, true)).toBe(`Vara Box → Toploader (pris 799${NBSP}kr → 29${NBSP}kr)`);
    expect(laneEventText(row, false)).toBe("Vara Box → Toploader");
  });
  it("antal, dold och avbrutet köp", () => {
    expect(laneEventText(e({ kind: "antal", oldQuantity: 12, newQuantity: 0 }), true)).toBe(
      `Antal 12${NBSP}st → 0${NBSP}st`,
    );
    expect(laneEventText(e({ kind: "dold", newFlag: true }), true)).toBe("Dolt i Vndy");
    expect(laneEventText(e({ kind: "kop_avbrutet", tradeNo: "q1" }), true)).toBe(
      "Köpet q1 blev inte helt utlämnat – räkna facket",
    );
  });
});

describe("countTodoTitle", () => {
  it("ett eller flera fack", () => {
    expect(countTodoTitle("BL-007", [51])).toBe("Räkna fack 51 i BL-007");
    expect(countTodoTitle("BL-007", [53, 51, 52])).toBe("Räkna fack 51, 52 och 53 i BL-007");
  });
});

describe("prisvaktens märke", () => {
  it("visar inköpspriset eller det vanliga priset", () => {
    expect(priceFlagText({ rule: "under_inkop", unitCostOre: 60000, refPriceOre: null })).toBe(
      "Under inköpspris (kostar 600 kr)",
    );
    expect(priceFlagText({ rule: "langt_under", unitCostOre: null, refPriceOre: 79900 })).toBe(
      "Långt under vanligt pris (brukar vara 799 kr)",
    );
    expect(priceFlagText({ rule: "under_inkop", unitCostOre: null, refPriceOre: null })).toBe(
      "Under inköpspris",
    );
  });
});
