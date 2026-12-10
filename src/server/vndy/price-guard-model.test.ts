import { describe, expect, it } from "vitest";

import {
  ackMatches,
  priceFlags,
  priceGuardKey,
  priceGuardLink,
  priceGuardTitle,
  priceGuardDetail,
  PRICE_GUARD_RULE,
  type GuardLane,
  type PriceAck,
} from "./price-guard-model";

const lane = (over: Partial<GuardLane> = {}): GuardLane => ({
  slotNo: 51,
  productId: "prod_box",
  titleId: "t_box",
  priceOre: 2900,
  hidden: false,
  ...over,
});

const cost = new Map([["t_box", 60000]]);
const none = new Map<string, readonly number[]>();
const noAcks = new Map<number, PriceAck>();

describe("prisvakten", () => {
  it("en låda för 799 kr i ett fack för 29 kr: under inköpspris, kritiskt", () => {
    const [f] = priceFlags([lane()], cost, none, noAcks);
    expect(f).toMatchObject({
      slotNo: 51,
      rule: "under_inkop",
      severity: "critical",
      unitCostOre: 60000,
      priceOre: 2900,
    });
  });

  it("strax under inköpspriset är en varning", () => {
    const [f] = priceFlags([lane({ priceOre: 59900 })], cost, none, noAcks);
    expect(f?.severity).toBe("warning");
  });

  it("samma pris som inköpspriset larmar inte (öre mot öre)", () => {
    expect(
      priceFlags([lane({ priceOre: 2999 })], new Map([["t_box", 2999]]), none, noAcks),
    ).toEqual([]);
    expect(
      priceFlags([lane({ priceOre: 2998 })], new Map([["t_box", 2999]]), none, noAcks),
    ).toHaveLength(1);
  });

  it("långt under det vanliga priset i de andra automaterna", () => {
    const others = new Map([["t_box", [79900, 79900, 69900]]]);
    const [f] = priceFlags([lane({ priceOre: 39900 })], new Map(), others, noAcks);
    expect(f).toMatchObject({ rule: "langt_under", severity: "warning", refPriceOre: 79900 });
    // Över halva priset: inget larm.
    expect(priceFlags([lane({ priceOre: 40000 })], new Map(), others, noAcks)).toEqual([]);
  });

  it("automatens andra fack med samma titel räknas som vanligt pris", () => {
    const lanes = [lane({ slotNo: 1, priceOre: 79900 }), lane({ slotNo: 2, priceOre: 2900 })];
    const flags = priceFlags(lanes, new Map(), none, noAcks);
    expect(flags.map((f) => f.slotNo)).toEqual([2]);
  });

  it("utan inköpspris och utan vanligt pris larmar vakten inte", () => {
    expect(priceFlags([lane()], new Map(), none, noAcks)).toEqual([]);
  });

  it("dolda fack, fack utan pris, vara eller titel hoppas över", () => {
    expect(
      priceFlags(
        [
          lane({ slotNo: 1, hidden: true }),
          lane({ slotNo: 2, priceOre: null }),
          lane({ slotNo: 3, productId: null }),
          lane({ slotNo: 4, titleId: null }),
        ],
        cost,
        none,
        noAcks,
      ),
    ).toEqual([]);
  });

  it("antalet spelar ingen roll: ett nollat fack ändrar inte vakten", () => {
    // GuardLane har inget antal: ett nollat eller påfyllt fack ger samma svar.
    expect(priceFlags([lane()], cost, none, noAcks)).toHaveLength(1);
  });

  it("OK, avsiktligt med samma vara och pris: inget larm; nytt pris eller ny vara larmar igen", () => {
    const acks = new Map([[51, { slotNo: 51, productId: "prod_box", priceOre: 2900 }]]);
    expect(priceFlags([lane()], cost, none, acks)).toEqual([]);
    expect(priceFlags([lane({ priceOre: 2500 })], cost, none, acks)).toHaveLength(1);
    expect(priceFlags([lane({ productId: "prod_annan" })], cost, none, acks)).toHaveLength(1);
    expect(ackMatches(lane(), acks.get(51))).toBe(true);
    expect(ackMatches(lane(), undefined)).toBe(false);
  });

  it("nyckel, länk och rubrik utan belopp", () => {
    expect(priceGuardKey("m1", 51)).toBe("price_guard:m1:51");
    expect(priceGuardLink("m1", 51)).toBe("/automater/m1?vy=lager#fack-51");
    const title = priceGuardTitle("BL-007", 51);
    expect(title).toBe("Fack 51 i BL-007: priset i Vndy avviker – kontrollera");
    // Läsaren ser larmet: inga belopp och inget om inköpspriset.
    for (const text of [title, priceGuardDetail(), PRICE_GUARD_RULE]) {
      expect(text).not.toMatch(/\bkr\b|öre|inköp|kostar/i);
    }
  });
});
