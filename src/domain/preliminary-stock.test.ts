import { describe, expect, it } from "vitest";

import {
  preliminaryLevels,
  preliminaryQuantity,
  unregisteredByPair,
  withPreliminary,
} from "./preliminary-stock";

describe("preliminaryQuantity", () => {
  it("drar köpen från saldot", () => {
    expect(preliminaryQuantity(7, 2)).toBe(5);
  });

  it("aldrig under 0", () => {
    expect(preliminaryQuantity(1, 3)).toBe(0);
    expect(preliminaryQuantity(-2, 1)).toBe(0);
  });

  it("utan köp är saldot oförändrat (även negativt)", () => {
    expect(preliminaryQuantity(4, 0)).toBe(4);
    expect(preliminaryQuantity(-1, 0)).toBe(-1);
    expect(preliminaryQuantity(4, -3)).toBe(4);
  });
});

describe("unregisteredByPair", () => {
  it("summerar per plats och titel och hoppar över noll, negativa och ogiltiga", () => {
    const m = unregisteredByPair([
      { locationId: "L1", titleId: "T1", unregistered: 2 },
      { locationId: "L1", titleId: "T1", unregistered: 1 },
      { locationId: "L1", titleId: "T2", unregistered: 0 },
      { locationId: "L2", titleId: "T1", unregistered: -1 },
      { locationId: "L2", titleId: "T2", unregistered: Number.NaN },
    ]);
    expect([...m.entries()]).toEqual([["L1\u0000T1", 3]]);
  });
});

describe("preliminaryLevels", () => {
  it("ger saldot, det preliminära antalet och köpen per rad, i samma ordning", () => {
    const out = preliminaryLevels(
      [
        { locationId: "L1", titleId: "T1", quantity: 6 },
        { locationId: "L1", titleId: "T2", quantity: 3 },
        { locationId: "L2", titleId: "T1", quantity: 1 },
      ],
      [
        { locationId: "L1", titleId: "T1", unregistered: 2 },
        { locationId: "L2", titleId: "T1", unregistered: 4 },
        // Ingen saldorad: ingen rad.
        { locationId: "L3", titleId: "T9", unregistered: 1 },
      ],
    );
    expect(out).toEqual([
      { locationId: "L1", titleId: "T1", book: 6, preliminary: 4, unregistered: 2 },
      { locationId: "L1", titleId: "T2", book: 3, preliminary: 3, unregistered: 0 },
      { locationId: "L2", titleId: "T1", book: 1, preliminary: 0, unregistered: 4 },
    ]);
  });
});

describe("withPreliminary", () => {
  const rows = [
    { locationId: "L1", titleId: "T1", onHand: 5, extra: "a" },
    { locationId: "L1", titleId: "T2", onHand: 2, extra: "b" },
  ];

  it("sänker onHand och sparar saldot och köpen på raderna med köp", () => {
    const out = withPreliminary(rows, [{ locationId: "L1", titleId: "T1", unregistered: 3 }]);
    expect(out[0]).toEqual({
      locationId: "L1",
      titleId: "T1",
      onHand: 2,
      extra: "a",
      bookOnHand: 5,
      unregistered: 3,
    });
    // Övriga rader är samma objekt.
    expect(out[1]).toBe(rows[1]);
  });

  it("utan köp: samma rader", () => {
    const out = withPreliminary(rows, []);
    expect(out).toEqual(rows);
    expect(out[0]).toBe(rows[0]);
  });

  it("golvet 0", () => {
    const out = withPreliminary(rows, [{ locationId: "L1", titleId: "T2", unregistered: 9 }]);
    expect(out[1]).toMatchObject({ onHand: 0, bookOnHand: 2, unregistered: 9 });
  });
});
