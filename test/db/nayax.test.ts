/**
 * Nayax som facit för betalda köp (src/server/nayax, 20270105000100_nayax.sql) mot
 * testdatabasen, låtsas-Awish och låtsas-Nayax (Lynx). Inga anrop till riktiga Nayax eller Awish.
 *
 * - En uppladdad fil: köp som Awish har matchas (inget nytt), köp som en preliminär order från
 *   saldot väntar på ersätter den, resten blir nya köp (titeln från priset eller okänd);
 *   automaten kopplas automatiskt på koden, en okänd väntar.
 * - Lagret: packet dras en gång (ingen dubbel minskning), ett köp utan titel får titeln när
 *   Awish saldo sjunker (inga preliminära order).
 * - Samma fil igen ändrar inget. Awishs order som kommer sent ersätter Nayax-ordern.
 * - Koppling av den okända automaten stämmer av köpen som väntade.
 * - Stängd månad: Nayax-ordern räknas kvar, Awishs sena order räknas inte.
 * - Lynx API: token i Vault, hämtning från låtsasservern, inga preliminära order när Nayax
 *   täcker automaten.
 * - RLS och demo: bara ägare och admin ser köpen; klienter skapar inga order från Nayax; en
 *   demo kan inte läsa in något.
 */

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
  type FakeProduct,
} from "../../src/server/awish/testing/fake-server";
import type { Viewer } from "../../src/server/data/core/loaders";
import { createLynxClient } from "../../src/server/nayax/lynx";
import { pollNayaxSource } from "../../src/server/nayax/lynx-sync";
import {
  loadNayaxPanelFor,
  NayaxSetupError,
  reconcileNayaxPendingFor,
  saveNayaxTokenFor,
  uploadNayaxFileFor,
} from "../../src/server/nayax/manage";
import { startFakeLynx, type FakeLynx } from "../../src/server/nayax/testing/fake-lynx";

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

const enc = (text: string) => new TextEncoder().encode(text);

const PRODUCTS = (): FakeProduct[] => [
  { channel: "A1", good: "Surging Sparks", current: 5, capacity: 8, price: "79.00" },
  { channel: "A2", good: "Prismatic Evolution", current: 4, capacity: 8, price: "129.00" },
  { channel: "A3", good: "Fusion Strike", current: 20, capacity: 20, price: "59.00" },
  { channel: "A4", good: "Stellar Crown", current: 6, capacity: 8, price: "99.00" },
  { channel: "A5", good: "Paldean Fates", current: 6, capacity: 8, price: "99.00" },
];

interface Setup {
  fake: FakeAwish;
  owner: TestUser;
  orgId: string;
  machineId: string;
  locationId: string;
  now: Date;
  run: () => ReturnType<typeof syncAwishSource>;
  levels: () => Promise<Record<string, number>>;
  viewer: () => Promise<Viewer>;
}

async function setup(code: string, start: Date, opts: { demo?: boolean } = {}): Promise<Setup> {
  const fake = await startFakeAwish({
    machines: [{ id: "2", name: "Butiken", machine_no: "163273xx" }],
    orders: [],
    products: { "2": PRODUCTS() },
  });
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Butiken", activeFrom: "2026-10-01" })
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
    viewer: () => viewerFor(owner, orgId),
  };
  const first = await st.run();
  if (!first.ok) throw new Error(first.message ?? "Synken misslyckades.");
  await db().execute(
    sql`update public.source_machines set machine_id = ${machineId}::uuid
        where data_source_id = ${sourceId}::uuid and external_id = '2'`,
  );
  if (opts.demo) {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
  }
  return st;
}

const slot = (st: Setup, channel: string) =>
  st.fake.state.products["2"]!.find((p) => p.channel === channel)!;

