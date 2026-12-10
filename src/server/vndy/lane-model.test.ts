import { describe, expect, it } from "vitest";

import {
  diffLanes,
  soldAndUncertain,
  soldBySlot,
  VNDY_JUMP_MIN,
  vndyTitleCapacity,
  worstCountStatus,
  type LaneAfter,
  type LaneBefore,
} from "./lane-model";

const lane = (slotNo: number, over: Partial<LaneAfter> = {}): LaneAfter => ({
  slotNo,
  productId: "p_a",
  name: "Vara A",
  quantity: 10,
  priceOre: 7900,
  hidden: false,
  available: true,
  quantityKnown: true,
  ...over,
});
const before = (slotNo: number, over: Partial<LaneBefore> = {}): LaneBefore => {
  const { quantityKnown: _q, ...rest } = lane(slotNo, over);
  void _q;
  return rest;
};

describe("vndyTitleCapacity", () => {
  it("summerar facken när alla har kapacitet", () => {
    expect(
      vndyTitleCapacity(
        [1, 2],
        new Map([
          [1, 8],
          [2, 6],
        ]),
      ),
    ).toBe(14);
  });
  it("0 (okänd) när något fack saknar kapacitet", () => {
    expect(vndyTitleCapacity([1, 2], new Map([[1, 8]]))).toBe(0);
    expect(
      vndyTitleCapacity(
        [1, 2],
        new Map([
          [1, 8],
          [2, null],
        ]),
      ),
    ).toBe(0);
    expect(vndyTitleCapacity([], new Map())).toBe(0);
  });
});

describe("worstCountStatus", () => {
  it("behöver räknas före uppskattat före räknat", () => {
    expect(worstCountStatus(["raknat", "uppskattat"])).toBe("uppskattat");
    expect(worstCountStatus(["raknat", null, "behover_raknas", "uppskattat"])).toBe(
      "behover_raknas",
    );
    expect(worstCountStatus([undefined, null])).toBeNull();
  });
});

