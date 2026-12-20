/**
 * Köp som ska betalas tillbaka till kunder (Vndy NEEDS_REFUND) i butiksrapporten och
 * avräkningen (20270118000000_kop_att_betala_tillbaka.sql, queryCustomerRefundsDue i
 * src/server/reports/sources.ts):
 *
 * - orderna ingår inte i butikens försäljning eller ersättning, varken under provision eller
 *   vinstdelning, i rapporten och i avräkningen; köpen står på en egen rad med beloppet;
 * - bokföringen och delägarrapporten räknar med orderna som förut;
 * - läsaren får samma siffror som ägaren (funktionen läser Vndy-tabellerna åt rapporten),
 *   påfyllaren och en annan organisation nekas;
 * - Vndy betalar tillbaka (öppen månad): butikens siffror är desamma, raden försvinner;
 * - återbetalt i en stängd månad (refund_open): orderna hålls kvar utanför, "Återbetalt";
 * - köpet blir DISPENSED: orderna räknas igen och raden försvinner;
 * - den äldre regeln (delivered_units satt) berörs inte;
 * - ett vanligt köp (varan kom ut) som betalas tillbaka i en stängd månad hålls inte utanför;
 * - ett köp med order på två affärsdagar är en rad;
 * - raden beror inte på när rapporten räknas (ett utkast blir inte inaktuellt av tiden).
 *
 * Köpen skrivs direkt i tabellerna som importen (src/server/vndy/import.ts) skriver dem, med
 * påhittade butiker och belopp.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type { Tx } from "@/db/client";
import { buildSnapshot, type SnapshotInput } from "@/server/reports/snapshot";
import { loadSnapshotInput } from "@/server/reports/sources";
import { computeSettlementsTx } from "@/server/settlements/live";

import {
  asPostgres,
  asServiceRole,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  one,
  rows,
  type TestUser,
} from "./helpers";
import { seedPortalTenant, type PortalTenant } from "./portal-fixture";

const MONTH = "2025-03";
const NOW = "2025-04-03T08:00:00.000Z";

interface Setup {
  t: PortalTenant;
  /** Andra butiken: vinstdelning 50 %. */
  splitStoreId: string;
  splitMachineId: string;
  ownerId: string;
  viewer: TestUser;
  refiller: TestUser;
  /** Orderna per köp. */
  orders: Record<string, string[]>;
  /** Det som behövs för att lägga in ett köp i automaten i provisionsbutiken. */
  purchaseA: {
    orgId: string;
    sourceId: string;
    titleId: string;
    sourceMachineId: string;
    machineId: string;
  };
}

let f: Setup;

