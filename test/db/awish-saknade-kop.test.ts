/**
 * Saknade köp från saldot (src/server/awish/stock-gap.ts, stock.ts,
 * 20270104000100_saknade_kop.sql) mot testdatabasen och låtsas-Awish:
 *
 * - Awish saldo sjunker utan order: en preliminär order per pack (datakällan "Saknade köp
 *   (från saldot)", kort, priset i automaten), saldot blir exakt Awish utan inventering,
 *   och ingen påfyllning dras ur lagret; en omkörning skapar inget nytt,
 * - första läsningen, en borttagen vara, en för stor minskning, ett produktbyte och en
 *   väntande sändning skapar inga order,
 * - Awishs riktiga order som kommer senare ersätter den preliminära: räknas en gång (intäkt,
 *   assistentens vyer), packet dras en gång, och ersättningen kan inte ångras,
 * - stängd månad: den preliminära ordern står kvar, den sena riktiga räknas inte,
 * - demo: aldrig,
 * - RLS: påfyllare och butik ser inga nya rader; klienter kan inte skapa eller ersätta.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import { createAwishClient } from "../../src/server/awish/grpc-client";
import { saveAwishCredentialsFor } from "../../src/server/awish/manage";
import { STOCK_GAP_SOURCE_NAME } from "../../src/server/awish/stock-gap";
import { syncAwishSource } from "../../src/server/awish/sync";
import {
  fakeOrder,
  startFakeAwish,
  type FakeAwish,
  type FakeProduct,
} from "../../src/server/awish/testing/fake-server";
import type { Viewer } from "../../src/server/data/core/loaders";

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
import { newKioskKey } from "./kiosk-fixture";
import { inviteStoreUser } from "./portal-fixture";

vi.mock("server-only", () => ({}));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** Awish-tid (källans tidszon, Asia/Shanghai) för en UTC-tid. */
function awishTime(utc: Date): string {
  return new Date(utc.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

interface Setup {
  fake: FakeAwish;
  owner: TestUser;
  orgId: string;
  sourceId: string;
  machineId: string;
  locationId: string;
  now: Date;
  run: () => ReturnType<typeof syncAwishSource>;
  levels: () => Promise<Record<string, number>>;
  gapOrders: () => Promise<
    Array<{
      id: string;
      title: string;
      amount_ore: number;
      payment_method: string;
      ordered_at: Date;
      stock_gap_from: Date;
      replaced: boolean;
      test: boolean;
      sale_events: number;
    }>
  >;
  awishCounts: (title: string) => Promise<number>;
}

const PRODUCTS = (): FakeProduct[] => [
  { channel: "A1", good: "Surging Sparks", current: 5, capacity: 8, price: "79.00" },
  { channel: "A2", good: "Prismatic Evolution", current: 4, capacity: 8, price: "129.00" },
  { channel: "A3", good: "Fusion Strike", current: 20, capacity: 20, price: "59.00" },
];

async function setup(code: string, start: Date, opts: { demo?: boolean } = {}): Promise<Setup> {
  const fake = await startFakeAwish({
    machines: [{ id: "2", name: "Butiken", machine_no: "163271xx" }],
    orders: [],
    products: { "2": PRODUCTS() },
  });
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code: code, name: "Butiken", activeFrom: "2026-10-01" })
      .returning(),
  );
  const machineId = machine!.id;
  const locationId = (
    await one<{ id: string }>(
      db(),
      sql`select id from public.stock_locations where machine_id = ${machineId}::uuid`,
    )
  ).id;
  const { dataSourceId: sourceId } = await saveAwishCredentialsFor(await viewerFor(owner, orgId), {
    appId: fake.state.appId,
    appSecret: fake.state.appSecret,
    appKey: fake.state.appKey,
  });
  const connect = (creds: { appId: string; appSecret: string; appKey: string }) =>
    createAwishClient(creds, { address: fake.address, tls: false, sleep: async () => {} });
  const st: Setup = {
    fake,
    owner,
    orgId,
    sourceId,
    machineId,
    locationId,
    now: start,
    run: () =>
      syncAwishSource(
        { db: db(), connect, now: () => st.now },
        { dataSourceId: sourceId, trigger: "manual" },
      ),
    levels: async () =>
      Object.fromEntries(
        (
          await rows<{ name: string; quantity: number }>(
            db(),
            sql`select t.name, sl.quantity from public.stock_levels sl
                join public.titles t on t.id = sl.title_id
                where sl.location_id = ${locationId}::uuid order by t.name`,
          )
        ).map((r) => [r.name, r.quantity]),
      ),
    gapOrders: () =>
      rows(
        db(),
        sql`select o.id, t.name as title, o.amount_ore::int as amount_ore, o.payment_method,
                   o.ordered_at, o.stock_gap_from,
                   (o.replaced_by_order_id is not null) as replaced,
                   (o.test_purchase_at is not null) as test,
                   (select count(*)::int from public.stock_events e
                     where e.organization_id = o.organization_id and e.order_id = o.id) as sale_events
            from public.orders o
            join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
            join public.titles t on t.id = o.title_id
            where o.organization_id = ${orgId}::uuid and ds.provider = 'awish_stock_gap'
            order by o.ordered_at, o.external_id`,
      ),
    awishCounts: async (title: string) =>
      (
        await one<{ n: number }>(
          db(),
          sql`select count(*)::int as n from public.stock_events e
              join public.titles t on t.id = e.title_id
              where e.location_id = ${locationId}::uuid and e.kind = 'count'
                and e.source = 'awish' and t.name = ${title}`,
        )
      ).n,
  };
  // Första synken hämtar Awish automater (källautomaten "2"), som sedan kopplas.
  const first = await st.run();
  if (!first.ok) throw new Error(first.message ?? "Synken misslyckades.");
  await db().execute(
    sql`update public.source_machines set machine_id = ${machineId}::uuid
        where data_source_id = ${sourceId}::uuid and external_id = '2'`,
  );
  // En demo kan inte spara Awish-inloggning: organisationen blir demo efteråt.
  if (opts.demo) {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
  }
  return st;
}