/** Köpen per källa: Nayax, saldot och Awish, med räknas/ersatt och försäljningshändelser. */
async function ordersOf(orgId: string) {
  return rows<{
    provider: string;
    external_id: string;
    title: string | null;
    amount_ore: number;
    counted: boolean;
    replaced: boolean;
    sale_events: number;
  }>(
    db(),
    sql`select ds.provider::text as provider, o.external_id, t.name as title,
               o.amount_ore::int as amount_ore, (o.test_purchase_at is null) as counted,
               (o.replaced_by_order_id is not null) as replaced,
               (select count(*)::int from public.stock_events e
                 where e.organization_id = o.organization_id and e.order_id = o.id) as sale_events
        from public.orders o
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        left join public.titles t on t.id = o.title_id
        where o.organization_id = ${orgId}::uuid
        order by o.ordered_at, o.external_id`,
  );
}

async function revenue(orgId: string) {
  return one<{ n: number; kr: number }>(
    db(),
    sql`select count(*)::int as n, coalesce(sum(amount_ore) / 100, 0)::int as kr
        from public.orders where organization_id = ${orgId}::uuid and test_purchase_at is null`,
  );
}

/** Filen från Nayax Core (Transactions, CSV) som ägaren laddar upp. */
const FILE = [
  "Transaction ID,Machine Name,Product Name,Settlement Value,Currency,Settlement Time,Status",
  "8800001,Automat BL-101,,79.00,SEK,2026-11-20 10:02:10,Settled",
  "8800002,Automat BL-101,,79.00,SEK,2026-11-20 10:03:40,Settled",
  "8800003,Automat BL-101,,129.00,SEK,2026-11-20 10:06:20,Settled",
  "8800004,Automat BL-101,,59.00,SEK,2026-11-20 10:07:00,Settled",
  "8800005,Automat BL-101,,99.00,SEK,2026-11-20 10:07:30,Settled",
  "8800006,Automat BL-101,,79.00,SEK,2026-11-20 10:07:40,Declined",
  "8800007,Maskin 7,,79.00,SEK,2026-11-20 10:04:00,Settled",
].join("\n");

