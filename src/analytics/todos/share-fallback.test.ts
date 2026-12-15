import { describe, expect, it } from "vitest";

import type { PurchasePrice, StoreAgreement } from "@/domain";

import { shareFallbackList, shareFallbackWindow } from "./share-fallback";
import { computeTodos } from "./index";
import { daily, input, PLACEMENT, title } from "./test-helpers";
import type { TodoInput } from "./types";

const NOW = "2026-12-15T10:00:00Z";

const SPLIT: StoreAgreement = {
  storeId: "s1",
  validFrom: "2026-01-01",
  validTo: null,
  commissionBp: 5_000,
  monthlyRentOre: null,
  commissionBase: "profit_after_costs",
};

const COMMISSION: StoreAgreement = {
  storeId: "s2",
  validFrom: "2026-01-01",
  validTo: null,
  commissionBp: 2_000,
  monthlyRentOre: null,
};

function cp(titleId: string, customerPriceOre: number | null, validFrom = "2026-01-01") {
  return { titleId, unitCostOre: 2_000, customerPriceOre, validFrom } satisfies PurchasePrice;
}

const todos = (i: TodoInput, now = NOW) =>
  computeTodos(i, now).filter((t) => t.kind === "customer-price");

const base = (p: Partial<TodoInput> = {}) =>
  input({
    titles: [title("t1", "Exempelpack"), title("t2", "Annat pack"), title("t3", "Tredje pack")],
    stores: [
      { id: "s1", name: "Exempelbutiken" },
      { id: "s2", name: "Andra butiken" },
    ],
    agreements: [SPLIT, COMMISSION],
    placements: [PLACEMENT, { machineId: "m2", storeId: "s2", from: "2026-01-01", to: null }],
    orders: [
      ...daily("t1", "m1", "2026-12-01", 3, 2), // 6 order, saknar pris mot kund
      ...daily("t2", "m1", "2026-12-05", 1, 1), // 1 order, saknar pris mot kund
      ...daily("t3", "m1", "2026-12-05", 2, 1), // har pris mot kund
      ...daily("t2", "m2", "2026-12-05", 4, 1), // butik med provision: spelar ingen roll
    ],
    prices: [cp("t1", null), cp("t2", null), cp("t3", 2_500)],
    ...p,
  });

describe("sålda titlar utan pris mot kund", () => {
  it("en punkt med titlarna, länk till Inköpspriser och inga kronor", () => {
    const [todo, ...rest] = todos(base());
    expect(rest).toEqual([]);
    expect(todo).toMatchObject({
      key: "customer-price:sold",
      title: "2 sålda titlar saknar pris mot kund",
      level: "soon",
      atStakeOre: null,
      link: "/inkopspriser?titel=t1",
      action: { kind: "add-price", label: "Lägg in pris mot kund", params: { titleId: "t1" } },
    });
    expect(todo!.detail).toContain("Exempelpack (6 order) och Annat pack (1 order)");
    expect(todo!.detail).toContain("vårt inköpspris");
    expect(todo!.detail).not.toMatch(/kr\b/);
    expect(todo!.evidence.titleIds).toEqual(["t1", "t2"]);
    expect(todo!.evidence.storeIds).toEqual(["s1"]);
    expect(todo!.evidence.orderIds).toHaveLength(7);
    expect(todo!.evidence.figures.every((f) => f.unit === "count")).toBe(true);
  });

  it("ingen punkt när titlarna har pris mot kund för orderdagen", () => {
    expect(todos(base({ prices: [cp("t1", 2_400), cp("t2", 0), cp("t3", 2_500)] }))).toEqual([]);
    // Pris mot kund från en senare prisperiod: bara orderna före den räknas.
    const [todo] = todos(
      base({ prices: [cp("t1", null), cp("t1", 2_400, "2026-12-02"), cp("t2", 1), cp("t3", 1)] }),
    );
    expect(todo!.title).toBe("1 såld titel saknar pris mot kund");
    expect(todo!.evidence.orderIds).toHaveLength(2);
  });

  it("titlar utan inköpspris hör till punkten om inköpspris, inte hit", () => {
    const [todo] = todos(base({ prices: [cp("t2", null)] }));
    expect(todo!.evidence.titleIds).toEqual(["t2"]);
  });

  it("före 1 nov. 2026 och utanför fönstret: ingen punkt", () => {
    const old = base({ orders: daily("t1", "m1", "2026-10-20", 5, 1) });
    expect(todos(old, "2026-11-02T10:00:00Z")).toEqual([]);
    expect(shareFallbackWindow("2026-10-31")).toBeNull();
    expect(shareFallbackWindow("2026-11-10")).toEqual({ start: "2026-11-01", end: "2026-11-10" });
    expect(shareFallbackWindow("2027-02-14")).toEqual({ start: "2027-01-01", end: "2027-02-14" });
  });

  it("fingerprint ändras när en titel tillkommer eller ett pris ändras", () => {
    const a = todos(base())[0]!.fingerprint;
    const b = todos(
      base({ prices: [cp("t1", null), cp("t2", null, "2026-11-20"), cp("t3", 1)] }),
    )[0]!.fingerprint;
    const c = todos(
      base({
        orders: [...base().orders, ...daily("t3", "m1", "2026-12-09", 1, 1)],
        prices: [cp("t1", null), cp("t2", null), cp("t3", null)],
      }),
    )[0]!.fingerprint;
    expect(new Set([a, b, c]).size).toBe(3);
    expect(todos(base())[0]!.fingerprint).toBe(a);
  });

  it("listan kortas efter sex titlar", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ name: `Pack ${i + 1}`, orders: 1 }));
    expect(shareFallbackList(many)).toBe(
      "Pack 1 (1 order), Pack 2 (1 order), Pack 3 (1 order), Pack 4 (1 order), " +
        "Pack 5 (1 order), Pack 6 (1 order) och 2 titlar till",
    );
  });
});
