/**
 * Målandel för butikerna: pris mot kund räknas automatiskt (20270103000100_malandel.sql,
 * src/server/purchasing/customer-target.ts), med ägarens siffror och påhittade butiker:
 *
 *   Butik    50 % av vinsten, kortavgift 4 %. Automat BL-M1.
 *   Titlar   Pack 179 kr (inköp 90 kr), Box 299 kr (inköp 145,36 kr), Mini 59 kr (inköp 25 kr).
 *   Mål      En tredjedel → pris mot kund 117 kr, 193 kr och 36 kr.
 *
 * Priset i automaten kommer från Awish (läsningen av facken skriver machine_sale_prices).
 * Bara dagens prisperiod ändras; en äldre får en ny period i dag. Inget körs när
 * inställningen är av eller för demo, två körningar samtidigt skriver en gång, och butiken
 * och påfyllaren läser varken inställningen eller priserna.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {} }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  updateTag: vi.fn(),
  unstable_noStore: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));

import { applyMachineStock } from "@/server/awish/stock";
import {
  loadTargetOverviewFor,
  recomputeTargetsFor,
  runCustomerTargetsAsSystem,
  saveTargetSettingFor,
  salePriceChangedFor,
} from "@/server/purchasing/customer-target";

import {
  asPostgres,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";

const NOW = new Date("2026-12-01T10:00:00Z");
const TODAY = "2026-12-01";

interface Fx {
  orgId: string;
  owner: TestUser;
  machineId: string;
  storeId: string;
  sourceId: string;
  titles: { pack: string; box: string; mini: string };
}

let f: Fx;

const u = (t: TestUser) => ({ userId: t.id, email: t.email });

async function seed(name: string): Promise<Fx> {
  const owner = await createUser();
  const orgId = await createOrg(owner, name);
  const setup = await asPostgres(async (tx) => {
    const id = async (q: ReturnType<typeof sql>) => (await one<{ id: string }>(tx, q)).id;
    await tx.execute(sql`update public.organization_settings set card_fee_bp = 400
                         where organization_id = ${orgId}`);
    const storeId = await id(
      sql`insert into public.stores (organization_id, name) values (${orgId}, 'Butik M') returning id`,
    );
    await tx.execute(sql`insert into public.store_agreements
      (organization_id, store_id, valid_from, commission_base, commission_bp)
      values (${orgId}, ${storeId}, '2026-01-01', 'profit_after_costs', 5000)`);
    const machineId =
      await id(sql`insert into public.machines (organization_id, code, name, active_from)
        values (${orgId}, 'BL-M1', 'BL-M1', '2026-01-01') returning id`);
    await tx.execute(sql`insert into public.machine_placements
      (organization_id, machine_id, store_id, valid_from)
      values (${orgId}, ${machineId}, ${storeId}, '2026-01-01')`);
    const title = async (t: string, cost: number) => {
      const tid = await id(
        sql`insert into public.titles (organization_id, name) values (${orgId}, ${t}) returning id`,
      );
      await tx.execute(sql`insert into public.title_aliases (organization_id, title_id, alias)
                           values (${orgId}, ${tid}, ${t})`);
      await tx.execute(sql`insert into public.purchase_prices
        (organization_id, title_id, unit_cost_ore, valid_from)
        values (${orgId}, ${tid}, ${cost}, '2026-11-01')`);
      return tid;
    };
    const pack = await title("Pack", 9_000);
    const box = await title("Box", 14_536);
    const mini = await title("Mini", 2_500);
    const sourceId = await id(sql`insert into public.data_sources (organization_id, provider, name)
        values (${orgId}, 'awish_grpc', 'Awish') returning id`);
    return { storeId, machineId, sourceId, titles: { pack, box, mini } };
  });
  return { orgId, owner, ...setup };
}

/** Facken som Awish visar dem, med varans pris. */
const products = (prices: { pack: number; box: number; mini: number }) =>
  (
    [
      ["Pack", prices.pack],
      ["Box", prices.box],
      ["Mini", prices.mini],
    ] as const
  ).map(([good, price], i) => ({
    id: String(i + 1),
    machineId: "ext-1",
    channel: `A${i + 1}`,
    goodId: String(100 + i),
    goodName: good,
    currentInventory: 3,
    capacity: 8,
    goodPriceOre: price,
  }));

const priceRows = (orgId: string, titleId: string) =>
  rows<{ valid_from: string; unit_cost_ore: string; customer_price_ore: string | null }>(
    db(),
    sql`select valid_from::text as valid_from, unit_cost_ore, customer_price_ore
        from public.purchase_prices where organization_id = ${orgId} and title_id = ${titleId}
        order by valid_from`,
  );

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  f = await seed("Målandel");
  await applyMachineStock(db(), {
    organizationId: f.orgId,
    dataSourceId: f.sourceId,
    machineId: f.machineId,
    products: products({ pack: 17_900, box: 29_900, mini: 5_900 }),
    at: NOW,
  });
}, 120_000);

