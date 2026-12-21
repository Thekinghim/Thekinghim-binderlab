/**
 * Butikens ersättning följer det betalsystemet levererade (20270119000000_vndy_dagssummor.sql,
 * queryDeliveryDays i src/server/reports/sources.ts, src/reports/undelivered.ts):
 *
 * - köp som inte levererades = min(NR-köpen, max(0, våra order − levererat)) per automat och dag;
 * - provisionsbutiken: provisionen på köpen dras av (steget "Köp som inte levererades");
 * - vinstdelningsbutiken: köpen räknas som återbetalningar i delningen;
 * - en dag utan dagssumma ger inget avdrag men står i underlaget;
 * - bokföringen och delägarrapporten räknar som förut;
 * - avräkningen (det butiken får betalt) är rapportens belopp;
 * - läsaren får samma siffror som ägaren, påfyllaren och en annan organisation nekas.
 *
 * Köpen och dagssummorna skrivs direkt i tabellerna som importen och synken
 * (src/server/vndy/import.ts, sales-report.ts) skriver dem, med påhittade butiker och belopp.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type { Tx } from "@/db/client";
import { buildSnapshot, type SnapshotInput } from "@/server/reports/snapshot";
import { loadSnapshotInput } from "@/server/reports/sources";
import { computeSettlementsTx } from "@/server/settlements/live";
import { buildPortalOverview, portalSources } from "@/server/portal/model";
import {
  queryPortalAgreements,
  queryPortalMachines,
  queryPortalSales,
  queryPortalStores,
  queryPortalUndelivered,
} from "@/server/portal/queries";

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
import { inviteStoreUser, seedPortalTenant, type PortalTenant } from "./portal-fixture";

const MONTH = "2025-03";
const NOW = "2025-04-03T08:00:00.000Z";

interface Setup {
  t: PortalTenant;
  /** Andra butiken: vinstdelning 50 %. */
  splitStoreId: string;
  ownerId: string;
  viewer: TestUser;
  refiller: TestUser;
  orders: Record<string, string[]>;
}