async function insertPurchase(
  tx: Tx,
  p: {
    orgId: string;
    sourceId: string;
    sourceMachineId: string;
    machineId: string;
    titleId: string;
    tradeNo: string;
    at: string;
    packs: number;
    deliveredUnits?: number;
    /** Status hos betalsystemet; NEEDS_REFUND om inget anges. */
    status?: string;
    /** Tiden för varje pack (annars `at` för alla). */
    packAt?: readonly string[];
  },
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= p.packs; i++) {
    const o = await one<{ id: string }>(
      tx,
      sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
            title_id, ordered_at, amount_ore, machine_id, source_machine_id, source_hash)
          values (${p.orgId}, ${p.sourceId}, ${`${p.tradeNo}:1:${i}`}, 'Vara A', ${p.titleId},
            ${p.packAt?.[i - 1] ?? p.at}, 7900, ${p.machineId}, ${p.sourceMachineId},
            ${`h-${p.tradeNo}-${i}`})
          returning id::text as id`,
    );
    ids.push(o.id);
  }
  const t = await one<{ id: string }>(
    tx,
    sql`insert into public.vndy_transactions (organization_id, data_source_id, trade_no,
          source_machine_id, vndy_status, created_at_source, total_ore, outcome, orders,
          delivered_units)
        values (${p.orgId}, ${p.sourceId}, ${p.tradeNo}, ${p.sourceMachineId},
          ${p.status ?? "NEEDS_REFUND"},
          ${p.at}, ${7900 * (p.deliveredUnits === undefined ? p.packs : 2)}, 'imported',
          ${p.packs}, ${p.deliveredUnits ?? null})
        returning id::text as id`,
  );
  for (const id of ids) {
    await tx.execute(
      sql`insert into public.vndy_order_products (organization_id, data_source_id, order_id,
            transaction_id, product_id, slot_no)
          values (${p.orgId}, ${p.sourceId}, ${id}::uuid, ${t.id}::uuid, 'p_a', 1)`,
    );
  }
  return ids;
}

beforeAll(async () => {
  const t = await seedPortalTenant("Exempelkiosken Provision");
  const setup = await asPostgres(async (tx) => {
    const org = t.orgId;
    const store = await one<{ id: string }>(
      tx,
      sql`insert into public.stores (organization_id, name)
          values (${org}, 'Exempelkiosken Vinstdelning') returning id::text as id`,
    );
    const machine = await one<{ id: string }>(
      tx,
      sql`insert into public.machines (organization_id, code, name, active_from)
          values (${org}, 'BL-002', 'Automat 2', '2025-01-01') returning id::text as id`,
    );
    await tx.execute(
      sql`insert into public.machine_placements (organization_id, machine_id, store_id, valid_from)
          values (${org}, ${machine.id}, ${store.id}, '2025-01-01')`,
    );
    await tx.execute(
      sql`insert into public.store_agreements (organization_id, store_id, valid_from,
            commission_base, commission_bp, loss_treatment)
          values (${org}, ${store.id}, '2025-01-01', 'profit_after_costs', 5000, 'zero')`,
    );
    // Vanlig försäljning i vinstdelningsbutiken, så att andelen är större än 0.
    for (let i = 1; i <= 3; i++) {
      await tx.execute(
        sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
              title_id, ordered_at, amount_ore, machine_id, source_hash)
            values (${org}, ${t.dataSourceId}, ${`B-${i}`}, 'Pokemon 151', ${t.titleId},
              ${`2025-03-0${i}T10:00:00Z`}, 12900, ${machine.id}, ${`hb-${i}`})`,
      );
    }
    // Butiksägaren (samlad rapport) med båda butikerna.
    const owner = await one<{ id: string }>(
      tx,
      sql`insert into public.store_owners (organization_id, legal_name, org_number)
          values (${org}, 'Exempelkiosker AB', '559900-0001') returning id::text as id`,
    );
    await tx.execute(
      sql`update public.stores set owner_id = ${owner.id}::uuid
          where organization_id = ${org} and id in (${t.storeId}::uuid, ${store.id}::uuid)`,
    );
    // Vndy: en datakälla och en automat hos Vndy per automat.
    const source = await one<{ id: string }>(
      tx,
      sql`insert into public.data_sources (organization_id, provider, name)
          values (${org}, 'vndy', 'Vndy') returning id::text as id`,
    );
    const sm = async (ext: string, machineId: string) =>
      (
        await one<{ id: string }>(
          tx,
          sql`insert into public.source_machines (organization_id, data_source_id, external_id,
                external_name, external_device_no, machine_id)
              values (${org}, ${source.id}::uuid, ${ext}, ${ext}, ${ext}, ${machineId}::uuid)
              returning id::text as id`,
        )
      ).id;
    const smA = await sm("vm_a", t.machineId);
    const smB = await sm("vm_b", machine.id);
    const base = { orgId: org, sourceId: source.id, titleId: t.titleId };
    const a = { ...base, sourceMachineId: smA, machineId: t.machineId };
    const b = { ...base, sourceMachineId: smB, machineId: machine.id };
    const orders: Record<string, string[]> = {
      q_prov: await insertPurchase(tx, {
        ...a,
        tradeNo: "q_prov",
        at: "2025-03-15T10:00:00Z",
        packs: 2,
      }),
      q_disp: await insertPurchase(tx, {
        ...a,
        tradeNo: "q_disp",
        at: "2025-03-18T10:00:00Z",
        packs: 1,
      }),
      q_split: await insertPurchase(tx, {
        ...b,
        tradeNo: "q_split",
        at: "2025-03-16T10:00:00Z",
        packs: 2,
      }),
      // Den äldre regeln: bara det utlämnade packet blev en order, och det behåller kunden.
      q_old: await insertPurchase(tx, {
        ...a,
        tradeNo: "q_old",
        at: "2025-03-17T10:00:00Z",
        packs: 1,
        deliveredUnits: 1,
      }),
    };
    return {
      splitStoreId: store.id,
      splitMachineId: machine.id,
      ownerId: owner.id,
      orders,
      purchaseA: a,
    };
  });
  f = {
    t,
    ...setup,
    viewer: await createMember(t.orgId, "viewer"),
    refiller: await createMember(t.orgId, "refiller"),
  };
}, 120_000);

