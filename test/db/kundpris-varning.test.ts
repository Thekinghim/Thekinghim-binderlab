/**
 * Varningen "N sålda titlar saknar pris mot kund" mot testdatabasen med appens egna tjänster:
 *
 *   - Att göra (ägare och admin) har punkten; påfyllaren aldrig,
 *   - Rapporter: butiksrapporten för november varnar ägaren före godkännande och utskick,
 *     men läsaren får ingen varning och rapporten (det butiken får) innehåller den inte,
 *   - beloppen ändras inte (reservregeln: andelen på vårt inköpspris),
 *   - med pris mot kund försvinner varningen.
 *
 * Fixturen (pengar-fixture): "Vinsten" har 50 % av vinsten efter kostnader, "Provision" 10 %
 * av försäljningen. Titeln "Pack" kostar oss 40,00 kr och saknar pris mot kund.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { listOrganizationsFor } from "@/server/access";
import { loadTodosFor } from "@/server/data/core/loaders";
import { loadReportsPage } from "@/server/reports/page-data";

import { addMember, asPostgres, createUser } from "./helpers";
import { seedMoneyFixture, type MoneyFixture, type Viewerish } from "./pengar-fixture";

const DEC = new Date("2026-12-02T10:00:00Z");

let f: MoneyFixture;
let reader: Viewerish;
let refiller: Viewerish;

async function viewerOf(role: "viewer" | "refiller"): Promise<Viewerish> {
  const u = await createUser();
  await addMember(f.orgId, u, role);
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === f.orgId)!;
  return { user, organization };
}

async function setCustomerPrice(ore: number | null): Promise<void> {
  await asPostgres((tx) =>
    tx.execute(
      sql`update public.purchase_prices set customer_price_ore = ${ore}
          where organization_id = ${f.orgId}`,
    ),
  );
}

const novReport = (v: Viewerish) =>
  loadReportsPage(v, { typ: "butik", manad: "2026-11", butiken: f.stores.vinsten }, DEC);

beforeAll(async () => {
  f = await seedMoneyFixture("Kundpris varning");
  await f.order("m1", "2026-11-05", 10_000);
  await f.order("m1", "2026-11-12", 10_000);
  // Butiken med provision: pris mot kund spelar ingen roll där.
  await f.order("m2", "2026-11-12", 10_000);
  reader = await viewerOf("viewer");
  refiller = await viewerOf("refiller");
}, 120_000);

describe("utan pris mot kund", () => {
  it("Att göra: en punkt för ägaren och admin med titeln, ingen för påfyllaren", async () => {
    for (const v of [f.owner, f.admin]) {
      const items = (await loadTodosFor(v, DEC)).filter((t) => t.kind === "customer-price");
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        key: "customer-price:sold",
        title: "1 såld titel saknar pris mot kund",
        link: `/inkopspriser?titel=${f.titleId}`,
      });
      expect(items[0]!.detail).toContain("Pack (2 order)");
      expect(items[0]!.evidence.storeIds).toEqual([f.stores.vinsten]);
    }
    const mine = await loadTodosFor(refiller, DEC);
    expect(mine.some((t) => t.kind === "customer-price")).toBe(false);
  });

  it("Rapporter: ägaren varnas före godkännande, läsaren inte; rapporten bär ingen varning", async () => {
    const page = await novReport(f.owner);
    expect(page.preview?.type).toBe("butik");
    expect(page.shareFallbackWarning).toMatchObject({
      title: "1 såld titel saknar pris mot kund",
      orders: 2,
      storeIds: [f.stores.vinsten],
    });
    expect(JSON.stringify(page.preview)).not.toMatch(/pris mot kund|customerPrice/i);
    expect((await novReport(reader)).shareFallbackWarning).toBeNull();
    // Butiken med provision: ingen varning.
    const other = await loadReportsPage(
      f.owner,
      { typ: "butik", manad: "2026-11", butiken: f.stores.provision },
      DEC,
    );
    expect(other.preview).not.toBeNull();
    expect(other.shareFallbackWarning).toBeNull();
  });
});

describe("med pris mot kund", () => {
  it("varningen försvinner och andelen räknas på pris mot kund (beloppet ändras av priset, inte av varningen)", async () => {
    const before = await novReport(f.owner);
    await setCustomerPrice(5_000);
    try {
      const after = await novReport(f.owner);
      expect(after.shareFallbackWarning).toBeNull();
      expect((await loadTodosFor(f.owner, DEC)).some((t) => t.kind === "customer-price")).toBe(
        false,
      );
      if (before.preview?.type !== "butik" || after.preview?.type !== "butik") {
        throw new Error("fel typ");
      }
      // 2 × 100 kr: före (reservregeln) (20 000 − 8 000) / 2 = 6 000; med pris mot kund
      // (20 000 − 10 000) / 2 = 5 000.
      expect(before.preview.report.compensation.totalOre).toBe(6_000);
      expect(after.preview.report.compensation.totalOre).toBe(5_000);
    } finally {
      await setCustomerPrice(null);
    }
  });
});