describe("diffLanes", () => {
  it("första läsningen ger inga rader", () => {
    expect(diffLanes([], [lane(1)])).toEqual([]);
  });

  it("ny vara och nytt pris: utanför Binderlab", () => {
    const rows = diffLanes(
      [before(51, { productId: "p_box", name: "Box", priceOre: 79900 }), before(52)],
      [
        lane(51, { productId: "p_top", name: "Toploader", priceOre: 2900 }),
        lane(52, { priceOre: 8900 }),
      ],
    );
    expect(rows.map((r) => [r.slotNo, r.kind, r.source])).toEqual([
      [51, "vara", "utanfor"],
      [52, "pris", "utanfor"],
    ]);
    expect(rows[0]).toMatchObject({ oldPriceOre: 79900, newPriceOre: 2900, newName: "Toploader" });
    expect(rows[1]).toMatchObject({ oldPriceOre: 7900, newPriceOre: 8900 });
  });

  it("dold och tillgänglig", () => {
    const rows = diffLanes([before(3)], [lane(3, { hidden: true, available: false })]);
    expect(rows.map((r) => [r.kind, r.oldFlag, r.newFlag])).toEqual([
      ["dold", false, true],
      ["tillganglig", true, false],
    ]);
  });

  it("vanliga köp ger ingen rad", () => {
    expect(diffLanes([before(1)], [lane(1, { quantity: 7 })], { sold: new Map([[1, 3]]) })).toEqual(
      [],
    );
  });

  it("en liten skillnad (köp på gränsen) ger ingen rad", () => {
    expect(diffLanes([before(1)], [lane(1, { quantity: 9 })])).toEqual([]);
    expect(diffLanes([before(1)], [lane(1, { quantity: 8 })])).toEqual([]);
  });

  it("vår sändning ger en rad från Binderlab med sändningens id", () => {
    const rows = diffLanes([before(1)], [lane(1, { quantity: 15 })], {
      pushes: [{ pushId: "push-1", slotNo: 1, delta: 5 }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "antal",
      source: "binderlab",
      pushId: "push-1",
      oldQuantity: 10,
      newQuantity: 15,
    });
  });

  it("sändning och köp samtidigt: bara Binderlabs rad", () => {
    const rows = diffLanes([before(1)], [lane(1, { quantity: 13 })], {
      sold: new Map([[1, 2]]),
      pushes: [{ pushId: "push-1", slotNo: 1, delta: 5 }],
    });
    expect(rows.map((r) => r.source)).toEqual(["binderlab"]);
  });

  it("nollat i Vndy (nödstopp): en rad utanför Binderlab, och påfyllt igen en rad till", () => {
    const zeroed = diffLanes([before(1, { quantity: 12 })], [lane(1, { quantity: 0 })]);
    expect(zeroed).toHaveLength(1);
    expect(zeroed[0]).toMatchObject({ kind: "antal", source: "utanfor", newQuantity: 0 });
    const restored = diffLanes([before(1, { quantity: 0 })], [lane(1, { quantity: 12 })]);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ source: "utanfor", oldQuantity: 0, newQuantity: 12 });
  });

  it(`ett hopp på ${VNDY_JUMP_MIN} pack sparas`, () => {
    expect(diffLanes([before(1)], [lane(1, { quantity: 10 + VNDY_JUMP_MIN })])).toHaveLength(1);
  });

  it("fack utan antal jämförs inte; borttaget och nytt fack sparas", () => {
    const rows = diffLanes(
      [before(1), before(2)],
      [lane(1, { quantityKnown: false, quantity: 0, productId: "annan" }), lane(3)],
    );
    expect(rows.map((r) => [r.slotNo, r.kind])).toEqual([
      [3, "nytt"],
      [2, "borttaget"],
    ]);
  });

  it("otillgängligt när facket säljs slut (och tillgängligt vid påfyllning) ger ingen rad", () => {
    const soldOut = diffLanes(
      [before(1, { quantity: 3 })],
      [lane(1, { quantity: 0, available: false })],
      {
        sold: new Map([[1, 3]]),
      },
    );
    expect(soldOut).toEqual([]);
    const refilled = diffLanes(
      [before(1, { quantity: 0, available: false })],
      [lane(1, { quantity: 8, available: true })],
      { pushes: [{ pushId: "push-1", slotNo: 1, delta: 8 }] },
    );
    expect(refilled.map((r) => r.kind)).toEqual(["antal"]);
  });

  it("NEEDS_REFUND med okänd utlämnad del: inget hopp 'utanfor' i facket", () => {
    const { sold, uncertain } = soldAndUncertain([
      { cls: "needs_refund", items: [{ slotNo: 1, quantity: 4 }] },
    ]);
    expect([...sold]).toEqual([]);
    expect([...uncertain]).toEqual([1]);
    // Packen kom inte ut: antalet står still.
    expect(diffLanes([before(1)], [lane(1)], { sold, uncertain })).toEqual([]);
    // Eller så kom de ut: inte heller en rad.
    expect(diffLanes([before(1)], [lane(1, { quantity: 6 })], { sold, uncertain })).toEqual([]);
  });

  it("NEEDS_REFUND med känd utlämnad del räknar bara de utlämnade packen", () => {
    const { sold, uncertain } = soldAndUncertain([
      {
        cls: "needs_refund",
        items: [
          { slotNo: 1, quantity: 2 },
          { slotNo: 2, quantity: 3 },
        ],
        deliveredUnits: 3,
      },
    ]);
    expect([...sold]).toEqual([
      [1, 2],
      [2, 1],
    ]);
    expect(uncertain.size).toBe(0);
    // Fack 2 sjönk inte (två pack kom inte ut): ingen rad.
    expect(diffLanes([before(2)], [lane(2, { quantity: 9 })], { sold, uncertain })).toEqual([]);
  });

  it("köpen ofullständiga: inga rader för antal, men vara och pris sparas", () => {
    const rows = diffLanes([before(1)], [lane(1, { quantity: 2, priceOre: 9900 })], {
      salesComplete: false,
    });
    expect(rows.map((r) => r.kind)).toEqual(["pris"]);
  });

  it("resten av en sändning (efter 409) läggs till på samma sändnings rad", () => {
    const rows = diffLanes([before(1)], [lane(1, { quantity: 13 })], {
      pushes: [{ pushId: "push-1", slotNo: 1, delta: 3 }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "binderlab", pushId: "push-1", explainedUnits: 3 });
  });
});

describe("soldBySlot", () => {
  it("räknar pack i levererade köp per fack", () => {
    const sold = soldBySlot([
      { cls: "sale", items: [{ slotNo: 1, quantity: 2 }, { slotNo: 2 }] },
      { cls: "free", items: [{ slotNo: 1, quantity: 1 }] },
      { cls: "none", items: [{ slotNo: 1, quantity: 5 }] },
      { cls: "needs_refund", items: [{ slotNo: 3, quantity: 0 }] },
      { cls: "sale", items: "trasigt" },
    ]);
    expect([...sold]).toEqual([
      [1, 3],
      [2, 1],
    ]);
  });
});
