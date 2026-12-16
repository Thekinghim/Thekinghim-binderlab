import { describe, expect, it } from "vitest";

import {
  appRefillOffsets,
  commandExpectedQuantity,
  commandLine,
  commandStockEffect,
  lagerCommandSlot,
  quantityAfter,
  stockCommandSchema,
} from "./commands-model";

const base = {
  machineId: "11111111-1111-4111-8111-111111111111",
  slotId: "22222222-2222-4222-8222-222222222222",
  idempotencyKey: "abcdefgh12",
};

describe("stockCommandSchema", () => {
  it("påfyllning kräver antal och automatens antal", () => {
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "refill", quantity: 3, expectedQuantity: 2 })
        .success,
    ).toBe(true);
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "refill", quantity: 0, expectedQuantity: 2 })
        .success,
    ).toBe(false);
    expect(stockCommandSchema.safeParse({ ...base, kind: "refill", quantity: 3 }).success).toBe(
      false,
    );
  });

  it("svinn kan inte vara större än antalet", () => {
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "waste", quantity: 3, expectedQuantity: 2 })
        .success,
    ).toBe(false);
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "waste", quantity: 2, expectedQuantity: 2 })
        .success,
    ).toBe(true);
  });

  it("inventering är ett absolut antal, även 0", () => {
    const r = stockCommandSchema.safeParse({ ...base, kind: "count", quantity: 0 });
    expect(r.success).toBe(true);
    expect(r.success && r.data.origin).toBe("panel");
  });

  it("origin 'lager' går inte att skicka från webben", () => {
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "count", quantity: 1, origin: "lager" })
        .success,
    ).toBe(false);
  });

  it("nyckeln måste vara giltig", () => {
    expect(
      stockCommandSchema.safeParse({ ...base, kind: "count", quantity: 1, idempotencyKey: "x" })
        .success,
    ).toBe(false);
  });
});

describe("quantityAfter och commandLine", () => {
  it("räknar från antalet webben såg", () => {
    expect(quantityAfter("refill", 3, 2)).toBe(5);
    expect(quantityAfter("waste", 3, 2)).toBe(0);
    expect(quantityAfter("count", 7, 2)).toBe(7);
    expect(quantityAfter("refill", 5, 998)).toBe(999);
  });

  it("raden", () => {
    expect(commandLine("refill", 3, "A1")).toBe("Påfyllning +3 i A1");
    expect(commandLine("count", 6, "A1")).toBe("Inventering 6 i A1");
    expect(commandLine("waste", 1, "B2")).toBe("Svinn −1 i B2");
  });
});

describe("commandStockEffect", () => {
  it("bara ett utfört kommando ger en lagerhändelse", () => {
    expect(commandStockEffect({ kind: "refill", quantity: 3, origin: "panel" }, "applied")).toEqual(
      { kind: "refill", n: 3 },
    );
    expect(
      commandStockEffect({ kind: "count", quantity: 0, origin: "fyll_pa" }, "applied"),
    ).toEqual({ kind: "count", n: 0 });
  });

  it("konflikt (CAS) skriver ingen händelse", () => {
    expect(
      commandStockEffect({ kind: "refill", quantity: 3, origin: "panel" }, "conflict"),
    ).toBeNull();
  });

  it("kommandon från Lager har redan sin händelse", () => {
    expect(
      commandStockEffect({ kind: "refill", quantity: 3, origin: "lager" }, "applied"),
    ).toBeNull();
  });
});

describe("lagerCommandSlot", () => {
  const slots = [
    { id: "s1", titleId: "t1", quantity: 2 },
    { id: "s2", titleId: "t2", quantity: 1 },
    { id: "s3", titleId: "t2", quantity: 4 },
    { id: "s4", titleId: "t3", quantity: null },
  ];
  it("exakt ett fack med känt antal", () => {
    expect(lagerCommandSlot(slots, "t1")?.id).toBe("s1");
  });
  it("flera fack, okänt antal eller inget fack ger inget kommando", () => {
    expect(lagerCommandSlot(slots, "t2")).toBeNull();
    expect(lagerCommandSlot(slots, "t3")).toBeNull();
    expect(lagerCommandSlot(slots, "t9")).toBeNull();
  });
});

describe("commandExpectedQuantity", () => {
  it("inventeringen jämförs aldrig; påfyllning och svinn behåller antalet", () => {
    expect(commandExpectedQuantity("count", 5)).toBeNull();
    expect(commandExpectedQuantity("refill", 5)).toBe(5);
    expect(commandExpectedQuantity("waste", undefined)).toBeNull();
  });
});

describe("appRefillOffsets", () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0);
  const min = 60_000;

  it("kvittar mot ett uttag i fönstret, varje uttag bara en gång", () => {
    const out = appRefillOffsets([
      { seq: 1, atMs: t0, quantity: 3, kind: "withdrawal" },
      { seq: 2, atMs: t0 + 10 * min, quantity: 2, kind: "app", id: "a" },
      { seq: 3, atMs: t0 + 20 * min, quantity: 2, kind: "app", id: "b" },
    ]);
    expect(out.get("a")).toBe(2);
    expect(out.get("b")).toBe(1);
  });

  it("ett uttag efter påfyllningen (i seq) kvittas inte; utanför fönstret inte heller", () => {
    const out = appRefillOffsets([
      { seq: 1, atMs: t0 - 31 * min, quantity: 5, kind: "withdrawal" },
      { seq: 2, atMs: t0, quantity: 2, kind: "app", id: "a" },
      { seq: 3, atMs: t0 + min, quantity: 5, kind: "withdrawal" },
    ]);
    expect(out.get("a")).toBe(0);
  });

  it("uttaget får ligga upp till två timmar efter påfyllningen", () => {
    const out = appRefillOffsets([
      { seq: 1, atMs: t0 + 119 * min, quantity: 4, kind: "withdrawal" },
      { seq: 2, atMs: t0, quantity: 6, kind: "app", id: "a" },
    ]);
    expect(out.get("a")).toBe(4);
  });
});