const slot = (st: Setup, channel: string) =>
  st.fake.state.products["2"]!.find((p) => p.channel === channel)!;

describe("saknade köp från saldot", () => {
  let st: Setup;
  let firstReadAt: Date;
  let gapReadAt: Date;

  beforeAll(async () => {
    st = await setup("BL-001", new Date("2026-11-20T10:00:00Z"));
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("första läsningen skapar inga order", async () => {
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock).toMatchObject({ read: 1, counts: 3 });
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toEqual([]);
    expect(await st.levels()).toEqual({
      "Fusion Strike": 20,
      "Prismatic Evolution": 4,
      "Surging Sparks": 5,
    });
    firstReadAt = st.now;
  });

  it("minskning utan order: en preliminär order per pack, saldot blir Awish utan inventering", async () => {
    slot(st, "A1").current = 3;
    st.now = new Date("2026-11-20T10:05:00Z");
    gapReadAt = st.now;
    const countsBefore = await st.awishCounts("Surging Sparks");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock).toMatchObject({ read: 1, counts: 0, warehouseOut: 0, missingSales: 2 });

    const gaps = await st.gapOrders();
    expect(gaps).toHaveLength(2);
    for (const g of gaps) {
      expect(g).toMatchObject({
        title: "Surging Sparks",
        amount_ore: 7_900,
        payment_method: "Card",
        replaced: false,
        test: false,
        sale_events: 1,
      });
      expect(new Date(g.ordered_at).toISOString()).toBe(gapReadAt.toISOString());
      expect(new Date(g.stock_gap_from).toISOString()).toBe(firstReadAt.toISOString());
    }
    // Saldot är exakt Awish, utan en ny inventering för titeln.
    expect((await st.levels())["Surging Sparks"]).toBe(3);
    expect(await st.awishCounts("Surging Sparks")).toBe(countsBefore);
    // Inget uttag ur lagret (ingen "påfyllning").
    const adjustments = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.stock_events
          where organization_id = ${st.orgId}::uuid and kind = 'adjustment'`,
    );
    expect(adjustments.n).toBe(0);

    const source = await one<{ name: string; n: number }>(
      db(),
      sql`select max(name) as name, count(*)::int as n from public.data_sources
          where organization_id = ${st.orgId}::uuid and provider = 'awish_stock_gap'`,
    );
    expect(source).toEqual({ name: STOCK_GAP_SOURCE_NAME, n: 1 });
    const lastRun = await one<{ cursor: string }>(
      db(),
      sql`select cursor from public.data_sources where id = ${st.sourceId}::uuid`,
    );
    const parsed = JSON.parse(lastRun.cursor) as { lastRun: Record<string, unknown> };
    expect(parsed.lastRun).toMatchObject({ stock: { missingSales: 2 } });
    expect(parsed.lastRun.probe).toBeUndefined();
  });

  it("en omkörning skapar inga nya order", async () => {
    st.now = new Date("2026-11-20T10:10:00Z");
    const r = await st.run();
    expect(r.stock).toMatchObject({ read: 1, counts: 0 });
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toHaveLength(2);
    expect((await st.levels())["Surging Sparks"]).toBe(3);
  });

  it("borttagen vara och för stor minskning skapar inga order", async () => {
    // Fusion Strike tas ur automaten (20 → borta), Prismatic sjunker med 4 (fler än 3).
    st.fake.state.products["2"] = st.fake.state.products["2"]!.filter(
      (p) => p.good !== "Fusion Strike",
    );
    slot(st, "A2").current = 0;
    st.now = new Date("2026-11-20T10:15:00Z");
    const r = await st.run();
    expect(r.stock).toMatchObject({ read: 1, counts: 2 });
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toHaveLength(2);
    expect(await st.levels()).toMatchObject({ "Fusion Strike": 0, "Prismatic Evolution": 0 });
  });

  it("produktbyte i ett fack skapar inga order", async () => {
    // A2: Prismatic (0) byts mot Paradox Rift; samtidigt ett fack med kapacitet 0.
    slot(st, "A2").good = "Paradox Rift";
    slot(st, "A2").current = 6;
    st.now = new Date("2026-11-20T10:20:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toHaveLength(2);
  });

  it("en väntande sändning till Awish skapar inga order", async () => {
    const title = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${st.orgId}::uuid and name = 'Surging Sparks'`,
    );
    // Påfyllt i appen (+2), sändningen till Awish misslyckades: Awish visar gamla antalet.
    await db().execute(sql`
      insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by)
      values (${st.orgId}::uuid, ${st.locationId}::uuid, ${title.id}::uuid, 'refill', 2,
              '2026-11-20T10:21:00Z'::timestamptz, null)`);
    await db().execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
      values (${st.orgId}::uuid, 'awish_push_failed', ${st.machineId}::uuid, 2,
              '2026-11-20T10:21:30Z'::timestamptz)`);
    // Awish visar ett pack mindre än före påfyllningen (ett köp som Awish kanske saknar),
    // men automaten väntar: inget räknas, saldot hålls kvar.
    slot(st, "A1").current = 2;
    st.now = new Date("2026-11-20T10:25:00Z");
    const r = await st.run();
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toHaveLength(2);
    expect((await st.levels())["Surging Sparks"]).toBe(5);
    await db().execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
      values (${st.orgId}::uuid, 'awish_push_cleared', ${st.machineId}::uuid, 0,
              '2026-11-20T10:26:00Z'::timestamptz)`);
    // Sändningen gick fram: Awish visar påfyllningen (5 = väntat saldo), ingen minskning.
    slot(st, "A1").current = 5;
    st.now = new Date("2026-11-20T10:30:00Z");
    const after = await st.run();
    expect(after.stock?.missingSales).toBeUndefined();
    expect((await st.levels())["Surging Sparks"]).toBe(5);
  });

  it("Awishs riktiga order senare ersätter den preliminära: räknas en gång, dras en gång", async () => {
    // Ett nytt saknat köp 10:35, sedan kommer Awishs order för det (köpt 10:33).
    slot(st, "A1").current = 4;
    st.now = new Date("2026-11-20T10:35:00Z");
    const gapRun = await st.run();
    expect(gapRun.stock).toMatchObject({ missingSales: 1 });
    expect((await st.levels())["Surging Sparks"]).toBe(4);
    const before = (await st.gapOrders()).filter((g) => !g.replaced);
    expect(before).toHaveLength(3);

    st.fake.state.orders.push(
      fakeOrder(9001, {
        title: "Surging Sparks",
        amount: "79.00",
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-11-20T10:33:00Z")),
        date: "2026-11-20",
      }),
    );
    st.now = new Date("2026-11-20T10:40:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.summary?.new).toBe(1);

    const gaps = await st.gapOrders();
    const replaced = gaps.filter((g) => g.replaced);
    expect(replaced).toHaveLength(1);
    // Den äldsta väntande vars fönster rymmer köpet (10:30–10:35).
    expect(new Date(replaced[0]!.ordered_at).toISOString()).toBe("2026-11-20T10:35:00.000Z");
    expect(replaced[0]).toMatchObject({ test: true, sale_events: 0 });
    // Saldot är fortfarande Awish (den riktiga orderns händelse ersatte den preliminäras).
    expect((await st.levels())["Surging Sparks"]).toBe(4);
    expect(r.stock?.missingSales).toBeUndefined();

    // Siffrorna räknar köpet en gång: 2 kvarvarande preliminära + 1 riktig = 3 × 79 kr.
    const revenue = await one<{ n: number; kr: number }>(
      db(),
      sql`select count(*)::int as n, (sum(amount_ore) / 100)::int as kr from public.orders
          where organization_id = ${st.orgId}::uuid and test_purchase_at is null`,
    );
    expect(revenue).toEqual({ n: 3, kr: 237 });
    const assistant = await asUser(st.owner, (tx) =>
      one<{ n: number; saldot: number; ersatt: number }>(
        tx,
        sql`select count(*) filter (where not ar_testkop)::int as n,
                   count(*) filter (where fran_saldot and not ar_testkop)::int as saldot,
                   count(*) filter (where ersatt_av_awish)::int as ersatt
            from assistant.orders where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(assistant).toEqual({ n: 3, saldot: 2, ersatt: 1 });

    // Ersättningen kan inte ångras som ett testköp.
    const undo = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.set_test_purchase(${st.orgId}::uuid, ${replaced[0]!.id}::uuid, false)`,
        ),
      ),
    );
    expect(undo.code).toBe("22023");
  });

  it("klienter kan inte skapa order från saldot eller ersätta en", async () => {
    const source = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources
          where organization_id = ${st.orgId}::uuid and provider = 'awish_stock_gap'`,
    );
    const title = await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${st.orgId}::uuid and name = 'Surging Sparks'`,
    );
    const forged = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`
          insert into public.orders (organization_id, data_source_id, external_id, raw_title, title_id,
                                     ordered_at, amount_ore, machine_id, source_hash, stock_gap_from)
          values (${st.orgId}::uuid, ${source.id}::uuid, 'falsk', 'x', ${title.id}::uuid,
                  now(), 100, ${st.machineId}::uuid, 'h', now() - interval '1 hour')`),
      ),
    );
    expect(forged.code).toBe("42501");
    const open = (await st.gapOrders()).find((g) => !g.replaced)!;
    const real = await one<{ id: string }>(
      db(),
      sql`select id from public.orders where organization_id = ${st.orgId}::uuid and external_id = '9001'`,
    );
    const replace = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.orders set replaced_by_order_id = ${real.id}::uuid where id = ${open.id}::uuid`,
        ),
      ),
    );
    expect(replace.code).toBe("BL007");
    const del = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`delete from public.stock_events where order_id = ${open.id}::uuid`),
      ),
    );
    expect(del.code).toBe("BL002");
  });

  it("påfyllare och butik ser inga nya rader", async () => {
    const refiller = await createMember(st.orgId, "refiller");
    const seen = await asUser(refiller, async (tx) => ({
      orders: (await one<{ n: number }>(tx, sql`select count(*)::int as n from public.orders`)).n,
      sources: (
        await one<{ n: number }>(tx, sql`select count(*)::int as n from public.data_sources`)
      ).n,
    }));
    expect(seen).toEqual({ orders: 0, sources: 0 });
    const storeRow = await one<{ id: string }>(
      db(),
      sql`insert into public.stores (organization_id, name)
          values (${st.orgId}::uuid, 'Testbutiken') returning id`,
    );
    await db().execute(
      sql`insert into public.machine_placements (organization_id, machine_id, store_id, valid_from)
          values (${st.orgId}::uuid, ${st.machineId}::uuid, ${storeRow.id}::uuid, '2026-10-01')`,
    );
    const store = await inviteStoreUser(st.owner, st.orgId, storeRow.id);
    const storeSeen = await asUser(store, async (tx) => ({
      orders: (await one<{ n: number }>(tx, sql`select count(*)::int as n from public.orders`)).n,
      sources: (
        await one<{ n: number }>(tx, sql`select count(*)::int as n from public.data_sources`)
      ).n,
    }));
    expect(storeSeen).toEqual({ orders: 0, sources: 0 });
  });
});

describe("saknade köp i en stängd månad", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-002", new Date("2026-10-31T21:00:00Z"));
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("den preliminära ordern räknas kvar, den sena riktiga ordern räknas inte", async () => {
    expect((await st.run()).ok).toBe(true);
    slot(st, "A1").current = 4;
    // 22:05 UTC = 23:05 i Stockholm den 31 oktober.
    st.now = new Date("2026-10-31T22:05:00Z");
    expect((await st.run()).stock).toMatchObject({ missingSales: 1 });
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.period_closes (organization_id, month)
            values (${st.orgId}::uuid, '2026-10-01'::date)`,
      ),
    );
    st.fake.state.orders.push(
      fakeOrder(9101, {
        title: "Surging Sparks",
        amount: "79.00",
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-10-31T22:02:00Z")),
        date: "2026-11-01",
      }),
    );
    st.now = new Date("2026-11-01T08:00:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    const [gap] = await st.gapOrders();
    expect(gap).toMatchObject({ replaced: true, test: false, sale_events: 0 });
    const real = await one<{ late: boolean; test: boolean; sale: number }>(
      db(),
      sql`select o.late_in_closed_period as late, (o.test_purchase_at is not null) as test,
                 (select count(*)::int from public.stock_events e where e.order_id = o.id) as sale
          from public.orders o where o.organization_id = ${st.orgId}::uuid and o.external_id = '9101'`,
    );
    expect(real).toEqual({ late: true, test: true, sale: 1 });
    const counted = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.orders
          where organization_id = ${st.orgId}::uuid and test_purchase_at is null`,
    );
    expect(counted.n).toBe(1);
    expect((await st.levels())["Surging Sparks"]).toBe(4);
  });
});

describe("saknade köp i en demo", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-003", new Date("2026-11-20T10:00:00Z"), { demo: true });
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("skapar aldrig order", async () => {
    expect((await st.run()).ok).toBe(true);
    slot(st, "A1").current = 4;
    st.now = new Date("2026-11-20T10:05:00Z");
    const r = await st.run();
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toEqual([]);
    expect((await st.levels())["Surging Sparks"]).toBe(4);
  });
});

/** Titelns id i organisationen. */
async function titleIdOf(orgId: string, name: string): Promise<string> {
  return (
    await one<{ id: string }>(
      db(),
      sql`select id from public.titles where organization_id = ${orgId}::uuid and name = ${name}`,
    )
  ).id;
}

describe("saknade köp: minskningar som inte är försäljning", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-004", new Date("2026-11-20T10:00:00Z"));
    expect((await st.run()).ok).toBe(true);
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("ett testköp eller gratisköp i Awish (importeras inte) blir ingen försäljning", async () => {
    // Awish lämnade ut ett pack som testköp och ett gratis: saldot sjunker med 2, men ingen
    // av orderna är en betald försäljning.
    st.fake.state.orders.push(
      fakeOrder(9201, {
        title: "Surging Sparks",
        amount: "0.00",
        status: "PAY_TEST",
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-11-20T10:02:00Z")),
        date: "2026-11-20",
      }),
      fakeOrder(9202, {
        title: "Surging Sparks",
        amount: "79.00",
        isFree: true,
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-11-20T10:03:00Z")),
        date: "2026-11-20",
      }),
    );
    slot(st, "A1").current = 3;
    st.now = new Date("2026-11-20T10:05:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toEqual([]);
    expect((await st.levels())["Surging Sparks"]).toBe(3);
  });

  it("en ändring av saldot i appen sedan förra läsningen blir ingen försäljning", async () => {
    // Ägaren justerar automatens saldo i appen (+1) utan att Awish ändras.
    await db().execute(sql`
      insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by)
      values (${st.orgId}::uuid, ${st.locationId}::uuid,
              ${await titleIdOf(st.orgId, "Prismatic Evolution")}::uuid, 'adjustment', 1,
              '2026-11-20T10:07:00Z'::timestamptz, null)`);
    st.now = new Date("2026-11-20T10:10:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toEqual([]);
    expect((await st.levels())["Prismatic Evolution"]).toBe(4);
  });

  it("ett fack som tas bort (titeln finns kvar i ett annat fack) blir ingen försäljning", async () => {
    st.fake.state.products["2"]!.push({
      channel: "A4",
      good: "Surging Sparks",
      current: 2,
      capacity: 8,
      price: "79.00",
    });
    st.now = new Date("2026-11-20T10:15:00Z");
    expect((await st.run()).ok).toBe(true);
    expect((await st.levels())["Surging Sparks"]).toBe(5);
    // A4 tas bort ur automaten: Surging Sparks 5 → 3, men inget såldes.
    st.fake.state.products["2"] = st.fake.state.products["2"]!.filter((p) => p.channel !== "A4");
    st.now = new Date("2026-11-20T10:20:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await st.gapOrders()).toEqual([]);
    expect((await st.levels())["Surging Sparks"]).toBe(3);
  });

  it("Awishs order med tid före en inventering: saldot blir ändå exakt Awish", async () => {
    // 10:25: påfyllt direkt i Awish (3 → 8), synken inventerar titeln.
    slot(st, "A1").current = 8;
    st.now = new Date("2026-11-20T10:25:00Z");
    expect((await st.run()).ok).toBe(true);
    expect((await st.levels())["Surging Sparks"]).toBe(8);
    // 10:30: ett köp som Awish saknar.
    slot(st, "A1").current = 7;
    st.now = new Date("2026-11-20T10:30:00Z");
    expect((await st.run()).stock).toMatchObject({ missingSales: 1 });
    expect((await st.levels())["Surging Sparks"]).toBe(7);
    // Awishs order kommer, med en tid strax före inventeringen 10:25 (Awishs klocka).
    st.fake.state.orders.push(
      fakeOrder(9203, {
        title: "Surging Sparks",
        amount: "79.00",
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-11-20T10:23:00Z")),
        date: "2026-11-20",
      }),
    );
    st.now = new Date("2026-11-20T10:35:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.summary?.new).toBe(1);
    expect((await st.gapOrders()).filter((g) => g.replaced)).toHaveLength(1);
    // Saldot är Awish, och nästa läsning skapar inget nytt saknat köp.
    expect((await st.levels())["Surging Sparks"]).toBe(7);
    st.now = new Date("2026-11-20T10:40:00Z");
    const next = await st.run();
    expect(next.stock?.missingSales).toBeUndefined();
    expect((await st.gapOrders()).filter((g) => !g.replaced)).toHaveLength(0);
  });
});

describe("saknade köp: stängd månad med en preliminär order som redan är testköp", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-005", new Date("2026-10-31T21:00:00Z"));
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("den sena riktiga ordern importeras och räknas (köpet räknas en gång)", async () => {
    expect((await st.run()).ok).toBe(true);
    slot(st, "A1").current = 4;
    st.now = new Date("2026-10-31T22:05:00Z");
    expect((await st.run()).stock).toMatchObject({ missingSales: 1 });
    const [gap] = await st.gapOrders();
    // Ägaren trodde inte på köpet och markerade det som testköp, sedan stängdes oktober.
    await asUser(st.owner, (tx) =>
      tx.execute(sql`select public.set_test_purchase(${st.orgId}::uuid, ${gap!.id}::uuid, true)`),
    );
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.period_closes (organization_id, month)
            values (${st.orgId}::uuid, '2026-10-01'::date)`,
      ),
    );
    st.fake.state.orders.push(
      fakeOrder(9301, {
        title: "Surging Sparks",
        amount: "79.00",
        records: [{ productId: "11", quantity: "1", price: "79.00" }],
        payTime: awishTime(new Date("2026-10-31T22:02:00Z")),
        date: "2026-11-01",
      }),
    );
    st.now = new Date("2026-11-01T08:00:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.summary?.new).toBe(1);
    const counted = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.orders
          where organization_id = ${st.orgId}::uuid and test_purchase_at is null`,
    );
    expect(counted.n).toBe(1);
    expect((await st.levels())["Surging Sparks"]).toBe(4);
  });
});

describe("automat med vår egen app", () => {
  it("Awish gamla antal rör varken saldot eller skapar köp", async () => {
    const st = await setup("BL-001", new Date("2026-11-20T10:00:00Z"));
    try {
      await st.run();
      const before = await st.levels();
      const key = newKioskKey();
      await asPostgres((tx) =>
        tx.execute(
          sql`with src as (select private.kiosk_ensure_source(${st.orgId}::uuid) as id),
                sm as (
                  insert into public.source_machines (organization_id, data_source_id, external_id,
                    external_name, machine_id)
                  select ${st.orgId}::uuid, src.id, ${st.machineId}, 'Egen app', ${st.machineId}::uuid
                  from src returning id, data_source_id)
              insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id,
                machine_id, public_key, key_fingerprint, confirmed_at)
              select ${st.orgId}::uuid, sm.data_source_id, sm.id, ${st.machineId}::uuid,
                ${key.spki}, ${key.fingerprint}, now() from sm`,
        ),
      );
      slot(st, "A1").current = 3;
      st.now = new Date("2026-11-20T10:05:00Z");
      const r = await st.run();
      expect(r.ok, r.message ?? "").toBe(true);
      expect(r.stock?.missingSales).toBeUndefined();
      expect(await st.gapOrders()).toEqual([]);
      expect(await st.levels()).toEqual(before);
    } finally {
      await st.fake.stop();
    }
  });
});