let f: Setup & { sourceId: string; smA: string };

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
    status: string;
    /** Orderns tid (completedAt); standard: köpets tid. */
    orderedAt?: string;
    /** Testköp (test_purchase_at satt). */
    test?: boolean;
    outcome?: "imported" | "refunded";
    paymentMethod?: string;
  },
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= p.packs; i++) {
    const o = await one<{ id: string }>(
      tx,
      sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
            title_id, ordered_at, amount_ore, machine_id, source_machine_id, source_hash)
          values (${p.orgId}, ${p.sourceId}, ${`${p.tradeNo}:1:${i}`}, 'Vara A', ${p.titleId},
            ${p.orderedAt ?? p.at}, 7900, ${p.machineId}, ${p.sourceMachineId},
            ${`h-${p.tradeNo}-${i}`})
          returning id::text as id`,
    );
    if (p.test) {
      await tx.execute(
        sql`update public.orders set test_purchase_at = now()
            where organization_id = ${p.orgId} and id = ${o.id}::uuid`,
      );
    }
    ids.push(o.id);
  }
  const t = await one<{ id: string }>(
    tx,
    sql`insert into public.vndy_transactions (organization_id, data_source_id, trade_no,
          source_machine_id, vndy_status, payment_method, created_at_source, completed_at,
          total_ore, outcome, orders)
        values (${p.orgId}, ${p.sourceId}, ${p.tradeNo}, ${p.sourceMachineId}, ${p.status},
          ${p.paymentMethod ?? "terminal"}, ${p.at}, ${p.orderedAt ?? p.at}, ${7900 * p.packs},
          ${p.outcome ?? "imported"}, ${p.packs})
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
    for (let i = 1; i <= 3; i++) {
      await tx.execute(
        sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
              title_id, ordered_at, amount_ore, machine_id, source_hash)
            values (${org}, ${t.dataSourceId}, ${`B-${i}`}, 'Pokemon 151', ${t.titleId},
              ${`2025-03-0${i}T10:00:00Z`}, 12900, ${machine.id}, ${`hb-${i}`})`,
      );
    }
    const owner = await one<{ id: string }>(
      tx,
      sql`insert into public.store_owners (organization_id, legal_name, org_number)
          values (${org}, 'Exempelkiosker AB', '559900-0001') returning id::text as id`,
    );
    await tx.execute(
      sql`update public.stores set owner_id = ${owner.id}::uuid
          where organization_id = ${org} and id in (${t.storeId}::uuid, ${store.id}::uuid)`,
    );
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
      // 15 mars, provisionsbutiken: ett köp levererat, ett (två pack) ska betalas tillbaka.
      p_ok: await insertPurchase(tx, {
        ...a,
        tradeNo: "p_ok",
        at: "2025-03-15T10:00:00Z",
        packs: 1,
        status: "DISPENSED",
      }),
      p_nr: await insertPurchase(tx, {
        ...a,
        tradeNo: "p_nr",
        at: "2025-03-15T11:00:00Z",
        packs: 2,
        status: "NEEDS_REFUND",
      }),
      // 18 mars: NEEDS_REFUND men ingen dagssumma (rapporten saknas för dagen).
      p_missing: await insertPurchase(tx, {
        ...a,
        tradeNo: "p_missing",
        at: "2025-03-18T10:00:00Z",
        packs: 1,
        status: "NEEDS_REFUND",
      }),
      // 16 mars, vinstdelningsbutiken: två pack som inte levererades.
      s_nr: await insertPurchase(tx, {
        ...b,
        tradeNo: "s_nr",
        at: "2025-03-16T10:00:00Z",
        packs: 2,
        status: "NEEDS_REFUND",
      }),
      // 17 mars: NEEDS_REFUND men betalsystemet räknar det som levererat (inget avdrag).
      s_delivered: await insertPurchase(tx, {
        ...b,
        tradeNo: "s_delivered",
        at: "2025-03-17T10:00:00Z",
        packs: 1,
        status: "NEEDS_REFUND",
      }),
    };
    const day = (smId: string, d: string, delivered: number, owed: number) =>
      tx.execute(
        sql`insert into public.vndy_daily_totals (organization_id, data_source_id,
              source_machine_id, day, sales, delivered_ore, owed_ore, voided_ore)
            values (${org}, ${source.id}::uuid, ${smId}::uuid, ${d}::date, 1, ${delivered},
              ${owed}, 0)`,
      );
    await day(smA, "2025-03-15", 7900, 15_800);
    await day(smA, "2025-03-20", 0, 0);
    await day(smB, "2025-03-16", 0, 15_800);
    await day(smB, "2025-03-17", 7900, 0);
    return { splitStoreId: store.id, ownerId: owner.id, orders, sourceId: source.id, smA };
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
): Promise<SnapshotInput> {
  const args = {
    organizationId: f.t.orgId,
    type,
    month: MONTH,
    storeId: null,
    ownerId: type === "samlad" ? f.ownerId : null,
    now: NOW,
  } as const;
  return as
    ? asUser(as, (tx) => loadSnapshotInput(tx, args))
    : asPostgres((tx) => loadSnapshotInput(tx, args));
}

function storeReport(input: SnapshotInput, storeId: string) {
  const snap = buildSnapshot({ ...input, storeId });
  if (snap.type !== "butik") throw new Error("fel typ");
  return snap.report;
}

/** Samma underlag utan dagssummorna: hur det räknades förut. */
function without(input: SnapshotInput): SnapshotInput {
  return { ...input, sources: { ...input.sources, deliveryDays: undefined } };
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

describe("ersättningen följer det som levererades", () => {
  it("underlaget: dagssumman mot våra order per automat och dag", async () => {
    const input = await load("butik");
    const days = (input.sources.deliveryDays ?? []).map((d) => [
      d.machineId === f.t.machineId ? "A" : "B",
      d.date,
      d.deliveredOre,
      d.needsRefundOre,
      d.countedOre,
    ]);
    expect(days).toEqual(
      expect.arrayContaining([
        ["A", "2025-03-15", 7900, 15_800, 23_700],
        ["A", "2025-03-18", null, 7900, 7900],
        ["A", "2025-03-20", 0, 0, 0],
        ["B", "2025-03-16", 0, 15_800, 15_800],
        ["B", "2025-03-17", 7900, 7900, 7900],
      ]),
    );
    expect(days).toHaveLength(5);
    // Orderna finns kvar i försäljningen (de dras av som en egen rad).
    const have = new Set(input.sources.orders.map((o) => o.id));
    for (const id of [...f.orders.p_nr!, ...f.orders.s_nr!]) expect(have.has(id)).toBe(true);
  });

  it("provisionsbutiken: provisionen på köpen som inte levererades dras av", async () => {
    const input = await load("butik");
    const now = storeReport(input, f.t.storeId);
    const was = storeReport(without(input), f.t.storeId);
    expect(now.sales).toEqual(was.sales);
    const u = now.compensation.undelivered!;
    expect(u).toMatchObject({ amountOre: 15_800, owedOre: 15_800, missingDays: ["2025-03-18"] });
    const step = now.compensation.steps.find((s) => s.kind === "undelivered")!;
    expect(step.label).toBe("Köp som inte levererades");
    expect(step.amountOre).toBeLessThan(0);
    // 20 % av beloppet exkl. moms (organisationens momssats).
    const vatBp = input.sources.settings.vatRateBp;
    const net = 15_800 - Math.round((15_800 * vatBp) / (10_000 + vatBp));
    expect(step.amountOre).toBe(-Math.round(net * 0.2));
    expect(now.compensation.totalOre).toBe(was.compensation.totalOre + step.amountOre);
    expect(u.commissionOre).toBe(-step.amountOre);
    expect(JSON.stringify(now)).not.toMatch(/vndy/i);
  });

  it("vinstdelningsbutiken: köpen räknas som återbetalningar i delningen", async () => {
    const input = await load("butik");
    const now = storeReport(input, f.splitStoreId);
    const was = storeReport(without(input), f.splitStoreId);
    expect(now.sales).toEqual(was.sales);
    expect(now.compensation.splits.reduce((n, s) => n + (s.undeliveredOre ?? 0), 0)).toBe(15_800);
    expect(now.compensation.undelivered).toMatchObject({
      amountOre: 15_800,
      owedOre: 15_800,
      missingDays: [],
    });
    expect(now.compensation.totalOre).toBeLessThan(was.compensation.totalOre);
    expect(JSON.stringify(now)).not.toMatch(/vndy/i);
  });

  it("bokföringen och delägarrapporten räknar som förut", async () => {
    for (const type of ["bokforing", "delagare"] as const) {
      const input = await load(type);
      expect(input.sources.deliveryDays).toBeUndefined();
      const have = new Set(input.sources.orders.map((o) => o.id));
      for (const id of [...f.orders.p_nr!, ...f.orders.s_nr!]) expect(have.has(id)).toBe(true);
    }
  });

  it("avräkningen är rapportens belopp, med en rad om köpen", async () => {
    const input = await load("butik");
    const live = await settlements();
    const prov = storeReport(input, f.t.storeId);
    const split = storeReport(input, f.splitStoreId);
    expect(live.prov.amountOre).toBe(prov.compensation.totalOre);
    expect(live.split.amountOre).toBe(split.compensation.totalOre);
    expect(live.prov.statement).toMatchObject({
      undeliveredOre: 15_800,
      undeliveredOwedOre: 15_800,
    });
    expect(live.split.statement).toMatchObject({
      undeliveredOre: 15_800,
      undeliveredOwedOre: 15_800,
    });
    // Det köpen drog från beloppet (den dagliga kontrollen lägger tillbaka det).
    expect(live.prov.undeliveredEffectOre).toBe(
      storeReport(without(input), f.t.storeId).compensation.totalOre - prov.compensation.totalOre,
    );
    expect(live.split.undeliveredEffectOre).toBeGreaterThan(0);
  });

  it("den samlade rapporten summerar butikerna", async () => {
    const snap = buildSnapshot(await load("samlad"));
    if (snap.type !== "samlad") throw new Error("fel typ");
    expect(snap.report.undelivered).toEqual({ amountOre: 31_600, owedOre: 31_600 });
  });

  it("läsaren och systemet får samma siffror som ägaren; påfyllaren och andra nekas", async () => {
    const owner = await load("butik");
    for (const as of [f.viewer, null]) {
      const other = await load("butik", as);
      expect(other.sources.deliveryDays).toEqual(owner.sources.deliveryDays);
    }
    expect((await settlements(f.viewer)).prov.amountOre).toBe((await settlements()).prov.amountOre);
    const service = await asServiceRole((tx) =>
      rows(
        tx,
        sql`select day from private.report_vndy_delivery_days(${f.t.orgId}::uuid,
              '2025-03-01'::date, '2025-03-31'::date)`,
      ),
    );
    expect(service).toHaveLength(5);

    const outsider = await createUser();
    await createOrg(outsider, "Annan organisation");
    for (const u of [f.refiller, outsider]) {
      const out = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select * from private.report_vndy_delivery_days(${f.t.orgId}::uuid,
                  '2025-03-01'::date, '2025-03-31'::date)`,
          ),
        ),
      );
      expect(out.ok ? "ok" : out.code).toBe("42501");
    }
  });
});