describe("Nayax: uppladdad fil, avstämning och lager", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-101", new Date("2026-11-20T10:00:00Z"));
    expect((await st.run()).ok).toBe(true);
    // 10:05: Awish saldo för Surging Sparks sjunker med 2 utan order (två preliminära order).
    slot(st, "A1").current = 3;
    st.now = new Date("2026-11-20T10:05:00Z");
    expect((await st.run()).stock).toMatchObject({ missingSales: 2 });
    // 10:06: Awishs order för Prismatic Evolution (Awish har den).
    st.fake.state.orders.push(
      fakeOrder(9200, {
        title: "Prismatic Evolution",
        amount: "129.00",
        records: [{ productId: "12", quantity: "1", price: "129.00" }],
        payTime: awishTime(new Date("2026-11-20T10:06:00Z")),
        date: "2026-11-20",
      }),
    );
    slot(st, "A2").current = 3;
    st.now = new Date("2026-11-20T10:08:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("filen: matchade Awish, ersatte uppskattade, nya köp, okänd automat väntar", async () => {
    const result = await uploadNayaxFileFor(
      await st.viewer(),
      { name: "nayax-transactions.csv", bytes: enc(FILE) },
      { serviceDb: db() },
    );
    expect(result.skipped.declined).toBe(1);
    expect(result.summary).toMatchObject({
      transactions: 6,
      alreadyKnown: 0,
      matchedAwish: 1,
      replacedGap: 2,
      created: 2,
      createdOre: 79_00 + 79_00 + 59_00 + 99_00,
      untitled: 1,
      unmapped: 1,
      unmappedMachines: ["Maskin 7"],
      gapsWithoutNayax: 0,
    });

    const orders = await ordersOf(st.orgId);
    const gaps = orders.filter((o) => o.provider === "awish_stock_gap");
    expect(gaps).toHaveLength(2);
    expect(gaps.every((g) => g.replaced && !g.counted && g.sale_events === 0)).toBe(true);
    const nayax = orders.filter((o) => o.provider === "nayax");
    expect(nayax.map((o) => [o.external_id, o.title, o.counted, o.sale_events])).toEqual([
      ["8800001", "Surging Sparks", true, 1],
      ["8800002", "Surging Sparks", true, 1],
      // Fusion Strike är den enda titeln för 59 kr i automaten.
      ["8800004", "Fusion Strike", true, 1],
      // Två titlar för 99 kr: okänd vara, inget i lagret.
      ["8800005", null, true, 0],
    ]);
    // 2 × 79 (Nayax) + 129 (Awish) + 59 + 99 (Nayax).
    expect(await revenue(st.orgId)).toEqual({ n: 5, kr: 445 });
    // Packet dras en gång: Surging Sparks är fortfarande Awish (3), Fusion Strike 20 − 1.
    expect(await st.levels()).toMatchObject({
      "Surging Sparks": 3,
      "Prismatic Evolution": 3,
      "Fusion Strike": 19,
      "Stellar Crown": 6,
      "Paldean Fates": 6,
    });
    const statuses = await rows<{
      transaction_id: string;
      status: string;
      title_source: string | null;
    }>(
      db(),
      sql`select transaction_id, status, title_source from public.nayax_transactions
          where organization_id = ${st.orgId}::uuid order by transaction_id`,
    );
    expect(statuses).toEqual([
      { transaction_id: "8800001", status: "replaced_gap", title_source: "gap" },
      { transaction_id: "8800002", status: "replaced_gap", title_source: "gap" },
      { transaction_id: "8800003", status: "matched_awish", title_source: "awish" },
      { transaction_id: "8800004", status: "created", title_source: "price" },
      { transaction_id: "8800005", status: "created", title_source: "none" },
      { transaction_id: "8800007", status: "unmapped", title_source: null },
    ]);
    const panel = await loadNayaxPanelFor(await st.viewer());
    expect(panel.source).toMatchObject({
      transactions: 6,
      created: 2,
      matchedAwish: 1,
      replacedGap: 2,
      unmapped: 1,
      untitled: 1,
    });
  });

  it("samma fil igen ändrar inget", async () => {
    const before = await ordersOf(st.orgId);
    const again = await uploadNayaxFileFor(
      await st.viewer(),
      { name: "nayax-transactions.csv", bytes: enc(FILE) },
      { serviceDb: db() },
    );
    expect(again.summary).toMatchObject({
      alreadyKnown: 6,
      matchedAwish: 0,
      replacedGap: 0,
      created: 0,
      createdOre: 0,
    });
    expect(await ordersOf(st.orgId)).toEqual(before);
  });

  it("Awish saldo sjunker för ett köp utan titel: köpet får titeln, ingen preliminär order", async () => {
    slot(st, "A3").current = 19; // Fusion Strike: Nayax-köpet 10:07 (redan draget).
    slot(st, "A4").current = 5; // Stellar Crown: köpet 10:07:30 för 99 kr.
    st.now = new Date("2026-11-20T10:10:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    const orders = await ordersOf(st.orgId);
    expect(orders.filter((o) => o.provider === "awish_stock_gap")).toHaveLength(2);
    const n5 = orders.find((o) => o.external_id === "8800005")!;
    expect(n5).toMatchObject({ title: "Stellar Crown", counted: true, sale_events: 1 });
    expect(await st.levels()).toMatchObject({ "Fusion Strike": 19, "Stellar Crown": 5 });
    const src = await one<{ title_source: string }>(
      db(),
      sql`select title_source from public.nayax_transactions
          where organization_id = ${st.orgId}::uuid and transaction_id = '8800005'`,
    );
    expect(src.title_source).toBe("drop");
    expect(await revenue(st.orgId)).toEqual({ n: 5, kr: 445 });
  });

  it("Awishs order kommer sent: den ersätter Nayax-ordern, köpet räknas och dras en gång", async () => {
    st.fake.state.orders.push(
      fakeOrder(9201, {
        title: "Fusion Strike",
        amount: "59.00",
        records: [{ productId: "13", quantity: "1", price: "59.00" }],
        payTime: awishTime(new Date("2026-11-20T10:07:50Z")),
        date: "2026-11-20",
      }),
    );
    st.now = new Date("2026-11-20T10:12:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.summary?.new).toBe(1);
    const orders = await ordersOf(st.orgId);
    expect(orders.find((o) => o.external_id === "8800004")).toMatchObject({
      replaced: true,
      counted: false,
      sale_events: 0,
    });
    expect(orders.find((o) => o.external_id === "9201")).toMatchObject({
      provider: "awish_grpc",
      counted: true,
      sale_events: 1,
    });
    expect(await revenue(st.orgId)).toEqual({ n: 5, kr: 445 });
    expect((await st.levels())["Fusion Strike"]).toBe(19);
    // Assistenten: ersatt och från Nayax.
    const assistant = await asUser(st.owner, (tx) =>
      one<{ nayax: number; ersatt: number; n: number }>(
        tx,
        sql`select count(*) filter (where fran_nayax and not ar_testkop)::int as nayax,
                   count(*) filter (where ersatt_av_awish)::int as ersatt,
                   count(*) filter (where not ar_testkop)::int as n
            from assistant.orders where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(assistant).toEqual({ nayax: 3, ersatt: 3, n: 5 });
    // Ersättningen kan inte ångras som ett testköp.
    const replaced = await one<{ id: string }>(
      db(),
      sql`select id from public.orders where organization_id = ${st.orgId}::uuid and external_id = '8800004'`,
    );
    const undo = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.set_test_purchase(${st.orgId}::uuid, ${replaced.id}::uuid, false)`,
        ),
      ),
    );
    expect(undo.code).toBe("22023");
  });

  it("den okända automaten kopplas: köpet som väntade stäms av", async () => {
    const [other] = await asUser(st.owner, (tx) =>
      tx
        .insert(s.machines)
        .values({
          organizationId: st.orgId,
          code: "BL-102",
          name: "Hallen",
          activeFrom: "2026-10-01",
        })
        .returning(),
    );
    await asUser(st.owner, (tx) =>
      tx.execute(
        sql`update public.source_machines sm set machine_id = ${other!.id}::uuid
            from public.data_sources ds
            where ds.id = sm.data_source_id and ds.provider = 'nayax'
              and sm.organization_id = ${st.orgId}::uuid and sm.external_name = 'Maskin 7'`,
      ),
    );
    const r = await reconcileNayaxPendingFor(await st.viewer(), { serviceDb: db() });
    expect(r).toEqual({ created: 1, matchedAwish: 0, replacedGap: 0 });
    expect(await revenue(st.orgId)).toEqual({ n: 6, kr: 524 });
  });

  it("RLS: bara ägare och admin ser köpen från Nayax; klienter skapar inga", async () => {
    const count = (u: TestUser) =>
      asUser(u, async (tx) =>
        Number(
          (
            await one<{ n: number }>(
              tx,
              sql`select count(*)::int as n from public.nayax_transactions`,
            )
          ).n,
        ),
      );
    expect(await count(st.owner)).toBe(6);
    expect(await count(await createMember(st.orgId, "admin"))).toBe(6);
    expect(await count(await createMember(st.orgId, "viewer"))).toBe(0);
    expect(await count(await createMember(st.orgId, "refiller"))).toBe(0);
    const outsider = await createUser();
    await createOrg(outsider);
    expect(await count(outsider)).toBe(0);

    const source = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources
          where organization_id = ${st.orgId}::uuid and provider = 'nayax'`,
    );
    const forged = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`
          insert into public.orders (organization_id, data_source_id, external_id, raw_title,
                                     ordered_at, amount_ore, machine_id, source_hash)
          values (${st.orgId}::uuid, ${source.id}::uuid, 'falsk', 'x', now(), 100,
                  ${st.machineId}::uuid, 'h')`),
      ),
    );
    expect(forged.code).toBe("42501");
    const forgedTx = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`
          update public.nayax_transactions set status = 'created'
          where organization_id = ${st.orgId}::uuid`),
      ),
    );
    expect(forgedTx.code).toBe("42501");
  });
});

describe("Nayax i en stängd månad", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-111", new Date("2026-10-31T21:00:00Z"));
    expect((await st.run()).ok).toBe(true);
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("Nayax-ordern räknas kvar i den stängda månaden, Awishs sena order räknas inte", async () => {
    // 22:02 UTC = 23:02 i Stockholm den 31 oktober.
    const file =
      "Transaction ID,Machine Name,Settlement Value,Settlement Time\n" +
      "8810001,BL-111,129.00,2026-10-31 22:02:00\n";
    const up = await uploadNayaxFileFor(
      await st.viewer(),
      { name: "okt.csv", bytes: enc(file) },
      { serviceDb: db() },
    );
    expect(up.summary).toMatchObject({ created: 1 });
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.period_closes (organization_id, month)
            values (${st.orgId}::uuid, '2026-10-01'::date)`,
      ),
    );
    st.fake.state.orders.push(
      fakeOrder(9301, {
        title: "Prismatic Evolution",
        amount: "129.00",
        records: [{ productId: "12", quantity: "1", price: "129.00" }],
        payTime: awishTime(new Date("2026-10-31T22:03:00Z")),
        date: "2026-11-01",
      }),
    );
    st.now = new Date("2026-11-01T08:00:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    const orders = await ordersOf(st.orgId);
    expect(orders.find((o) => o.external_id === "8810001")).toMatchObject({
      replaced: true,
      counted: true,
    });
    expect(orders.find((o) => o.external_id === "9301")).toMatchObject({ counted: false });
    expect(await revenue(st.orgId)).toEqual({ n: 1, kr: 129 });
  });
});