async function load(
  type: "butik" | "bokforing" | "delagare" | "samlad",
  as: TestUser | null = f.t.owner,
  now = NOW,
): Promise<SnapshotInput> {
  const args = {
    organizationId: f.t.orgId,
    type,
    month: MONTH,
    storeId: null,
    ownerId: type === "samlad" ? f.ownerId : null,
    now,
  } as const;
  return as
    ? asUser(as, (tx) => loadSnapshotInput(tx, args))
    : asPostgres((tx) => loadSnapshotInput(tx, args));
}

/** Butikens rapport för mars på underlaget. */
function storeReport(input: SnapshotInput, storeId: string) {
  const snap = buildSnapshot({ ...input, storeId });
  if (snap.type !== "butik") throw new Error("fel typ");
  return snap.report;
}

/** Underlaget med alla order (som bokföringen), utan raden: hur det räknades förut. */
async function before(input: SnapshotInput): Promise<SnapshotInput> {
  const bok = await load("bokforing");
  return {
    ...input,
    sources: { ...input.sources, orders: bok.sources.orders, customerRefundsDue: undefined },
  };
}

async function settlements(as: TestUser | null = f.t.owner) {
  const run = (tx: Tx) =>
    computeSettlementsTx(tx, {
      organizationId: f.t.orgId,
      month: MONTH,
      storeIds: [f.t.storeId, f.splitStoreId],
      now: new Date(NOW),
    });
  const live = as ? await asUser(as, run) : await asPostgres(run);
  const get = (id: string) => {
    const l = live.get(id);
    if (!l?.ok) throw new Error("avräkningen gick inte att räkna");
    return l.computed;
  };
  return { prov: get(f.t.storeId), split: get(f.splitStoreId) };
}

const ids = (input: SnapshotInput) => new Set(input.sources.orders.map((o) => o.id));