describe("priset i automaten från Awish", () => {
  it("läsningen av facken sparar priset per titel", async () => {
    const got = await rows<{ title_id: string; price_ore: string }>(
      db(),
      sql`select title_id, price_ore from public.machine_sale_prices
          where organization_id = ${f.orgId} order by price_ore`,
    );
    expect(got.map((r) => Number(r.price_ore))).toEqual([5_900, 17_900, 29_900]);
  });
});

describe("av: inget ändras", () => {
  it("synken gör inget när inställningen inte är satt", async () => {
    const run = await runCustomerTargetsAsSystem(db(), f.orgId, { now: NOW });
    expect(run.ran).toBe(false);
    expect(await priceRows(f.orgId, f.titles.pack)).toHaveLength(1);
  });
});

describe("på: en tredjedel", () => {
  it("ägaren slår på: ny prisperiod i dag med 117, 193 och 36 kr, samma inköpspris", async () => {
    const run = await saveTargetSettingFor(
      u(f.owner),
      f.orgId,
      { enabled: true, targetBp: 3333 },
      NOW,
    );
    expect(run.ran).toBe(true);
    expect(run.changed.map((c) => [c.name, c.toOre]).sort()).toEqual([
      ["Box", 19_300],
      ["Mini", 3_600],
      ["Pack", 11_700],
    ]);
    const pack = await priceRows(f.orgId, f.titles.pack);
    expect(pack).toEqual([
      { valid_from: "2026-11-01", unit_cost_ore: "9000", customer_price_ore: null },
      { valid_from: TODAY, unit_cost_ore: "9000", customer_price_ore: "11700" },
    ]);
  });

  it("en gång till ändrar inget (idempotent), och två samtidiga körningar skriver en gång", async () => {
    const again = await recomputeTargetsFor(u(f.owner), f.orgId, NOW);
    expect(again.changed).toEqual([]);
    await asPostgres((tx) =>
      tx.execute(sql`update public.purchase_prices set customer_price_ore = 10000
                     where organization_id = ${f.orgId} and title_id = ${f.titles.pack}
                       and valid_from = ${TODAY}`),
    );
    const [a, b] = await Promise.all([
      runCustomerTargetsAsSystem(db(), f.orgId, { now: NOW }),
      runCustomerTargetsAsSystem(db(), f.orgId, { now: NOW }),
    ]);
    expect(a.changed.length + b.changed.length).toBe(1);
    const pack = await priceRows(f.orgId, f.titles.pack);
    expect(pack).toHaveLength(2);
    expect(pack[1]!.customer_price_ore).toBe("11700");
  });

  it("nytt pris i automaten (synken): dagens period skrivs om, ingen ny period", async () => {
    await applyMachineStock(db(), {
      organizationId: f.orgId,
      dataSourceId: f.sourceId,
      machineId: f.machineId,
      products: products({ pack: 19_900, box: 29_900, mini: 5_900 }),
      at: NOW,
    });
    const run = await runCustomerTargetsAsSystem(db(), f.orgId, { now: NOW });
    // 199 × 0,96 = 191,04; 191,04 − 2/3 × 101,04 = 123,68 → 124 kr.
    expect(run.changed.map((c) => [c.name, c.toOre])).toEqual([["Pack", 12_400]]);
    const pack = await priceRows(f.orgId, f.titles.pack);
    expect(pack.map((r) => r.customer_price_ore)).toEqual([null, "12400"]);
  });

  it("Ändra vara i appen räknar om direkt", async () => {
    const run = await salePriceChangedFor(u(f.owner), f.orgId, f.titles.pack, 17_900, NOW);
    expect(run.changed.map((c) => c.toOre)).toEqual([11_700]);
  });

  it("nästa dag: en ny period, dagens äldre period rörs inte", async () => {
    const next = new Date("2026-12-02T10:00:00Z");
    await asPostgres((tx) =>
      tx.execute(sql`update public.machine_sale_prices set price_ore = 18900
                     where organization_id = ${f.orgId} and title_id = ${f.titles.pack}`),
    );
    await runCustomerTargetsAsSystem(db(), f.orgId, { now: next });
    const pack = await priceRows(f.orgId, f.titles.pack);
    expect(pack.map((r) => [r.valid_from, r.customer_price_ore])).toEqual([
      ["2026-11-01", null],
      [TODAY, "11700"],
      ["2026-12-02", "12000"],
    ]);
  });

  it("Inköpspriser: läget per titel", async () => {
    const o = (await loadTargetOverviewFor(u(f.owner), f.orgId, NOW))!;
    expect(o.setting).toEqual({ enabled: true, targetBp: 3333 });
    expect(o.plan.map((t) => [t.name, t.kind, t.action])).toEqual([
      ["Box", "ok", "none"],
      ["Mini", "ok", "none"],
      ["Pack", "ok", "update"],
    ]);
  });

  it("förlust: pris mot kund blir nettopriset uppåt (butikens del 0 kr)", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`update public.machine_sale_prices set price_ore = 2000
                     where organization_id = ${f.orgId} and title_id = ${f.titles.mini}`),
    );
    const run = await runCustomerTargetsAsSystem(db(), f.orgId, {
      now: NOW,
      titleIds: [f.titles.mini],
    });
    // 20 kr × 0,96 = 19,20 kr < inköp 25 kr → 20 kr.
    expect(run.changed.map((c) => c.toOre)).toEqual([2_000]);
    expect(run.plan.find((t) => t.titleId === f.titles.mini)?.kind).toBe("loss");
  });

  it("av igen: inget ändras längre", async () => {
    await saveTargetSettingFor(u(f.owner), f.orgId, { enabled: false, targetBp: 3333 }, NOW);
    await asPostgres((tx) =>
      tx.execute(sql`update public.machine_sale_prices set price_ore = 9900
                     where organization_id = ${f.orgId} and title_id = ${f.titles.mini}`),
    );
    const run = await runCustomerTargetsAsSystem(db(), f.orgId, { now: NOW });
    expect(run.ran).toBe(false);
  });
});