describe("Nayax Lynx API (låtsas-Nayax)", () => {
  const TOKEN = "lynx-test-token-0123456789abcdef";
  let st: Setup;
  let lynx: FakeLynx;

  beforeAll(async () => {
    st = await setup("BL-121", new Date("2026-11-20T10:00:00Z"));
    expect((await st.run()).ok).toBe(true);
    lynx = await startFakeLynx(TOKEN);
    lynx.machines.push({ MachineID: 942121, MachineName: "Binderlab BL-121" });
  });
  afterAll(async () => {
    await st.fake.stop();
    await lynx.close();
  });

  it("token sparas i Vault (bara de fyra sista tecknen syns), hämtningen läser in köpen", async () => {
    await saveNayaxTokenFor(await st.viewer(), { token: TOKEN }, { serviceDb: db() });
    const config = await one<{ config: Record<string, unknown>; secret_ref: string }>(
      db(),
      sql`select config, secret_ref from public.data_sources
          where organization_id = ${st.orgId}::uuid and provider = 'nayax'`,
    );
    expect(JSON.stringify(config.config)).not.toContain(TOKEN);
    expect(config.config).toMatchObject({ nayax: { token: { tokenLast4: "cdef" } } });
    expect(config.secret_ref.startsWith(`${st.orgId}/nayax:`)).toBe(true);

    lynx.sales.set(942121, [
      {
        TransactionID: 990001,
        MachineID: 942121,
        SettlementValue: 79,
        CurrencyCode: "SEK",
        AuthorizationDateTimeGMT: "2026-11-20T10:03:00",
      },
    ]);
    const source = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources where organization_id = ${st.orgId}::uuid and provider = 'nayax'`,
    );
    const deps = {
      db: db(),
      connect: (token: string) => createLynxClient(token, { baseUrl: lynx.baseUrl }),
      now: () => st.now,
    };
    st.now = new Date("2026-11-20T10:04:00Z");
    const first = await pollNayaxSource(deps, source.id);
    expect(first).toMatchObject({ ok: true, machines: 1, fetched: 1 });
    expect(first.summary).toMatchObject({ created: 1 });
    const again = await pollNayaxSource(deps, source.id);
    expect(again).toMatchObject({ ok: true, fetched: 1, summary: null });

    // Nayax täcker automaten: en minskning utan köp blir en inventering, ingen preliminär order.
    slot(st, "A1").current = 3; // ett köp (Nayax, 79 kr) + ett okänt
    st.now = new Date("2026-11-20T10:05:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    const orders = await ordersOf(st.orgId);
    expect(orders.filter((o) => o.provider === "awish_stock_gap")).toHaveLength(0);
    expect(orders.filter((o) => o.provider === "nayax")).toMatchObject([
      { external_id: "990001", title: "Surging Sparks", counted: true },
    ]);
    expect((await st.levels())["Surging Sparks"]).toBe(3);

    // Fel token: felet sparas utan token, inget kastas.
    const bad = await pollNayaxSource(
      { ...deps, connect: () => createLynxClient("fel", { baseUrl: lynx.baseUrl }) },
      source.id,
    );
    expect(bad).toMatchObject({ ok: false });
    expect(bad.message).toMatch(/401/);
  });
});

describe("Nayax Lynx API: en avbruten hämtning täcker inte automaterna", () => {
  const TOKEN = "lynx-test-token-partial-0123456789";
  let st: Setup;
  let lynx: FakeLynx;

  beforeAll(async () => {
    st = await setup("BL-141", new Date("2026-11-20T10:00:00Z"));
    expect((await st.run()).ok).toBe(true);
    lynx = await startFakeLynx(TOKEN);
    lynx.machines.push({ MachineID: 942141, MachineName: "Binderlab BL-141" });
  });
  afterAll(async () => {
    await st.fake.stop();
    await lynx.close();
  });

  it("tidsgränsen före automatens köp: inga preliminära order uteblir", async () => {
    await saveNayaxTokenFor(await st.viewer(), { token: TOKEN }, { serviceDb: db() });
    const source = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources where organization_id = ${st.orgId}::uuid and provider = 'nayax'`,
    );
    st.now = new Date("2026-11-20T10:04:00Z");
    const r = await pollNayaxSource(
      {
        db: db(),
        connect: (token: string) => createLynxClient(token, { baseUrl: lynx.baseUrl }),
        now: () => st.now,
        // Tiden är redan slut: automatens köp hämtas inte.
        deadlineAt: st.now.getTime() - 1,
      },
      source.id,
    );
    expect(r.ok).toBe(true);
    // Saldot sjunker utan order: Nayax har inte hämtat automaten, så en preliminär order skapas.
    slot(st, "A1").current = 4;
    st.now = new Date("2026-11-20T10:05:00Z");
    const sync = await st.run();
    expect(sync.ok, sync.message ?? "").toBe(true);
    expect(sync.stock).toMatchObject({ missingSales: 1 });
  });
});

