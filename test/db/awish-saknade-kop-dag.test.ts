/**
 * Saknade köp från saldot: dagen då Awish slutade registrera köp (4 december), med tre
 * automater mot låtsas-Awish. Kortläsaren drog 15 köp (1 911 kr), Awish har 8 (843 kr, sista
 * ordern 54490 kl. 14:50 svensk tid). Facken sjönk ändå för de 7 köp som Awish saknar
 * (1 068 kr), ett av dem (Phantasmal Flames i BL-001) efter en påfyllning i appen som skickats
 * till Awish.
 *
 * - Synken skapar 7 preliminära order värda 1 068 kr, och saldot blir exakt Awish.
 * - Awishs 7 riktiga order kommer sent: varje preliminär order ersätts, dagen räknar
 *   fortfarande 1 911 kr, saldot är Awish och ingenting dras ur lagret som en påfyllning.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import { createAwishClient } from "../../src/server/awish/grpc-client";
import { saveAwishCredentialsFor } from "../../src/server/awish/manage";
import { syncAwishSource } from "../../src/server/awish/sync";
import {
  fakeOrder,
  startFakeAwish,
  type FakeAwish,
} from "../../src/server/awish/testing/fake-server";
import type { Viewer } from "../../src/server/data/core/loaders";

import { asPostgres, asUser, createOrg, createUser, db, one, rows, type TestUser } from "./helpers";

vi.mock("server-only", () => ({}));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** Awish-tid (källans tidszon, Asia/Shanghai) för en UTC-tid. */
function awishTime(utc: string): string {
  return new Date(Date.parse(utc) + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

const PRICE: Record<string, string> = {
  "Surging Sparks": "129.00",
  "Phantasmal Flames": "129.00",
  "Prismatic Evolution": "224.00",
  Kortfickor: "11.00",
  "Mystery Pack": "199.00",
};

/** Awish-automat → automatkod. */
const MACHINES: Record<string, string> = { "1": "BL-001", "2": "BL-002", "4": "BL-004" };

describe("4 december: Awish saknar 7 av 15 köp", () => {
  let fake: FakeAwish;
  let owner: TestUser;
  let orgId: string;
  let sourceId: string;
  let now = new Date("2026-12-04T08:00:00Z");
  const machineIds: Record<string, string> = {};
  let nextId = 54483;

  const run = async () => {
    const connect = (creds: { appId: string; appSecret: string; appKey: string }) =>
      createAwishClient(creds, { address: fake.address, tls: false, sleep: async () => {} });
    const r = await syncAwishSource(
      { db: db(), connect, now: () => now },
      { dataSourceId: sourceId, trigger: "manual" },
    );
    expect(r.ok, r.message ?? "").toBe(true);
    return r;
  };
  const slot = (machine: string, good: string) =>
    fake.state.products[machine]!.find((p) => p.good === good)!;
  /** Ett köp i automaten: facket sjunker, och Awish registrerar ordern bara om `awish`. */
  const sell = (machine: string, good: string, at: string, awish: boolean) => {
    slot(machine, good).current -= 1;
    if (!awish) return;
    fake.state.orders.push(
      fakeOrder(nextId++, {
        machineId: machine,
        title: good,
        amount: PRICE[good],
        records: [{ productId: "11", quantity: "1", price: PRICE[good]! }],
        payTime: awishTime(at),
        date: "2026-12-04",
      }),
    );
  };
  /** Saldot per automat och titel jämfört med Awish facken. */
  const mismatches = async () => {
    const levels = await rows<{ code: string; name: string; quantity: number }>(
      db(),
      sql`select m.code, t.name, sl.quantity from public.stock_levels sl
          join public.stock_locations loc on loc.id = sl.location_id
          join public.machines m on m.id = loc.machine_id
          join public.titles t on t.id = sl.title_id
          where sl.organization_id = ${orgId}::uuid`,
    );
    const out: string[] = [];
    for (const [awishId, code] of Object.entries(MACHINES)) {
      for (const p of fake.state.products[awishId]!) {
        const ours = levels.find((l) => l.code === code && l.name === p.good)?.quantity;
        if (ours !== p.current) out.push(`${code} ${p.good}: ${ours} ≠ Awish ${p.current}`);
      }
    }
    return out;
  };
  const day = () =>
    one<{ n: number; kr: number; gaps: number; gap_kr: number; replaced: number }>(
      db(),
      sql`select count(*) filter (where o.test_purchase_at is null)::int as n,
                 (coalesce(sum(o.amount_ore) filter (where o.test_purchase_at is null), 0) / 100)::int as kr,
                 count(*) filter (where o.stock_gap_from is not null)::int as gaps,
                 (coalesce(sum(o.amount_ore) filter (where o.stock_gap_from is not null), 0) / 100)::int as gap_kr,
                 count(*) filter (where o.replaced_by_order_id is not null)::int as replaced
          from public.orders o
          where o.organization_id = ${orgId}::uuid and o.business_date = '2026-12-04'`,
    );
  const warehouse = () =>
    rows<{ name: string; quantity: number }>(
      db(),
      sql`select t.name, sl.quantity from public.stock_levels sl
          join public.stock_locations loc on loc.id = sl.location_id
          join public.titles t on t.id = sl.title_id
          where sl.organization_id = ${orgId}::uuid and loc.kind = 'warehouse'
          order by t.name`,
    );

  beforeAll(async () => {
    fake = await startFakeAwish({
      machines: [
        { id: "1", name: "Butik 1", machine_no: "1632711x" },
        { id: "2", name: "Butik 2", machine_no: "1632712x" },
        { id: "4", name: "Butik 4", machine_no: "1632714x" },
      ],
      orders: [],
      products: {
        "1": [
          { channel: "A1", good: "Surging Sparks", current: 6, capacity: 8, price: "129.00" },
          { channel: "A2", good: "Phantasmal Flames", current: 3, capacity: 10, price: "129.00" },
        ],
        "2": [
          { channel: "B1", good: "Prismatic Evolution", current: 5, capacity: 8, price: "224.00" },
          { channel: "B2", good: "Surging Sparks", current: 6, capacity: 8, price: "129.00" },
          { channel: "B3", good: "Kortfickor", current: 10, capacity: 20, price: "11.00" },
        ],
        "4": [{ channel: "C1", good: "Mystery Pack", current: 4, capacity: 6, price: "199.00" }],
      },
    });
    owner = await createUser();
    orgId = await createOrg(owner);
    for (const [awishId, code] of Object.entries(MACHINES)) {
      const [m] = await asUser(owner, (tx) =>
        tx
          .insert(s.machines)
          .values({ organizationId: orgId, code, name: code, activeFrom: "2026-10-01" })
          .returning(),
      );
      machineIds[awishId] = m!.id;
    }
    ({ dataSourceId: sourceId } = await saveAwishCredentialsFor(await viewerFor(owner, orgId), {
      appId: fake.state.appId,
      appSecret: fake.state.appSecret,
      appKey: fake.state.appKey,
    }));
    await run();
    for (const [awishId, machineId] of Object.entries(machineIds)) {
      await db().execute(
        sql`update public.source_machines set machine_id = ${machineId}::uuid
            where data_source_id = ${sourceId}::uuid and external_id = ${awishId}`,
      );
    }
    // Första läsningen av facken (inventering), sedan lager i centrallagret.
    now = new Date("2026-12-04T08:05:00Z");
    await run();
    await asPostgres((tx) =>
      tx.execute(sql`
        insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by)
        select ${orgId}::uuid, w.id, t.id, 'count', 50, '2026-12-04T08:06:00Z'::timestamptz, null
        from public.stock_locations w
        cross join public.titles t
        where w.organization_id = ${orgId}::uuid and w.is_central
          and t.organization_id = ${orgId}::uuid`),
    );
  });
  afterAll(async () => {
    await fake.stop();
  });

  it("Awishs 8 order till 54490 (843 kr): saldot är Awish, inga saknade köp", async () => {
    sell("1", "Surging Sparks", "2026-12-04T09:10:00Z", true);
    sell("2", "Kortfickor", "2026-12-04T09:40:00Z", true);
    sell("4", "Mystery Pack", "2026-12-04T10:15:00Z", true);
    sell("2", "Kortfickor", "2026-12-04T11:00:00Z", true);
    sell("1", "Phantasmal Flames", "2026-12-04T11:30:00Z", true);
    sell("2", "Prismatic Evolution", "2026-12-04T12:20:00Z", true);
    sell("2", "Kortfickor", "2026-12-04T13:05:00Z", true);
    sell("2", "Surging Sparks", "2026-12-04T13:50:00Z", true);
    expect(nextId - 1).toBe(54490);
    now = new Date("2026-12-04T13:51:00Z");
    const r = await run();
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await day()).toEqual({ n: 8, kr: 843, gaps: 0, gap_kr: 0, replaced: 0 });
    expect(await mismatches()).toEqual([]);
  });

  it("facken sjunker utan order: 7 preliminära order (1 068 kr) och saldot är Awish", async () => {
    const before = await warehouse();
    sell("4", "Mystery Pack", "2026-12-04T14:02:00Z", false);
    now = new Date("2026-12-04T14:05:00Z");
    await run();
    sell("1", "Surging Sparks", "2026-12-04T14:15:00Z", false);
    now = new Date("2026-12-04T14:20:00Z");
    await run();
    expect(await mismatches()).toEqual([]);

    // 15:00: påfyllning i appen av Phantasmal Flames (+5 ur centrallagret), skickad till
    // Awish (facket får +5, sändningen loggas). 15:05 säljs ett pack som Awish saknar.
    const pf = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${orgId}::uuid and name = 'Phantasmal Flames'`,
    );
    await asUser(owner, (tx) =>
      tx.execute(
        sql`select * from public.register_refill_once(${orgId}::uuid, ${randomUUID()}::uuid,
              ${machineIds["1"]!}::uuid, ${pf.id}::uuid, 5, true,
              '2026-12-04T15:00:00Z'::timestamptz, null, null)`,
      ),
    );
    slot("1", "Phantasmal Flames").current += 5;
    await db().execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
      values (${orgId}::uuid, 'awish_push', ${machineIds["1"]!}::uuid, 1,
              '2026-12-04T15:00:30Z'::timestamptz)`);
    const warehouseAfterRefill = await warehouse();
    sell("1", "Phantasmal Flames", "2026-12-04T15:05:00Z", false);
    sell("1", "Surging Sparks", "2026-12-04T15:07:00Z", false);
    now = new Date("2026-12-04T15:10:00Z");
    await run();
    sell("2", "Prismatic Evolution", "2026-12-04T15:30:00Z", false);
    sell("2", "Surging Sparks", "2026-12-04T15:31:00Z", false);
    sell("2", "Surging Sparks", "2026-12-04T15:32:00Z", false);
    now = new Date("2026-12-04T15:35:00Z");
    await run();

    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 0 });
    expect(await mismatches()).toEqual([]);
    // Bara påfyllningen i appen drogs ur lagret, ingen "påfyllning enligt Awish".
    expect(before.find((w) => w.name === "Phantasmal Flames")?.quantity).toBe(50);
    expect(await warehouse()).toEqual(warehouseAfterRefill);
    expect(warehouseAfterRefill.find((w) => w.name === "Phantasmal Flames")?.quantity).toBe(45);
  });

  it("Awishs riktiga order kommer sent: alla 7 ersätts, dagen är fortfarande 1 911 kr", async () => {
    const before = await warehouse();
    const late = [
      ["4", "Mystery Pack", "2026-12-04T14:02:00Z"],
      ["1", "Surging Sparks", "2026-12-04T14:15:00Z"],
      ["1", "Phantasmal Flames", "2026-12-04T15:05:00Z"],
      ["1", "Surging Sparks", "2026-12-04T15:07:00Z"],
      ["2", "Prismatic Evolution", "2026-12-04T15:30:00Z"],
      ["2", "Surging Sparks", "2026-12-04T15:31:00Z"],
      ["2", "Surging Sparks", "2026-12-04T15:32:00Z"],
    ] as const;
    for (const [machine, good, at] of late) {
      fake.state.orders.push(
        fakeOrder(nextId++, {
          machineId: machine,
          title: good,
          amount: PRICE[good],
          records: [{ productId: "11", quantity: "1", price: PRICE[good]! }],
          payTime: awishTime(at),
          date: "2026-12-04",
        }),
      );
    }
    now = new Date("2026-12-04T16:00:00Z");
    const r = await run();
    expect(r.summary?.new).toBe(7);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 7 });
    expect(await mismatches()).toEqual([]);
    expect(await warehouse()).toEqual(before);
    // Varje preliminär order har tappat sin försäljningshändelse; varje riktig har en.
    const events = await one<{ gap: number; real: number }>(
      db(),
      sql`select count(*) filter (where o.stock_gap_from is not null)::int as gap,
                 count(*) filter (where o.stock_gap_from is null)::int as real
          from public.stock_events e
          join public.orders o on o.organization_id = e.organization_id and o.id = e.order_id
          where e.organization_id = ${orgId}::uuid and e.kind = 'sale'`,
    );
    expect(events).toEqual({ gap: 0, real: 15 });
    // En läsning till ändrar ingenting.
    now = new Date("2026-12-04T16:05:00Z");
    const again = await run();
    expect(again.stock?.missingSales).toBeUndefined();
    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 7 });
    expect(await mismatches()).toEqual([]);
    expect(await warehouse()).toEqual(before);
  });

  it("påfyllning i appen som inte fick plats i facken (sändningen gick fram): inget köp", async () => {
    // Kortfickor i BL-002: 7 kvar, +15 i appen = 22, men facket rymmer 20. Sändningen fyller
    // facket till 20: Awish är 2 lägre än saldot utan att något sålts.
    const kf = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${orgId}::uuid and name = 'Kortfickor'`,
    );
    await asUser(owner, (tx) =>
      tx.execute(
        sql`select * from public.register_refill_once(${orgId}::uuid, ${randomUUID()}::uuid,
              ${machineIds["2"]!}::uuid, ${kf.id}::uuid, 15, true,
              '2026-12-04T16:06:00Z'::timestamptz, null, null)`,
      ),
    );
    slot("2", "Kortfickor").current = 20;
    await db().execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
      values (${orgId}::uuid, 'awish_push', ${machineIds["2"]!}::uuid, 1,
              '2026-12-04T16:06:30Z'::timestamptz)`);
    now = new Date("2026-12-04T16:10:00Z");
    const r = await run();
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 7 });
    expect(await mismatches()).toEqual([]);
  });

  it("en påfyllning från Fyll på offline (sparad nu, med en tid före förra läsningen) blir inget köp", async () => {
    // Prismatic Evolution i BL-002: +2 gjordes 16:02 men sparas först efter läsningen 16:10, och
    // når aldrig Awish. Saldot blir 2 högre än Awish utan att något sålts.
    const pe = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${orgId}::uuid and name = 'Prismatic Evolution'`,
    );
    await asUser(owner, (tx) =>
      tx.execute(
        sql`select * from public.register_refill_once(${orgId}::uuid, ${randomUUID()}::uuid,
              ${machineIds["2"]!}::uuid, ${pe.id}::uuid, 2, true,
              '2026-12-04T16:02:00Z'::timestamptz, null, null)`,
      ),
    );
    now = new Date("2026-12-04T16:15:00Z");
    const r = await run();
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 7 });
    expect(await mismatches()).toEqual([]);
  });

  it("en sammanslagning av titeln ger ingen ny försäljningshändelse för en ersatt order", async () => {
    const mystery = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${orgId}::uuid and name = 'Mystery Pack'`,
    );
    const [into] = await asUser(owner, (tx) =>
      tx.insert(s.titles).values({ organizationId: orgId, name: "Mystery Pack (ny)" }).returning(),
    );
    const levelsBefore = await rows<{ location_id: string; quantity: number }>(
      db(),
      sql`select location_id::text, sum(quantity)::int as quantity from public.stock_levels
          where organization_id = ${orgId}::uuid and title_id in (${mystery.id}::uuid, ${into!.id}::uuid)
          group by 1 order by 1`,
    );
    await asUser(owner, (tx) =>
      tx.execute(
        sql`select public.merge_titles(${orgId}::uuid, ${mystery.id}::uuid, ${into!.id}::uuid)`,
      ),
    );
    const events = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.stock_events e
          join public.orders o on o.organization_id = e.organization_id and o.id = e.order_id
          where e.organization_id = ${orgId}::uuid and o.replaced_by_order_id is not null`,
    );
    expect(events.n).toBe(0);
    const levelsAfter = await rows<{ location_id: string; quantity: number }>(
      db(),
      sql`select location_id::text, sum(quantity)::int as quantity from public.stock_levels
          where organization_id = ${orgId}::uuid and title_id in (${mystery.id}::uuid, ${into!.id}::uuid)
          group by 1 order by 1`,
    );
    expect(levelsAfter).toEqual(levelsBefore);
    expect(await day()).toEqual({ n: 15, kr: 1911, gaps: 7, gap_kr: 1068, replaced: 7 });
  });
});