describe("demo och stängda månader", () => {
  it("demo-organisationen: inställningen går inte att slå på och synken gör inget", async () => {
    const d = await seed("Demo målandel");
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${d.orgId}`),
    );
    await expect(
      saveTargetSettingFor(u(d.owner), d.orgId, { enabled: true, targetBp: 3333 }, NOW),
    ).rejects.toThrow("Går inte i demon.");
    await asPostgres((tx) =>
      tx.execute(sql`update public.organization_settings set store_target_enabled = true
                     where organization_id = ${d.orgId}`),
    );
    const run = await runCustomerTargetsAsSystem(db(), d.orgId, { now: NOW });
    expect(run.ran).toBe(false);
  });

  it("en stängd månad stoppar bara den titeln, och äldre perioder ändras aldrig", async () => {
    const c = await seed("Stängd målandel");
    await applyMachineStock(db(), {
      organizationId: c.orgId,
      dataSourceId: c.sourceId,
      machineId: c.machineId,
      products: products({ pack: 17_900, box: 29_900, mini: 5_900 }),
      at: NOW,
    });
    // December stängd (orimligt i verkligheten, men spärren ska hålla).
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.period_closes (organization_id, month)
                     values (${c.orgId}, '2026-12-01')`),
    );
    const run = await saveTargetSettingFor(
      u(c.owner),
      c.orgId,
      { enabled: true, targetBp: 3333 },
      NOW,
    );
    expect(run.changed).toEqual([]);
    expect(run.failed).toHaveLength(3);
    expect(await priceRows(c.orgId, c.titles.pack)).toHaveLength(1);
  });
});

describe("vem som ser och ändrar", () => {
  let storeUser: TestUser;
  let refiller: TestUser;
  let viewer: TestUser;

  beforeAll(async () => {
    storeUser = await createUser();
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.memberships (organization_id, user_id, role, store_id)
        values (${f.orgId}, ${storeUser.id}, 'store', ${f.storeId})`),
    );
    refiller = await createMember(f.orgId, "refiller");
    viewer = await createMember(f.orgId, "viewer");
  });

  it("butiken och påfyllaren läser inte inställningen eller priserna i automaterna", async () => {
    for (const who of [storeUser, refiller]) {
      const settings = await asUser(who, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select store_target_enabled, store_target_bp from public.organization_settings
                where organization_id = ${f.orgId}`,
          ),
        ),
      );
      expect(settings.ok ? settings.value : []).toHaveLength(0);
      const prices = await asUser(who, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select * from public.machine_sale_prices where organization_id = ${f.orgId}`,
          ),
        ),
      );
      expect(prices.ok ? prices.value : []).toHaveLength(0);
      const pp = await asUser(who, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select unit_cost_ore from public.purchase_prices where organization_id = ${f.orgId}`,
          ),
        ),
      );
      expect(pp.ok ? pp.value : []).toHaveLength(0);
    }
  });

  it("portalens funktioner nämner aldrig målandelen", async () => {
    const fns = await rows<{ src: string }>(
      db(),
      sql`select p.prosrc as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname like 'portal_%'`,
    );
    expect(fns.length).toBeGreaterThan(0);
    for (const fn of fns) {
      expect(fn.src).not.toMatch(/store_target|machine_sale_prices|unit_cost_ore/);
    }
  });

  it("läsaren läser men ändrar inte inställningen; tjänsten nekar läsaren", async () => {
    const read = await asUser(viewer, (tx) =>
      rows(
        tx,
        sql`select store_target_enabled from public.organization_settings
            where organization_id = ${f.orgId}`,
      ),
    );
    expect(read).toHaveLength(1);
    const upd = await asUser(viewer, (tx) =>
      tx.execute(sql`update public.organization_settings set store_target_enabled = true
                     where organization_id = ${f.orgId} returning id`),
    );
    expect(Array.from(upd)).toHaveLength(0);
    await expect(
      saveTargetSettingFor(u(viewer), f.orgId, { enabled: true, targetBp: 3333 }, NOW),
    ).rejects.toThrow();
  });
});