describe("Nayax: tiderna i filen förskjutna (lokal tid i en GMT-kolumn)", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-151", new Date("2026-11-20T09:00:00Z"));
    expect((await st.run()).ok).toBe(true);
    for (const [id, t] of [
      [9501, "2026-11-20T10:00:00Z"],
      [9502, "2026-11-20T10:20:00Z"],
      [9503, "2026-11-20T10:40:00Z"],
    ] as const) {
      st.fake.state.orders.push(
        fakeOrder(id, {
          title: "Prismatic Evolution",
          amount: "129.00",
          records: [{ productId: "12", quantity: "1", price: "129.00" }],
          payTime: awishTime(new Date(t)),
          date: "2026-11-20",
        }),
      );
    }
    st.now = new Date("2026-11-20T11:00:00Z");
    const r = await st.run();
    expect(r.ok, r.message ?? "").toBe(true);
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("en timme fel: filen nekas, inga köp räknas dubbelt", async () => {
    // Svensk tid (UTC+1) i kolumnen Settlement Time, som läses som GMT.
    const file = [
      "Transaction ID,Machine Name,Settlement Value,Settlement Time",
      "8850001,BL-151,129.00,2026-11-20 11:00:05",
      "8850002,BL-151,129.00,2026-11-20 11:20:04",
      "8850003,BL-151,129.00,2026-11-20 11:40:06",
      "8850004,BL-151,79.00,2026-11-20 11:45:00",
    ].join("\n");
    await expect(
      uploadNayaxFileFor(
        await st.viewer(),
        { name: "forskjuten.csv", bytes: enc(file) },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/förskjutna/);
    expect(await revenue(st.orgId)).toEqual({ n: 3, kr: 387 });
    const n = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.nayax_transactions
          where organization_id = ${st.orgId}::uuid`,
    );
    expect(n.n).toBe(0);
  });

  it("rätt tid: köpen matchar Awish", async () => {
    const file = [
      "Transaction ID,Machine Name,Settlement Value,Settlement Time",
      "8850001,BL-151,129.00,2026-11-20 10:00:05",
      "8850002,BL-151,129.00,2026-11-20 10:20:04",
      "8850003,BL-151,129.00,2026-11-20 10:40:06",
      "8850004,BL-151,79.00,2026-11-20 10:45:00",
    ].join("\n");
    const up = await uploadNayaxFileFor(
      await st.viewer(),
      { name: "ratt.csv", bytes: enc(file) },
      { serviceDb: db() },
    );
    expect(up.summary).toMatchObject({ matchedAwish: 3, created: 1 });
    expect(await revenue(st.orgId)).toEqual({ n: 4, kr: 466 });
  });
});

describe("Nayax ersätter köp från Nayax-bilder ('nayax-bild:…' i saknade köp)", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-161", new Date("2026-12-04T15:00:00Z"));
    expect((await st.run()).ok).toBe(true);
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("samma köp i filen ersätter den inlagda ordern: räknas en gång", async () => {
    const gapSource = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources
          where organization_id = ${st.orgId}::uuid and provider = 'awish_stock_gap'`,
    ).catch(async () =>
      asPostgres(async (tx) =>
        one<{ id: string }>(
          tx,
          sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
              values (${st.orgId}::uuid, 'awish_stock_gap', 'Saknade köp (från saldot)',
                      'Europe/Stockholm') returning id`,
        ),
      ),
    );
    const title = await one<{ id: string }>(
      db(),
      sql`select id from public.titles
          where organization_id = ${st.orgId}::uuid and name = 'Prismatic Evolution'`,
    );
    await asPostgres((tx) =>
      tx.execute(sql`
        insert into public.orders
          (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
           amount_ore, payment_method, machine_id, source_hash, stock_gap_from)
        values (${st.orgId}::uuid, ${gapSource.id}::uuid, 'nayax-bild:1', 'Prismatic Evolution',
                ${title.id}::uuid, '2026-12-04T15:20:00Z', 12900, 'Card', ${st.machineId}::uuid,
                md5('nayax-bild:1'), '2026-12-04T15:20:00Z')`),
    );
    expect(await revenue(st.orgId)).toEqual({ n: 1, kr: 129 });
    const file =
      "Transaction ID,Machine Name,Settlement Value,Settlement Time\n" +
      "8860001,BL-161,129.00,2026-12-04 15:20:40\n";
    const up = await uploadNayaxFileFor(
      await st.viewer(),
      { name: "dec.csv", bytes: enc(file) },
      { serviceDb: db() },
    );
    expect(up.summary).toMatchObject({ replacedGap: 1, created: 0 });
    expect(await revenue(st.orgId)).toEqual({ n: 1, kr: 129 });
    const orders = await ordersOf(st.orgId);
    expect(orders.map((o) => [o.external_id, o.counted, o.replaced, o.sale_events])).toEqual([
      ["nayax-bild:1", false, true, 0],
      ["8860001", true, false, 1],
    ]);
  });
});

describe("Nayax i en demo", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-131", new Date("2026-11-20T10:00:00Z"), { demo: true });
  });
  afterAll(async () => {
    await st.fake.stop();
  });

  it("ingen inläsning och ingen datakälla", async () => {
    const file =
      "Transaction ID,Machine Name,Settlement Value,Settlement Time\n1,BL-131,79,2026-11-20 10:00:00\n";
    await expect(
      uploadNayaxFileFor(
        await st.viewer(),
        { name: "x.csv", bytes: enc(file) },
        { serviceDb: db() },
      ),
    ).rejects.toBeInstanceOf(NayaxSetupError);
    const forged = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.data_sources (organization_id, provider, name)
                       values (${st.orgId}::uuid, 'nayax', 'Nayax')`),
      ),
    );
    expect(forged.code).toBe("BL092");
  });
});
