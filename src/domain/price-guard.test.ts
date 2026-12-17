import { describe, expect, it } from "vitest";

import { guardAckMatches, guardFlags, type GuardAck, type GuardSlot } from "./price-guard";

const slot = (slotKey: string, over: Partial<GuardSlot> = {}): GuardSlot => ({
  slotKey,
  productKey: `p-${slotKey}`,
  titleId: "t1",
  priceOre: 6900,
  hidden: false,
  ...over,
});

const none = new Map<string, GuardAck>();

describe("guardFlags med strängnycklar", () => {
  it("under inköpspriset: kritiskt under halva", () => {
    const flags = guardFlags(
      [slot("A1", { priceOre: 2000 }), slot("A2", { priceOre: 4500, titleId: "t2" })],
      new Map([
        ["t1", 5000],
        ["t2", 5000],
      ]),
      new Map(),
      none,
    );
    expect(flags.map((f) => [f.slotKey, f.rule, f.severity])).toEqual([
      ["A1", "under_inkop", "critical"],
      ["A2", "under_inkop", "warning"],
    ]);
  });

  it("långt under det vanliga priset", () => {
    const flags = guardFlags(
      [slot("A1", { priceOre: 3000 })],
      new Map(),
      new Map([["t1", [6900, 6900, 7900]]]),
      none,
    );
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ rule: "langt_under", refPriceOre: 6900 });
  });

  it("dolda fack, fack utan titel och godkända priser hoppas över", () => {
    const cost = new Map([["t1", 5000]]);
    expect(
      guardFlags([slot("A1", { priceOre: 100, hidden: true })], cost, new Map(), none),
    ).toEqual([]);
    expect(
      guardFlags([slot("A1", { priceOre: 100, titleId: null })], cost, new Map(), none),
    ).toEqual([]);
    const acks = new Map([["A1", { slotKey: "A1", productKey: "p-A1", priceOre: 100 }]]);
    expect(guardFlags([slot("A1", { priceOre: 100 })], cost, new Map(), acks)).toEqual([]);
    // Nytt pris efter godkännandet granskas igen.
    expect(guardFlags([slot("A1", { priceOre: 200 })], cost, new Map(), acks)).toHaveLength(1);
  });

  it("utan inköpspris och vanligt pris larmar inget", () => {
    expect(guardFlags([slot("A1", { priceOre: 1 })], new Map(), new Map(), none)).toEqual([]);
  });

  it("guardAckMatches kräver samma vara och pris", () => {
    const s = slot("A1");
    expect(guardAckMatches(s, { slotKey: "A1", productKey: "p-A1", priceOre: 6900 })).toBe(true);
    expect(guardAckMatches(s, { slotKey: "A1", productKey: "p-X", priceOre: 6900 })).toBe(false);
    expect(guardAckMatches(s, undefined)).toBe(false);
  });
});