describe("testköp, Vndys dag och butiksportalen", () => {
  // Maj 2025 på provisionsbutikens automat (A), skilt från mars ovan.
  const MAY = "2025-05";
  let mayOrders: Record<string, string[]>;

  beforeAll(async () => {
    mayOrders = await asPostgres(async (tx) => {
      const a = {
        orgId: f.t.orgId,
        sourceId: f.sourceId,
        titleId: f.t.titleId,
        sourceMachineId: f.smA,
        machineId: f.t.machineId,
      };
      const out: Record<string, string[]> = {
        // 5 maj: personalens testköp (markerat för hand, levererat och betalt) och ett köp
        // som inte levererades. Vndy levererade testköpet: 79 kr.
        staff: await insertPurchase(tx, {
          ...a,
          tradeNo: "m_staff",
          at: "2025-05-05T08:00:00Z",
          packs: 1,
          status: "DISPENSED",
          test: true,
        }),
        nr5: await insertPurchase(tx, {
          ...a,
          tradeNo: "m_nr5",
          at: "2025-05-05T09:00:00Z",
          packs: 1,
          status: "NEEDS_REFUND",
        }),
        // Återbetalt (orderna blev testköp) och "simulated": Vndy räknar dem inte.
        refunded: await insertPurchase(tx, {
          ...a,
          tradeNo: "m_refunded",
          at: "2025-05-05T10:00:00Z",
          packs: 1,
          status: "REFUNDED",
          test: true,
          outcome: "refunded",
        }),
        simulated: await insertPurchase(tx, {
          ...a,
          tradeNo: "m_simulated",
          at: "2025-05-05T11:00:00Z",
          packs: 1,
          status: "DISPENSED",
          test: true,
          paymentMethod: "simulated",
        }),
        // 10 maj 23:30 i Stockholm, klart 00:10 den 11 maj: Vndys dag är den 10 maj.
        late: await insertPurchase(tx, {
          ...a,
          tradeNo: "m_late",
          at: "2025-05-10T21:30:00Z",
          orderedAt: "2025-05-10T22:10:00Z",
          packs: 1,
          status: "NEEDS_REFUND",
        }),
      };
      const day = (d: string, delivered: number, owed: number) =>
        tx.execute(
          sql`insert into public.vndy_daily_totals (organization_id, data_source_id,
                source_machine_id, day, sales, delivered_ore, owed_ore, voided_ore)
              values (${f.t.orgId}, ${f.sourceId}::uuid, ${f.smA}::uuid, ${d}::date, 1,
                ${delivered}, ${owed}, 0)`,
        );
      await day("2025-05-05", 7900, 7900);
      await day("2025-05-10", 0, 7900);
      // Den 11 maj levererades inget och inget var skuld.
      await day("2025-05-11", 0, 0);
      return out;
    });
  });

  async function loadMay(as: TestUser = f.t.owner): Promise<SnapshotInput> {
    return asUser(as, (tx) =>
      loadSnapshotInput(tx, {
        organizationId: f.t.orgId,
        type: "butik",
        month: MAY,
        storeId: null,
        ownerId: null,
        now: "2025-06-03T08:00:00.000Z",
      }),
    );
  }

  it("ett testköp och ett köp som inte levererades samma dag: butiken får inte betalt för köpet", async () => {
    const input = await loadMay();
    const d5 = input.sources.deliveryDays!.find((d) => d.date === "2025-05-05")!;
    // Testköpet räknas mot dagssumman (Vndy levererade det), det återbetalda och
    // "simulated" inte. NEEDS_REFUND-orderna är aldrig testköp.
    expect(d5).toMatchObject({ deliveredOre: 7900, needsRefundOre: 7900, countedOre: 15_800 });
    expect(d5.needsRefundOrderIds).toEqual(mayOrders.nr5);
    const r = storeReport(input, f.t.storeId);
    // 5 maj: 79 kr, 10 maj: 79 kr.
    expect(r.compensation.undelivered).toMatchObject({ amountOre: 15_800, missingDays: [] });
  });

  it("dagen är Vndys dag (köpets tid), inte orderns affärsdag", async () => {
    const input = await loadMay();
    const byDay = new Map(input.sources.deliveryDays!.map((d) => [d.date, d]));
    expect(byDay.get("2025-05-10")).toMatchObject({ needsRefundOre: 7900, countedOre: 7900 });
    expect(byDay.get("2025-05-10")!.needsRefundOrderIds).toEqual(mayOrders.late);
    // Den 11 maj (orderns affärsdag) har inga köp: det levererade köpet dras inte där.
    expect(byDay.get("2025-05-11")).toMatchObject({ needsRefundOre: 0, countedOre: 0 });
  });

  it("butiksportalen drar samma avdrag som rapporten och avräkningen", async () => {
    const storeUser = await inviteStoreUser(f.t.owner, f.t.orgId, f.t.storeId);
    const period = { start: "2025-05-01", end: "2025-05-31" } as const;
    const undelivered = await asUser(storeUser, (tx) =>
      queryPortalUndelivered(tx, f.t.storeId, period),
    );
    expect(undelivered).toEqual([
      { machineId: f.t.machineId, date: "2025-05-05", amountOre: 7900, owedOre: 7900 },
      { machineId: f.t.machineId, date: "2025-05-10", amountOre: 7900, owedOre: 7900 },
    ]);
    // Portalens rapport räknad som i load.ts: samma ersättning som butiksrapporten.
    const { sales, agreements, machines, store } = await asUser(storeUser, async (tx) => ({
      sales: await queryPortalSales(tx, f.t.storeId, period),
      agreements: await queryPortalAgreements(tx, f.t.storeId),
      machines: await queryPortalMachines(tx, f.t.storeId),
      store: (await queryPortalStores(tx)).find((x) => x.storeId === f.t.storeId)!,
    }));
    const portal = buildPortalOverview(
      portalSources(store, sales, agreements, machines, undelivered),
      f.t.storeId,
      MAY,
      MAY,
      "2025-06-03",
    );
    const report = storeReport(await loadMay(), f.t.storeId);
    expect(portal.report.compensation.commissionOre).toBe(report.compensation.commissionOre);
    expect(portal.report.compensation.undelivered!.amountOre).toBe(15_800);
    // Inga köp eller order lämnas ut, och andra butiker nekas.
    expect(Object.keys(undelivered[0]!).sort()).toEqual(
      ["amountOre", "date", "machineId", "owedOre"].sort(),
    );
    const other = await asUser(storeUser, (tx) =>
      attempt(tx, (sp) =>
        rows(
          sp,
          sql`select * from public.portal_undelivered(${f.splitStoreId}::uuid,
                '2025-05-01'::date, '2025-05-31'::date)`,
        ),
      ),
    );
    expect(other.ok).toBe(false);
    // Råfunktionen kan ingen roll anropa.
    for (const u of [storeUser, f.t.owner]) {
      const raw = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          rows(
            sp,
            sql`select * from private.vndy_delivery_days_raw(${f.t.orgId}::uuid,
                  '2025-05-01'::date, '2025-05-31'::date)`,
          ),
        ),
      );
      expect(raw.ok ? "ok" : raw.code).toBe("42501");
    }
  });
});