describe("köp som väntar på återbetalning till kunden", () => {
  it("butiksrapporten: orderna ingår inte, köpen står på en egen rad, ersättningen är lägre", async () => {
    const input = await load("butik");
    const have = ids(input);
    for (const id of [...f.orders.q_prov!, ...f.orders.q_disp!, ...f.orders.q_split!]) {
      expect(have.has(id)).toBe(false);
    }
    // Den äldre regeln berörs inte.
    expect(have.has(f.orders.q_old![0]!)).toBe(true);
    expect(input.sources.customerRefundsDue?.map((d) => [d.tradeNo, d.amountOre, d.packs])).toEqual(
      [
        ["q_prov", 15_800, 2],
        ["q_split", 15_800, 2],
        ["q_disp", 7900, 1],
      ],
    );

    const prov = storeReport(input, f.t.storeId);
    expect(prov.customerRefundsDue).toMatchObject({ count: 2, packs: 3, amountOre: 23_700 });
    expect(prov.customerRefundsDue!.items.map((x) => [x.date, x.tradeNo, x.refunded])).toEqual([
      ["2025-03-15", "q_prov", false],
      ["2025-03-18", "q_disp", false],
    ]);
    const split = storeReport(input, f.splitStoreId);
    expect(split.customerRefundsDue).toMatchObject({ count: 1, amountOre: 15_800 });
    expect(split.compensation.splits.length).toBeGreaterThan(0);

    const old = await before(input);
    const provBefore = storeReport(old, f.t.storeId);
    const splitBefore = storeReport(old, f.splitStoreId);
    expect(prov.sales.orders).toBe(provBefore.sales.orders - 3);
    expect(prov.sales.grossOre).toBe(provBefore.sales.grossOre - 23_700);
    expect(prov.compensation.totalOre).toBeLessThan(provBefore.compensation.totalOre);
    expect(split.sales.grossOre).toBe(splitBefore.sales.grossOre - 15_800);
    expect(split.compensation.totalOre).toBeLessThan(splitBefore.compensation.totalOre);
  });

  it("bokföringen och delägarrapporten räknar med orderna", async () => {
    for (const type of ["bokforing", "delagare"] as const) {
      const input = await load(type);
      const have = ids(input);
      for (const id of [...f.orders.q_prov!, ...f.orders.q_split!]) expect(have.has(id)).toBe(true);
      expect(input.sources.customerRefundsDue).toBeUndefined();
    }
  });

  it("avräkningen (det butiken får betalt) är lägre och har upplysningen", async () => {
    const input = await load("butik");
    const live = await settlements();
    expect(live.prov.amountOre).toBe(storeReport(input, f.t.storeId).compensation.totalOre);
    expect(live.split.amountOre).toBe(storeReport(input, f.splitStoreId).compensation.totalOre);
    const old = await before(input);
    expect(live.prov.amountOre).toBeLessThan(storeReport(old, f.t.storeId).compensation.totalOre);
    expect(live.split.amountOre).toBeLessThan(
      storeReport(old, f.splitStoreId).compensation.totalOre,
    );
    expect(live.prov.statement).toMatchObject({
      customerRefundsDueOre: 23_700,
      customerRefundsDueCount: 2,
    });
  });

  it("den samlade rapporten summerar butikerna", async () => {
    const snap = buildSnapshot(await load("samlad"));
    if (snap.type !== "samlad") throw new Error("fel typ");
    expect(snap.report.customerRefundsDue).toEqual({ count: 3, packs: 5, amountOre: 39_500 });
  });

  it("läsaren och systemet får samma siffror som ägaren; påfyllaren och andra nekas", async () => {
    const owner = await load("butik");
    for (const as of [f.viewer, null]) {
      const other = await load("butik", as);
      expect(other.sources.customerRefundsDue).toEqual(owner.sources.customerRefundsDue);
      expect(other.sources.orders).toEqual(owner.sources.orders);
    }
    expect((await settlements(f.viewer)).prov.amountOre).toBe((await settlements()).prov.amountOre);
    const service = await asServiceRole((tx) =>
      rows(
        tx,
        sql`select trade_no from private.report_customer_refunds_due(${f.t.orgId}::uuid,
              '2025-03-01'::date, '2025-03-31'::date)`,
      ),
    );
    expect(service).toHaveLength(3);

    const outsider = await createUser();
    await createOrg(outsider, "Annan organisation");
    for (const u of [f.refiller, outsider]) {
      const out = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select * from private.report_customer_refunds_due(${f.t.orgId}::uuid,
                  '2025-03-01'::date, '2025-03-31'::date)`,
          ),
        ),
      );
      expect(out.ok ? "ok" : out.code).toBe("42501");
    }
  });

  it("raden beror inte på när rapporten räknas (utkastet blir inte inaktuellt)", async () => {
    const early = storeReport(await load("butik"), f.t.storeId);
    const late = storeReport(
      await load("butik", f.t.owner, "2025-05-16T12:00:00.000Z"),
      f.t.storeId,
    );
    expect(late.customerRefundsDue).toEqual(early.customerRefundsDue);
  });
});

describe("när köpet blir klart hos Vndy", () => {
  it("återbetalt i en öppen månad: butikens siffror är desamma och raden försvinner", async () => {
    const was = storeReport(await load("butik"), f.t.storeId);
    // Som importen: orderna blir testköp, köpet 'refunded' utan refund_open.
    await asPostgres(async (tx) => {
      await tx.execute(
        sql`update public.orders set test_purchase_at = now()
            where id = any (${`{${f.orders.q_prov!.join(",")}}`}::uuid[])`,
      );
      await tx.execute(
        sql`update public.vndy_transactions
            set vndy_status = 'REFUNDED', outcome = 'refunded', refunded_at = now(),
                refund_open = false
            where organization_id = ${f.t.orgId} and trade_no = 'q_prov'`,
      );
    });
    const now = storeReport(await load("butik"), f.t.storeId);
    expect(now.sales).toEqual(was.sales);
    expect(now.compensation).toEqual(was.compensation);
    expect(now.customerRefundsDue!.items.map((x) => x.tradeNo)).toEqual(["q_disp"]);
  });

  it("återbetalt i en stängd månad (orderna räknas kvar): hålls utanför, 'Återbetalt'", async () => {
    const was = storeReport(await load("butik"), f.splitStoreId);
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.vndy_transactions
            set vndy_status = 'REFUNDED', outcome = 'refunded', refunded_at = now(),
                refund_open = true
            where organization_id = ${f.t.orgId} and trade_no = 'q_split'`,
      ),
    );
    const input = await load("butik");
    for (const id of f.orders.q_split!) expect(ids(input).has(id)).toBe(false);
    const now = storeReport(input, f.splitStoreId);
    expect(now.compensation).toEqual(was.compensation);
    expect(now.customerRefundsDue!.items.map((x) => [x.tradeNo, x.refunded])).toEqual([
      ["q_split", true],
    ]);
  });

  it("varan kom ut (DISPENSED): orderna räknas igen och raden försvinner", async () => {
    const was = storeReport(await load("butik"), f.t.storeId);
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.vndy_transactions set vndy_status = 'DISPENSED'
            where organization_id = ${f.t.orgId} and trade_no = 'q_disp'`,
      ),
    );
    const input = await load("butik");
    expect(ids(input).has(f.orders.q_disp![0]!)).toBe(true);
    const now = storeReport(input, f.t.storeId);
    expect(now.customerRefundsDue).toBeUndefined();
    expect(now.sales.orders).toBe(was.sales.orders + 1);
    expect(now.compensation.totalOre).toBeGreaterThan(was.compensation.totalOre);
    expect((await settlements()).prov.statement.customerRefundsDueOre).toBeUndefined();
  });
});

describe("vilka köp som hålls utanför", () => {
  it("ett vanligt köp som betalas tillbaka i en stängd månad hålls inte utanför", async () => {
    const orders = await asPostgres(async (tx) => {
      const ids = await insertPurchase(tx, {
        ...f.purchaseA,
        tradeNo: "q_sale",
        at: "2025-03-19T10:00:00Z",
        packs: 1,
        status: "COMPLETED",
      });
      await tx.execute(
        sql`update public.vndy_transactions
            set vndy_status = 'REFUNDED', outcome = 'refunded', refunded_at = now(),
                refund_open = true
            where organization_id = ${f.t.orgId} and trade_no = 'q_sale'`,
      );
      return ids;
    });
    const input = await load("butik");
    expect(ids(input).has(orders[0]!)).toBe(true);
    expect(input.sources.customerRefundsDue?.map((d) => d.tradeNo)).not.toContain("q_sale");
  });

  it("needs_refund_at: sätts vid NEEDS_REFUND, står kvar vid återbetalning, nollas när varan kom ut", async () => {
    const at = (tradeNo: string) =>
      asPostgres(async (tx) => {
        const r = await one<{ at: string | null }>(
          tx,
          sql`select needs_refund_at::text as at from public.vndy_transactions
              where organization_id = ${f.t.orgId} and trade_no = ${tradeNo}`,
        );
        return r.at;
      });
    expect(await at("q_sale")).toBeNull();
    expect(await at("q_split")).not.toBeNull(); // återbetalt (REFUNDED) i ett tidigare test
    expect(await at("q_disp")).toBeNull(); // DISPENSED i ett tidigare test
  });

  it("ett köp med order på två affärsdagar är en rad", async () => {
    const orders = await asPostgres((tx) =>
      insertPurchase(tx, {
        ...f.purchaseA,
        tradeNo: "q_two",
        at: "2025-03-20T22:59:00Z",
        packAt: ["2025-03-20T22:59:00Z", "2025-03-20T23:01:00Z"],
        packs: 2,
      }),
    );
    const input = await load("butik");
    for (const id of orders) expect(ids(input).has(id)).toBe(false);
    const two = input.sources.customerRefundsDue?.filter((d) => d.tradeNo === "q_two") ?? [];
    expect(two.map((d) => [d.businessDate, d.packs, d.amountOre])).toEqual([
      ["2025-03-20", 2, 15_800],
    ]);
  });
});
