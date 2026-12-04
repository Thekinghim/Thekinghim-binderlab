import { describe, expect, it } from "vitest";

import { STOCK_GAP_LABEL as ORDER_LABEL } from "../../app/(app)/order/_lib/test-purchase";

import {
  detectStockGaps,
  isNonSaleVend,
  lostChannelTitles,
  MAX_GAP_PER_READ,
  nonSaleVendSince,
  STOCK_GAP_EXTERNAL_PREFIX,
  STOCK_GAP_LABEL,
  stockGapExternalId,
  type DetectGapsInput,
} from "./stock-gap";

const base = (over: Partial<DetectGapsInput> = {}): DetectGapsInput => ({
  enabled: true,
  syncedBefore: true,
  titles: [{ titleId: "a", units: 3, capacity: 8, priceOre: 7_900 }],
  levels: new Map([["a", { quantity: 5, counted: true }]]),
  excluded: new Set(),
  ...over,
});

describe("saknade köp från saldot", () => {
  it("Awish lägre än väntat saldo: ett saknat köp per pack, med priset i automaten", () => {
    expect(detectStockGaps(base())).toEqual([{ titleId: "a", missing: 2, priceOre: 7_900 }]);
  });

  it("samma antal eller fler i Awish: inget (en ökning är en påfyllning)", () => {
    for (const quantity of [3, 2, -1]) {
      expect(
        detectStockGaps(base({ levels: new Map([["a", { quantity, counted: true }]]) })),
      ).toEqual([]);
    }
  });

  it("avstängt (orderna inte färdiglästa, demo) och första läsningen: inget", () => {
    expect(detectStockGaps(base({ enabled: false }))).toEqual([]);
    expect(detectStockGaps(base({ syncedBefore: false }))).toEqual([]);
    expect(detectStockGaps(base({ levels: new Map() }))).toEqual([]);
    expect(
      detectStockGaps(base({ levels: new Map([["a", { quantity: 5, counted: false }]]) })),
    ).toEqual([]);
  });

  it("byte, namnbyte, väntande sändning, ny titel och uppskjutet fack: inget", () => {
    expect(detectStockGaps(base({ excluded: new Set(["a"]) }))).toEqual([]);
    expect(detectStockGaps(base({ machineWaiting: true }))).toEqual([]);
  });

  it("borttagen vara eller tömt fack (kapacitet 0): inget", () => {
    expect(
      detectStockGaps(base({ titles: [{ titleId: "a", units: 0, capacity: 0, priceOre: 7_900 }] })),
    ).toEqual([]);
  });

  it("orimlig minskning (fler än MAX_GAP_PER_READ): inget, det blir en inventering", () => {
    const at = (units: number) =>
      detectStockGaps(
        base({
          titles: [{ titleId: "a", units, capacity: 20, priceOre: 7_900 }],
          levels: new Map([["a", { quantity: 20, counted: true }]]),
        }),
      );
    expect(at(20 - MAX_GAP_PER_READ)).toEqual([
      { titleId: "a", missing: MAX_GAP_PER_READ, priceOre: 7_900 },
    ]);
    expect(at(20 - MAX_GAP_PER_READ - 1)).toEqual([]);
    expect(at(0)).toEqual([]);
  });

  it("okänt pris: inget (ett köp utan belopp vore fel i intäkten)", () => {
    for (const priceOre of [null, 0, -5, 1.5]) {
      expect(
        detectStockGaps(base({ titles: [{ titleId: "a", units: 3, capacity: 8, priceOre }] })),
      ).toEqual([]);
    }
  });

  it("flera titlar: var för sig, sorterade på titel", () => {
    const out = detectStockGaps(
      base({
        titles: [
          { titleId: "c", units: 1, capacity: 8, priceOre: 100 },
          { titleId: "b", units: 4, capacity: 8, priceOre: 200 },
          { titleId: "a", units: 3, capacity: 8, priceOre: 7_900 },
        ],
        levels: new Map([
          ["a", { quantity: 5, counted: true }],
          ["b", { quantity: 4, counted: true }],
          ["c", { quantity: 2, counted: true }],
        ]),
      }),
    );
    expect(out).toEqual([
      { titleId: "a", missing: 2, priceOre: 7_900 },
      { titleId: "c", missing: 1, priceOre: 100 },
    ]);
  });

  it("ordernumret är bestämt av läsningen (omkörning ger samma nummer)", () => {
    const id = stockGapExternalId("loc", "title", "2026-12-04T15:35:00.000Z", 1);
    expect(id).toBe(`${STOCK_GAP_EXTERNAL_PREFIX}loc:title:2026-12-04T15:35:00.000Z:1`);
    expect(stockGapExternalId("loc", "title", "2026-12-04T15:35:00.000Z", 1)).toBe(id);
    expect(
      stockGapExternalId(
        "00000000-0000-0000-0000-000000000000",
        "00000000-0000-0000-0000-000000000000",
        "2026-12-04T15:35:00.000Z",
        2,
      ).length,
    ).toBeLessThanOrEqual(200);
  });

  it("Order visar samma etikett som synken beskriver", () => {
    expect(ORDER_LABEL).toBe(STOCK_GAP_LABEL);
  });
});

describe("minskningar som inte är försäljning", () => {
  it("ett fack som försvunnit eller bytt vara: titeln räknas inte", () => {
    const previous = new Map([
      ["a", ["A1", "A4"]],
      ["b", ["A2"]],
      ["c", ["A3"]],
    ]);
    const current = [
      { channel: "A1", titleId: "a" },
      { channel: "A2", titleId: "x" },
      { channel: "A3", titleId: "c" },
      { channel: "A5", titleId: "c" },
    ];
    expect([...lostChannelTitles(previous, current)].sort()).toEqual(["a", "b"]);
    expect(lostChannelTitles(new Map(), current).size).toBe(0);
  });

  it("testköp, hämtkod, gratis och okänd status lämnar ut en vara utan försäljning", () => {
    expect(isNonSaleVend({ status: "PAY_TEST", isFree: false })).toBe(true);
    expect(isNonSaleVend({ status: "PAY_PICK_UP_CODE", isFree: false })).toBe(true);
    expect(isNonSaleVend({ status: "PAY_SUCCESS", isFree: true })).toBe(true);
    expect(isNonSaleVend({ status: "NÅGOT_NYTT", isFree: false })).toBe(true);
    expect(isNonSaleVend({ status: "PAY_SUCCESS", isFree: false })).toBe(false);
    expect(isNonSaleVend({ status: "PAY_FAILED", isFree: false })).toBe(false);
    expect(isNonSaleVend({ status: "PAY_REFUNDED", isFree: false })).toBe(false);
  });

  it("utlämning sedan förra läsningen (med tio minuters marginal) gäller bara sin automat", () => {
    const synced = new Date("2026-12-04T14:00:00Z");
    const vend = (machineId: string, at: string | null) => ({
      machineId,
      at: at === null ? null : new Date(at),
    });
    expect(nonSaleVendSince([vend("1", "2026-12-04T13:55:00Z")], "1", synced)).toBe(true);
    expect(nonSaleVendSince([vend("1", "2026-12-04T13:45:00Z")], "1", synced)).toBe(false);
    expect(nonSaleVendSince([vend("2", "2026-12-04T14:05:00Z")], "1", synced)).toBe(false);
    expect(nonSaleVendSince([vend("1", null)], "1", synced)).toBe(true);
    expect(nonSaleVendSince([], "1", synced)).toBe(false);
  });
});
