/**
 * Vndy som datakälla (src/server/vndy, 20270105005000–5100) mot testdatabasen och låtsas-Vndy
 * (src/server/vndy/testing/fake-vndy.ts på 127.0.0.1). Inga anrop till riktiga Vndy.
 *
 * - Token: i Vault, bara de fyra sista tecknen i config, bara ägare och admin, aldrig i ett fel.
 * - Köpen: en order per pack, en gång per datakälla (samma körning igen ger inget nytt),
 *   affärsdagen i organisationens tidszon, belopp i öre, gratis = 0 kr, väntande köp blir
 *   order när de levererats, återbetalt efteråt räknas inte (testköp) men packet är borta.
 * - Okopplad automat: orderna väntar och får automaten när den kopplas.
 * - Facken: inventeringar med källan 'vndy', inga avdrag från lagret och inga saknade köp.
 * - Sändningen (påslagen som standard): antalet med det gamla antalet (expectedQuantity) och en
 *   Idempotency-Key, en timeout skickas om med samma nyckel (ingen dubbel skrivning), 409 (ett
 *   köp) läses om och räknas om (köpet står kvar), ett andra 409 väntar och tas av cron, ett
 *   antal över 999 skickas aldrig, en saknad adress väntar (och appens antal hålls kvar),
 *   VNDY_PUSH_ENABLED=false stänger av, påfyllaren ser inga kronor.
 * - Varor: kopplas på namnet, ägarens val och "ny titel" ger orderna titeln.
 * - RLS och demo.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { AuthorizationError, listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { createVndyClient } from "../../src/server/vndy/client";
import {
  loadVndyPanelFor,
  mapVndyProductFor,
  retryVndyPushFor,
  saveVndyTokenFor,
  testVndyConnectionFor,
  VndySetupError,
} from "../../src/server/vndy/manage";
import {
  dueVndyRetries,
  pushStockToVndy,
  retryPendingVndyPushes,
} from "../../src/server/vndy/push";
import { importVndyTransactions, oldestPendingVndy } from "../../src/server/vndy/import";
import {
  pollVndySource,
  VNDY_PENDING_MAX_S,
  VNDY_REFUND_RECHECK_S,
  VNDY_TRAILING_S,
} from "../../src/server/vndy/sync";
import {
  markAwishMachinesPending,
  pushSavedMachines,
  pushVndyAfterChange,
  recordUndoForAwish,
} from "../../src/server/awish/refill-followup";
import { loadVndyFacts } from "../../src/server/monitoring/watch";
import { loadVndyUnmatchedFor } from "../../src/server/vndy/unmatched-notice";
import { VNDY_MANUAL_MESSAGE } from "../../src/server/vndy/followup";
import { startFakeVndy, type FakeVndy } from "../../src/server/vndy/testing/fake-vndy";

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

/** Sändningen till Vndy är påslagen som standard: ingen VNDY_PUSH_ENABLED alls. */
const PUSH_ON: Record<string, string | undefined> = {};
const PUSH_OFF = { VNDY_PUSH_ENABLED: "false" };

const TOKEN = `vndy_${"a1B2".repeat(10)}k9Zq`;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const sec = (d: Date) => Math.floor(d.getTime() / 1000);

/** Senaste 23:30 UTC som ligger minst en timme bakåt: affärsdagen i Sverige är dagen efter. */
function lateEvening(now: Date): Date {
  const d = new Date(now);
  d.setUTCHours(23, 30, 0, 0);
  while (d.getTime() > now.getTime() - 3_600_000) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

interface Setup {
  fake: FakeVndy;
  owner: TestUser;
  orgId: string;
  machineId: string;
  locationId: string;
  titleA: string;
  titleB: string;
  sourceId: string;
  viewer: () => Promise<Viewer>;
  connect: (t: string) => ReturnType<typeof createVndyClient>;
  poll: () => ReturnType<typeof pollVndySource>;
}

async function setup(opts: { demo?: boolean; code?: string } = {}): Promise<Setup> {
  const fake = await startFakeVndy(TOKEN);
  const owner = await createUser();
  const orgId = await createOrg(owner);
  await asPostgres((tx) =>
    tx.execute(
      sql`update public.organizations set timezone = 'Europe/Stockholm' where id = ${orgId}::uuid`,
    ),
  );
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({
        organizationId: orgId,
        code: opts.code ?? "BL-001",
        name: "Testbutiken",
        activeFrom: "2026-01-01",
      })
      .returning(),
  );
  const [a, b] = await asUser(owner, (tx) =>
    tx
      .insert(s.titles)
      .values([
        { organizationId: orgId, name: "Vara A" },
        { organizationId: orgId, name: "Vara B" },
      ])
      .returning(),
  );
  const locationId = (
    await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.stock_locations where machine_id = ${machine!.id}::uuid`,
    )
  ).id;
  if (opts.demo) {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
  }
  const viewer = () => viewerFor(owner, orgId);
  const connect = (t: string) => createVndyClient(t, { baseUrl: fake.baseUrl, timeoutMs: 5_000 });
  const st: Setup = {
    fake,
    owner,
    orgId,
    machineId: machine!.id,
    locationId,
    titleA: a!.id,
    titleB: b!.id,
    sourceId: "",
    viewer,
    connect,
    poll: () => pollVndySource({ db: db(), connect, env: PUSH_ON }, st.sourceId, { force: true }),
  };
  return st;
}

async function ordersOf(orgId: string) {
  return rows<{
    external_id: string;
    title: string | null;
    amount_ore: number;
    business_date: string;
    ordered_at: Date;
    machine_id: string | null;
    test: boolean;
    sale_events: number;
    payment_method: string | null;
  }>(
    db(),
    sql`select o.external_id, t.name as title, o.amount_ore::int as amount_ore,
               o.business_date::text as business_date, o.ordered_at, o.machine_id::text as machine_id,
               o.test_purchase_at is not null as test, o.payment_method,
               (select count(*)::int from public.stock_events e
                 where e.organization_id = o.organization_id and e.order_id = o.id and e.kind = 'sale') as sale_events
        from public.orders o
        left join public.titles t on t.id = o.title_id
        where o.organization_id = ${orgId}::uuid
        order by o.external_id`,
  );
}

async function level(st: Setup, titleId: string): Promise<number | null> {
  const r = await rows<{ quantity: number }>(
    db(),
    sql`select quantity from public.stock_levels
        where location_id = ${st.locationId}::uuid and title_id = ${titleId}::uuid`,
  );
  return r[0] ? Number(r[0].quantity) : null;
}

async function appEvent(
  st: Setup,
  titleId: string,
  kind: "refill" | "count" | "waste" | "adjustment",
  quantity: number,
) {
  await asUser(st.owner, (tx) =>
    tx.insert(s.stockEvents).values({
      organizationId: st.orgId,
      locationId: st.locationId,
      titleId,
      kind,
      quantity,
      performedBy: st.owner.id,
    }),
  );
}

/** Pack som Vndy-påfyllningar har dragit ur vårt lager (adjustment, källa 'vndy'). */
async function warehouseOut(st: Setup): Promise<number> {
  const r = await one<{ n: number }>(
    db(),
    sql`select coalesce(-sum(quantity), 0)::int as n from public.stock_events
        where organization_id = ${st.orgId}::uuid and source = 'vndy' and kind = 'adjustment'
          and note not like 'Vndy: packet kom %'`,
  );
  return r.n;
}

const slotQty = (st: Setup, slotNo: number) =>
  st.fake.slots.get("vm_test1")!.find((x) => x.slotNo === slotNo)!.quantity;

describe("Vndy från token till order, saldo och sändning", () => {
  let st: Setup;
  const now = new Date();
  const evening = lateEvening(now);
  const t0 = sec(now) - 3 * 3600;

  beforeAll(async () => {
    st = await setup();
    st.fake.machines.push({ id: "vm_test1", vmNumber: "1001" });
    st.fake.slots.set("vm_test1", [
      { slotNo: 1, quantity: 5, productId: "p_a", name: "Vara A", price: 7900 },
      { slotNo: 2, quantity: 3, productId: "p_b", name: "Vara B", price: 12900 },
      { slotNo: 3, quantity: 2, productId: "p_x", name: "Okänd sak", price: 4900 },
    ]);
    const item = (slotNo: number, productId: string, name: string, price: number, extra = {}) => ({
      slotNo,
      productId,
      name,
      price,
      ...extra,
    });
    st.fake.transactions.set("vm_test1", [
      // Sent på kvällen i UTC: affärsdagen i Sverige är dagen efter.
      {
        tradeNo: "quote_tz",
        status: "DISPENSED",
        createdAt: sec(evening) - 20,
        completedAt: sec(evening),
        totalAmount: 7900,
        items: [item(1, "p_a", "Vara A", 7900)],
      },
      // Två pack med kampanjpris: två order, 120 kr var.
      {
        tradeNo: "quote_two",
        status: "COMPLETED",
        createdAt: t0,
        completedAt: t0 + 15,
        totalAmount: 24000,
        discount: 1800,
        items: [item(2, "p_b", "Vara B", 12900, { finalPrice: 12000, quantity: 2 })],
      },
      {
        tradeNo: "quote_refunded",
        status: "REFUNDED",
        createdAt: t0 + 60,
        totalAmount: 7900,
        items: [item(1, "p_a", "Vara A", 7900)],
      },
      {
        tradeNo: "quote_cancel",
        status: "CANCELLED",
        createdAt: t0 + 90,
        totalAmount: 7900,
        items: [item(1, "p_a", "Vara A", 7900)],
      },
      {
        tradeNo: "quote_wait",
        status: "PAY_PENDING",
        createdAt: t0 + 120,
        totalAmount: 7900,
        items: [item(1, "p_a", "Vara A", 7900)],
      },
      {
        tradeNo: "quote_free",
        status: "FREE_VEND_DISPENSED",
        paymentMethod: "free_vend",
        createdAt: t0 + 180,
        completedAt: t0 + 190,
        totalAmount: 0,
        items: [item(1, "p_a", "Vara A", 7900)],
      },
      {
        tradeNo: "quote_unknown",
        status: "DISPENSED",
        createdAt: t0 + 240,
        completedAt: t0 + 250,
        totalAmount: 4900,
        items: [item(3, "p_x", "Okänd sak", 4900)],
      },
    ]);
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("token: bara ägare och admin, i Vault, bara de fyra sista tecknen syns", async () => {
    const refiller = await createMember(st.orgId, "refiller");
    const viewer = await createMember(st.orgId, "viewer");
    for (const u of [refiller, viewer]) {
      await expect(
        saveVndyTokenFor(await viewerFor(u, st.orgId), { token: TOKEN }, { serviceDb: db() }),
      ).rejects.toBeInstanceOf(AuthorizationError);
    }
    const { dataSourceId } = await saveVndyTokenFor(
      await st.viewer(),
      { token: TOKEN },
      { serviceDb: db() },
    );
    st.sourceId = dataSourceId;
    const ds = await one<{ config: string; secret_ref: string | null; status: string }>(
      db(),
      sql`select config::text as config, secret_ref, status::text as status
          from public.data_sources where id = ${dataSourceId}::uuid`,
    );
    expect(ds.config).not.toContain(TOKEN);
    expect(ds.config).toContain(TOKEN.slice(-4));
    expect(ds.secret_ref).not.toBeNull();
    expect(ds.status).toBe("active");
    const panel = await loadVndyPanelFor(await st.viewer());
    expect(panel.source?.tokenLast4).toBe(TOKEN.slice(-4));
    expect(JSON.stringify(panel)).not.toContain(TOKEN);

    // RPC:n direkt: påfyllaren nekas, och ett felaktigt värde syns inte i felet.
    const denied = await asUser(refiller, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.vndy_save_token(${st.orgId}::uuid, ${dataSourceId}::uuid, ${TOKEN})`,
        ),
      ),
    );
    expect(denied.ok).toBe(false);
    expect(denied.code).toBe("42501");
    expect(denied.message).not.toContain(TOKEN);
    const bad = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.vndy_save_token(${st.orgId}::uuid, ${dataSourceId}::uuid, ${"hemlig-utan-prefix-123"})`,
        ),
      ),
    );
    expect(bad.ok).toBe(false);
    expect(bad.message).not.toContain("hemlig-utan-prefix-123");
    // Läsaren av token finns bara för servern.
    const read = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) => sp.execute(sql`select private.vndy_read_token(${dataSourceId}::uuid)`)),
    );
    expect(read.ok).toBe(false);
  });

  it("Testa anslutningen: bara GET, automaten hittas och får ett namn", async () => {
    const r = await testVndyConnectionFor(await st.viewer(), {
      serviceDb: db(),
      connect: st.connect,
    });
    expect(r.clientName).toBe("Testkund AB");
    expect(r.machines.map((m) => m.id)).toEqual(["vm_test1"]);
    expect(r.missingScopes).toEqual([]);
    expect(st.fake.calls.every((c) => c.method === "GET")).toBe(true);
    const sm = await one<{ external_name: string; machine_id: string | null }>(
      db(),
      sql`select external_name, machine_id::text as machine_id from public.source_machines
          where data_source_id = ${st.sourceId}::uuid and external_id = 'vm_test1'`,
    );
    expect(sm).toEqual({ external_name: "Vndy 1001", machine_id: null });
  });

  it("okopplad automat: köpen blir order utan automat, inget saldo", async () => {
    const r = await st.poll();
    expect(r.ok).toBe(true);
    const orders = await ordersOf(st.orgId);
    expect(orders.map((o) => o.external_id)).toEqual([
      "quote_free:1:1",
      "quote_two:1:1",
      "quote_two:1:2",
      "quote_tz:1:1",
      "quote_unknown:1:1",
    ]);
    expect(orders.every((o) => o.machine_id === null && o.sale_events === 0)).toBe(true);
    const events = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.stock_events where organization_id = ${st.orgId}::uuid`,
    );
    expect(events.n).toBe(0);
    // Alla köp hämtades med status=all.
    const txCalls = st.fake.calls.filter((c) => c.path.endsWith("/transactions"));
    expect(txCalls.length).toBeGreaterThan(0);
    expect(txCalls.every((c) => c.query.status === "all")).toBe(true);
  });

  it("belopp i öre, gratis 0 kr, affärsdagen i Sverige, varor kopplade på namnet", async () => {
    const byId = new Map((await ordersOf(st.orgId)).map((o) => [o.external_id, o]));
    expect(byId.get("quote_two:1:1")).toMatchObject({ amount_ore: 12000, title: "Vara B" });
    expect(byId.get("quote_two:1:2")).toMatchObject({ amount_ore: 12000, title: "Vara B" });
    expect(byId.get("quote_free:1:1")).toMatchObject({ amount_ore: 0, title: "Vara A" });
    expect(byId.get("quote_unknown:1:1")).toMatchObject({ amount_ore: 4900, title: null });
    const tz = byId.get("quote_tz:1:1")!;
    expect(new Date(tz.ordered_at).toISOString()).toBe(evening.toISOString());
    const nextDay = new Date(evening.getTime() + 86_400_000).toISOString().slice(0, 10);
    expect(tz.business_date).toBe(nextDay);
    const tx = await rows<{ trade_no: string; outcome: string }>(
      db(),
      sql`select trade_no, outcome from public.vndy_transactions
          where data_source_id = ${st.sourceId}::uuid order by trade_no`,
    );
    expect(Object.fromEntries(tx.map((t) => [t.trade_no, t.outcome]))).toEqual({
      quote_cancel: "skipped",
      quote_free: "imported",
      // Återbetalt innan det lästes in: ingen order, markerat som återbetalt.
      quote_refunded: "refunded",
      quote_tz: "imported",
      quote_two: "imported",
      quote_unknown: "imported",
      quote_wait: "pending",
    });
  });

  it("samma köp igen ger inga nya order (en gång per datakälla)", async () => {
    const before = (await ordersOf(st.orgId)).length;
    await st.poll();
    await st.poll();
    expect((await ordersOf(st.orgId)).length).toBe(before);
  });

  it("kopplad automat: orderna får automaten, facken blir inventeringar utan avdrag", async () => {
    // Påfyllaren får inte koppla; ägaren kopplar med vndy_link_machine (samma regel som
    // "Ny automat hittad"). Samma koppling igen går bra, en annan automat inte.
    const refiller = await createMember(st.orgId, "refiller");
    const denied = await asUser(refiller, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_test1', ${st.machineId}::uuid)`,
        ),
      ),
    );
    expect(denied.code).toBe("42501");
    for (let i = 0; i < 2; i += 1) {
      const linkedId = await asUser(st.owner, (tx) =>
        tx.execute(
          sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_test1', ${st.machineId}::uuid) as id`,
        ),
      );
      expect(Array.from(linkedId)[0]).toMatchObject({ id: expect.any(String) });
    }
    const missing = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_finns_inte', ${st.machineId}::uuid)`,
        ),
      ),
    );
    expect(missing.code).toBe("P0002");
    const linked = await ordersOf(st.orgId);
    expect(linked.every((o) => o.machine_id === st.machineId)).toBe(true);
    expect(linked.filter((o) => o.title !== null).every((o) => o.sale_events === 1)).toBe(true);

    const r = await st.poll();
    expect(r.ok).toBe(true);
    expect(r.stock?.counts).toBeGreaterThan(0);
    expect(await level(st, st.titleA)).toBe(5);
    expect(await level(st, st.titleB)).toBe(3);
    // Facknumren följer med till bilden av automaten (glasfronten).
    const fill = await one<{
      fill: { title_id: string; slot_nos: number[]; empty_slot_nos: number[] }[];
    }>(
      db(),
      sql`select awish_fill as fill from public.stock_locations
          where organization_id = ${st.orgId}::uuid and id = ${st.locationId}::uuid`,
    );
    expect(fill.fill.find((f) => f.title_id === st.titleA)).toMatchObject({
      channels: 1,
      slot_nos: [1],
      empty_slot_nos: [],
    });
    expect(fill.fill.find((f) => f.title_id === st.titleB)).toMatchObject({ slot_nos: [2] });

    const events = await rows<{ kind: string; source: string | null; location_id: string }>(
      db(),
      sql`select kind::text as kind, source, location_id::text as location_id
          from public.stock_events where organization_id = ${st.orgId}::uuid`,
    );
    // Bara automatens plats: inga avdrag från lagret.
    expect(events.every((e) => e.location_id === st.locationId)).toBe(true);
    expect(events.filter((e) => e.kind === "count").every((e) => e.source === "vndy")).toBe(true);
    expect(new Set(events.map((e) => e.kind))).toEqual(new Set(["sale", "count"]));
    // Inga saknade köp (inga preliminära order från saldot).
    const gaps = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.orders
          where organization_id = ${st.orgId}::uuid and stock_gap_from is not null`,
    );
    expect(gaps.n).toBe(0);

    // Samma antal igen: inga nya inventeringar.
    const again = await st.poll();
    expect(again.stock?.counts).toBe(0);
  });

  it("ett väntande köp blir order när det levererats", async () => {
    const t = st.fake.transactions.get("vm_test1")!.find((x) => x.tradeNo === "quote_wait")!;
    t.status = "DISPENSED";
    t.completedAt = t.createdAt + 20;
    await st.poll();
    const o = (await ordersOf(st.orgId)).find((x) => x.external_id === "quote_wait:1:1");
    expect(o).toMatchObject({ amount_ore: 7900, title: "Vara A", test: false, sale_events: 1 });
  });

  it("återbetalt efter inläsningen: räknas inte i intäkten, packet är fortfarande borta", async () => {
    const t = st.fake.transactions.get("vm_test1")!.find((x) => x.tradeNo === "quote_wait")!;
    t.status = "REFUNDED";
    await st.poll();
    const o = (await ordersOf(st.orgId)).find((x) => x.external_id === "quote_wait:1:1");
    expect(o).toMatchObject({ test: true, sale_events: 1 });
    const v = await one<{ outcome: string; refunded_at: Date | null }>(
      db(),
      sql`select outcome, refunded_at from public.vndy_transactions
          where data_source_id = ${st.sourceId}::uuid and trade_no = 'quote_wait'`,
    );
    expect(v.outcome).toBe("refunded");
    expect(v.refunded_at).not.toBeNull();
  });

  it("standard (påslaget): påfyllningen skickas med det gamla antalet och en nyckel", async () => {
    const calls = st.fake.calls.length;
    await appEvent(st, st.titleA, "refill", 3);
    expect(await level(st, st.titleA)).toBe(8);
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.status).toBe("done");
    expect(r.machines[0]).toMatchObject({
      machineId: st.machineId,
      status: "pushed",
      slotsUpdated: 1,
    });
    expect(slotQty(st, 1)).toBe(8);
    const writes = st.fake.calls.slice(calls).filter((c) => c.method !== "GET");
    expect(writes).toEqual([
      expect.objectContaining({
        method: "PUT",
        path: "/api/v1/machines/vm_test1/slots/1/stock",
        body: { quantity: 8, expectedQuantity: 5 },
        idempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,128}$/),
      }),
    ]);
    const push = await one<{ status: string; slots_updated: number }>(
      db(),
      sql`select status, slots_updated from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(push).toEqual({ status: "ok", slots_updated: 1 });
    // Nästa läsning: samma antal, ingen ny inventering och inget ur lagret.
    const out = await warehouseOut(st);
    const again = await st.poll();
    expect(again.stock?.counts).toBe(0);
    expect(await warehouseOut(st)).toBe(out);
    expect(await level(st, st.titleA)).toBe(8);
  });

  it("ett köp mitt i sändningen (409): köpen och facken läses om, antalet stämmer", async () => {
    // Vndys tider är hela sekunder: köpet ska ligga efter inventeringen från förra läsningen.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const ordersBefore = (await ordersOf(st.orgId)).length;
    await appEvent(st, st.titleA, "refill", 2);
    expect(await level(st, st.titleA)).toBe(10);
    st.fake.sellBeforeNextWrite = { machineId: "vm_test1", slotNo: 1 };
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.machines[0]?.status).toBe("pushed");
    // Köpet är en order och har dragits från saldot; facket fick saldot.
    expect((await ordersOf(st.orgId)).length).toBe(ordersBefore + 1);
    expect(await level(st, st.titleA)).toBe(9);
    expect(slotQty(st, 1)).toBe(9);
    // Två skrivningar: 8 → 10 (409, köpet gjorde facket 7), sedan 7 → 9 med en ny nyckel.
    const puts = st.fake.calls.filter((c) => c.method === "PUT").slice(-2);
    expect(puts.map((c) => c.body)).toEqual([
      { quantity: 10, expectedQuantity: 8 },
      { quantity: 9, expectedQuantity: 7 },
    ]);
    expect(puts[0]!.idempotencyKey).not.toBe(puts[1]!.idempotencyKey);
  });

  it("timeout: samma nyckel en gång till, Vndy svarar samma sak, ingen dubbel påfyllning", async () => {
    await appEvent(st, st.titleA, "refill", 2);
    expect(await level(st, st.titleA)).toBe(11);
    const applied = st.fake.appliedWrites;
    const calls = st.fake.calls.length;
    st.fake.dropNextWriteResponse = true;
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    const puts = st.fake.calls.slice(calls).filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[0]!.body).toEqual({ quantity: 11, expectedQuantity: 9 });
    expect(puts[1]!.body).toEqual(puts[0]!.body);
    expect(puts[1]!.idempotencyKey).toBe(puts[0]!.idempotencyKey);
    expect(st.fake.appliedWrites).toBe(applied + 1);
    expect(slotQty(st, 1)).toBe(11);
    expect(await level(st, st.titleA)).toBe(11);
  });

  it("ett andra 409 (köp igen): väntar med tydligt besked, cron skickar rätt antal sedan", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await appEvent(st, st.titleA, "refill", 1);
    expect(await level(st, st.titleA)).toBe(12);
    st.fake.sellBeforeNextWrite = { machineId: "vm_test1", slotNo: 1, times: 2 };
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.machines[0]).toMatchObject({ status: "error" });
    expect(r.machines[0]?.error).toMatch(/igen/);
    const failed = await one<{
      status: string;
      error_kind: string;
      next_attempt_at: Date;
      lanes: { slotNo: number; ok: boolean; error?: string; current?: number }[];
    }>(
      db(),
      sql`select status, error_kind, next_attempt_at, lanes from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(failed.status).toBe("failed");
    expect(failed.error_kind).toBe("conflict");
    expect(new Date(failed.next_attempt_at).getTime()).toBeLessThan(Date.now() + 6 * 60_000);
    expect(failed.lanes.map((l) => [l.slotNo, l.ok, l.error, l.current])).toEqual([
      [1, false, "conflict", 10],
      [1, false, "conflict", 9],
    ]);
    // Vndy: 11 − två köp = 9, inget skrivet. Saldot hålls kvar (påfyllningen försvinner inte).
    expect(slotQty(st, 1)).toBe(9);
    expect(await level(st, st.titleA)).toBe(11);
    const later = new Date(Date.now() + 6 * 60_000);
    expect((await dueVndyRetries(db(), later)).some((d) => d.machineId === st.machineId)).toBe(
      true,
    );
    const retried = await retryPendingVndyPushes({
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
      now: () => later,
      deadlineAt: Date.now() + 30_000,
    });
    expect(retried).toMatchObject({ tried: 1, cleared: 1 });
    // Båda köpen är order och avdragna; påfyllningen (+1) är med en gång.
    expect(await level(st, st.titleA)).toBe(10);
    expect(slotQty(st, 1)).toBe(10);
  });

  it("ett antal över 999 skickas aldrig: titeln väntar med ett tydligt fel, saldot står kvar", async () => {
    const calls = st.fake.calls.length;
    await appEvent(st, st.titleA, "count", 1500);
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.machines[0]?.status).toBe("error");
    expect(r.machines[0]?.error).toMatch(/Vara A.*999/);
    expect(st.fake.calls.slice(calls).filter((c) => c.method === "PUT")).toEqual([]);
    expect(slotQty(st, 1)).toBe(10);
    const failed = await one<{ status: string; error_kind: string }>(
      db(),
      sql`select status, error_kind from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(failed).toEqual({ status: "failed", error_kind: "rejected" });
    // Saldot (1500) skrivs inte över av Vndys 10 medan titeln väntar.
    await st.poll();
    expect(await level(st, st.titleA)).toBe(1500);
    // Rättat i appen (inventering 10): Vndy har redan 10, inget skrivs och inget väntar.
    await appEvent(st, st.titleA, "count", 10);
    const fixed = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(fixed.machines[0]?.status).toBe("nothing");
    expect(slotQty(st, 1)).toBe(10);
    expect(st.fake.calls.slice(calls).filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("saknad skrivadress: väntar, appens antal hålls kvar, cron försöker igen", async () => {
    st.fake.writes = "missing";
    await appEvent(st, st.titleB, "refill", 4);
    expect(await level(st, st.titleB)).toBe(7);
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(r.machines[0]).toMatchObject({ status: "error" });
    expect(r.machines[0]?.error).not.toContain(TOKEN);
    const failed = await one<{
      status: string;
      error_kind: string;
      next_attempt_at: Date;
      error: string;
    }>(
      db(),
      sql`select status, error_kind, next_attempt_at, error from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(failed.status).toBe("failed");
    expect(failed.error_kind).toBe("not_supported");
    expect(new Date(failed.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(slotQty(st, 2)).toBe(3);

    // Vndys 3 skriver inte över appens 7 medan sändningen väntar.
    const polled = await st.poll();
    expect(polled.stock?.heldBack).toBeGreaterThan(0);
    expect(await level(st, st.titleB)).toBe(7);

    // Cron: inte än, men efter väntetiden.
    expect((await dueVndyRetries(db(), new Date())).some((d) => d.machineId === st.machineId)).toBe(
      false,
    );
    const later = new Date(Date.now() + 61 * 60_000);
    expect((await dueVndyRetries(db(), later)).some((d) => d.machineId === st.machineId)).toBe(
      true,
    );
    st.fake.writes = "ok";
    const retried = await retryPendingVndyPushes({
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
      now: () => later,
      deadlineAt: Date.now() + 30_000,
    });
    expect(retried.tried).toBeGreaterThanOrEqual(1);
    expect(retried.cleared).toBeGreaterThanOrEqual(1);
    expect(slotQty(st, 2)).toBe(7);
  });

  it("en väntande sändning syns i kortet och för vakten; Försök igen (ägaren) skickar den", async () => {
    st.fake.writes = "missing";
    await appEvent(st, st.titleB, "refill", 1);
    const failed = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(failed.machines[0]?.status).toBe("error");
    const panel = await loadVndyPanelFor(await st.viewer());
    const row = panel.source?.machines.find((m) => m.machine?.id === st.machineId);
    expect(row?.lastPush?.status).toBe("failed");
    const facts = await loadVndyFacts(db(), st.orgId);
    expect(facts[0]?.pushPendingSince).toHaveLength(1);

    const refiller = await createMember(st.orgId, "refiller");
    await expect(
      retryVndyPushFor(
        await viewerFor(refiller, st.orgId),
        { machineId: st.machineId },
        { serviceDb: db(), connect: st.connect, env: PUSH_ON },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);

    st.fake.writes = "ok";
    const r = await retryVndyPushFor(
      await st.viewer(),
      { machineId: st.machineId },
      { serviceDb: db(), connect: st.connect, env: PUSH_ON },
    );
    expect(r).toEqual({ ok: true, message: "Skickat till Vndy (1 fack)." });
    expect(slotQty(st, 2)).toBe(8);
    expect((await loadVndyFacts(db(), st.orgId))[0]?.pushPendingSince).toEqual([]);
    // Tillbaka till 7 för testerna nedan.
    await appEvent(st, st.titleB, "count", 7);
    await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: PUSH_ON,
    });
    expect(slotQty(st, 2)).toBe(7);
  });

  it("Fyll på och Lager: Vndy-automaten går till Vndy, beskedet säger Vndy", async () => {
    await appEvent(st, st.titleB, "refill", 1);
    const pushAwish = vi.fn();
    const v = await st.viewer();
    const actor = { organizationId: st.orgId, user: v.user };
    const r = await pushSavedMachines(actor, [st.machineId], {
      serviceDb: db(),
      push: pushAwish as never,
      vndy: { connect: st.connect, env: PUSH_ON },
    });
    expect(pushAwish).not.toHaveBeenCalled();
    expect(r?.state).toBe("sent");
    expect(r?.message).toContain("Vndy");
    expect(r?.message).not.toContain("Awish");
    expect(slotQty(st, 2)).toBe(8);

    // Inventering: det räknade antalet, med Vndys antal som det gamla.
    await appEvent(st, st.titleB, "count", 6);
    const after = await pushSavedMachines(actor, [st.machineId], {
      serviceDb: db(),
      push: pushAwish as never,
      vndy: { connect: st.connect, env: PUSH_ON },
    });
    expect(after?.state).toBe("sent");
    expect(after?.message).toBe("Sparat och skickat till Vndy (1 fack).");
    expect(slotQty(st, 2)).toBe(6);
    expect(st.fake.calls.at(-1)).toMatchObject({
      method: "PUT",
      body: { quantity: 6, expectedQuantity: 8 },
    });

    // Påfyllaren: samma besked, utan kronor; sändningarna (facken, antalen) har inga kronor.
    const refiller = await createMember(st.orgId, "refiller");
    await appEvent(st, st.titleB, "refill", 2);
    const own = await pushSavedMachines(
      { organizationId: st.orgId, user: { userId: refiller.id, email: refiller.email } },
      [st.machineId],
      { serviceDb: db(), push: pushAwish as never, vndy: { connect: st.connect, env: PUSH_ON } },
    );
    expect(own?.state).toBe("sent");
    expect(JSON.stringify(own)).not.toMatch(/\bkr\b|öre|129|7900|12900/);
    expect(slotQty(st, 2)).toBe(8);
    const lanes = await one<{ lanes: unknown }>(
      db(),
      sql`select lanes from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(JSON.stringify(lanes.lanes)).not.toMatch(/price|ore|kr/i);
  });

  it("VNDY_PUSH_ENABLED=false: inget skickas, beskedet säger det, Vndy ikapp gäller", async () => {
    const calls = st.fake.calls.length;
    await appEvent(st, st.titleB, "refill", 2);
    expect(await level(st, st.titleB)).toBe(10);
    const v = await st.viewer();
    const pushAwish = vi.fn();
    const r = await pushSavedMachines({ organizationId: st.orgId, user: v.user }, [st.machineId], {
      serviceDb: db(),
      push: pushAwish as never,
      vndy: { connect: st.connect, env: PUSH_OFF },
    });
    expect(pushAwish).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      state: "manual",
      message: VNDY_MANUAL_MESSAGE,
      manualMachineIds: [st.machineId],
    });
    expect(r?.message).not.toMatch(/skickat/i);
    expect(st.fake.calls.slice(calls).filter((c) => c.method !== "GET")).toEqual([]);
    expect(
      (
        await pushStockToVndy(st.orgId, [st.machineId], {
          serviceDb: db(),
          connect: st.connect,
          env: PUSH_OFF,
        })
      ).status,
    ).toBe("off");
    // Påfyllningen hålls kvar tills den fyllts i hos Vndy: Vndys 8 skriver inte över 10, och
    // inget dras ur lagret när Vndy sedan visar 10 (samma pack dras aldrig två gånger).
    const pollOff = () =>
      pollVndySource({ db: db(), connect: st.connect, env: PUSH_OFF }, st.sourceId, {
        force: true,
      });
    const held = await pollOff();
    expect(held.stock?.heldBack).toBeGreaterThan(0);
    expect(await level(st, st.titleB)).toBe(10);
    st.fake.slots.get("vm_test1")!.find((x) => x.slotNo === 2)!.quantity = 10;
    const out = await warehouseOut(st);
    await pollOff();
    expect(await level(st, st.titleB)).toBe(10);
    expect(await warehouseOut(st)).toBe(out);
    expect(st.fake.calls.slice(calls).filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("VNDY_PUSH_ENABLED=nej: inget skickas", async () => {
    const calls = st.fake.calls.length;
    await appEvent(st, st.titleA, "refill", 1);
    const r = await pushStockToVndy(st.orgId, [st.machineId], {
      serviceDb: db(),
      connect: st.connect,
      env: { VNDY_PUSH_ENABLED: "nej" },
    });
    expect(r.status).toBe("off");
    expect(st.fake.calls.length).toBe(calls);
  });

  it("varor: ny titel med varans namn och ägarens val ger orderna titeln", async () => {
    const v = await st.viewer();
    const created = await mapVndyProductFor(
      v,
      { productId: "p_x", titleId: "new" },
      { serviceDb: db() },
    );
    expect(created.retitled).toBe(1);
    const o = (await ordersOf(st.orgId)).find((x) => x.external_id === "quote_unknown:1:1");
    expect(o).toMatchObject({ title: "Okänd sak", sale_events: 1 });

    // Ägaren väljer en annan titel för Vara B: orderna följer, och synken ändrar inte valet.
    const other = await asUser(st.owner, (tx) =>
      tx.insert(s.titles).values({ organizationId: st.orgId, name: "Vara B (box)" }).returning(),
    );
    const moved = await mapVndyProductFor(
      v,
      { productId: "p_b", titleId: other[0]!.id },
      { serviceDb: db() },
    );
    expect(moved.retitled).toBe(2);
    await st.poll();
    const p = await one<{ title_id: string; match: string }>(
      db(),
      sql`select title_id::text as title_id, match from public.vndy_products
          where data_source_id = ${st.sourceId}::uuid and product_id = 'p_b'`,
    );
    expect(p).toEqual({ title_id: other[0]!.id, match: "manual" });

    const refiller = await createMember(st.orgId, "refiller");
    await expect(
      mapVndyProductFor(
        await viewerFor(refiller, st.orgId),
        { productId: "p_b", titleId: null },
        { serviceDb: db() },
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("RLS: påfyllaren och läsaren ser inga köp, kronor eller sändningar", async () => {
    const refiller = await createMember(st.orgId, "refiller");
    const viewer = await createMember(st.orgId, "viewer");
    const outsider = await createUser();
    const count = (u: TestUser, table: string) =>
      asUser(u, (tx) =>
        one<{ n: number }>(
          tx,
          sql`select count(*)::int as n from ${sql.raw(`public.${table}`)}
              where organization_id = ${st.orgId}::uuid`,
        ),
      ).then((r) => r.n);
    for (const table of [
      "vndy_transactions",
      "vndy_products",
      "vndy_lanes",
      "vndy_order_products",
    ]) {
      expect(await count(st.owner, table), table).toBeGreaterThan(0);
      expect(await count(refiller, table), table).toBe(0);
      expect(await count(viewer, table), table).toBe(0);
      expect(await count(outsider, table), table).toBe(0);
    }
    // Sändningarna: bara ägare och admin (servern läser dem med systemrollen).
    expect(await count(st.owner, "vndy_pushes")).toBeGreaterThan(0);
    expect(await count(refiller, "vndy_pushes")).toBe(0);
    expect(await count(viewer, "vndy_pushes")).toBe(0);
    expect(await count(outsider, "vndy_pushes")).toBe(0);
    // Påfyllaren ser inte datakällan (config); ingen klient kan skriva köp eller order från Vndy.
    expect(await count(refiller, "data_sources")).toBe(0);
    const forged = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.orders (organization_id, data_source_id, external_id,
                         raw_title, ordered_at, amount_ore, source_hash)
                       values (${st.orgId}::uuid, ${st.sourceId}::uuid, 'falsk:1:1', 'Vara A',
                         now(), 7900, 'falsk')`),
      ),
    );
    expect(forged.ok).toBe(false);
    const forgedTx = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.vndy_products set title_id = null, match = null
                       where organization_id = ${st.orgId}::uuid`),
      ),
    );
    expect(forgedTx.ok ? 0 : forgedTx.code).toBe("42501");
  });

  const pollOff = () =>
    pollVndySource({ db: db(), connect: st.connect, env: {} }, st.sourceId, { force: true });
  const slot = (slotNo: number) => st.fake.slots.get("vm_test1")!.find((x) => x.slotNo === slotNo)!;

  it("påfyllning bara i Vndy: inventering, och ökningen dras ur vårt lager (som Awish)", async () => {
    // Vndy ikapp med saldot först (avslutar en kvarhållen ändring från appen).
    slot(1).quantity = (await level(st, st.titleA))!;
    await pollOff();
    const before = (await level(st, st.titleA))!;
    const out = await warehouseOut(st);
    slot(1).quantity = before + 3;
    const r = await pollOff();
    expect(r.ok).toBe(true);
    expect(await level(st, st.titleA)).toBe(before + 3);
    expect(await warehouseOut(st)).toBe(out + 3);
    const note = await one<{ note: string; location_id: string }>(
      db(),
      sql`select note, location_id::text as location_id from public.stock_events
          where organization_id = ${st.orgId}::uuid and source = 'vndy' and kind = 'adjustment'
          order by created_at desc limit 1`,
    );
    expect(note.note).toMatch(/^Vndy-påfyllning BL-001/);
    expect(note.location_id).not.toBe(st.locationId);
    // Samma antal igen: inget nytt uttag.
    await pollOff();
    expect(await warehouseOut(st)).toBe(out + 3);
  });

  it("tomt svar eller fack utan antal: inget räknas ner till 0, facken står kvar", async () => {
    const saved = st.fake.slots.get("vm_test1")!.map((x) => ({ ...x }));
    const a = await level(st, st.titleA);
    const events = async () =>
      (
        await one<{ n: number }>(
          db(),
          sql`select count(*)::int as n from public.stock_events
              where organization_id = ${st.orgId}::uuid and kind = 'count'`,
        )
      ).n;
    const lanes = async () =>
      rows<{ slot_no: number; quantity: number }>(
        db(),
        sql`select slot_no, quantity from public.vndy_lanes
            where organization_id = ${st.orgId}::uuid order by slot_no`,
      );
    const n0 = await events();
    const lanes0 = await lanes();
    st.fake.slots.set("vm_test1", []);
    const r = await pollOff();
    expect(r.ok).toBe(true);
    expect(await events()).toBe(n0);
    expect(await level(st, st.titleA)).toBe(a);
    expect(await lanes()).toEqual(lanes0);

    // Ett fack utan antal: titeln i facket inventeras inte, inget räknas ner.
    st.fake.slots.set(
      "vm_test1",
      saved.map((x) => (x.slotNo === 1 ? { ...x, quantity: null } : x)),
    );
    await pollOff();
    expect(await level(st, st.titleA)).toBe(a);
    expect((await lanes()).find((l) => l.slot_no === 1)).toEqual(
      lanes0.find((l) => l.slot_no === 1),
    );
    st.fake.slots.set("vm_test1", saved);
  });

  it("NEEDS_REFUND: bara de utlämnade packen blir order; okänt väntar tills slutstatus", async () => {
    const t = sec(new Date()) - 60;
    const item = { slotNo: 1, productId: "p_a", name: "Vara A", price: 7900, quantity: 2 };
    const list = st.fake.transactions.get("vm_test1")!;
    list.push(
      // Ett av två pack kom ut.
      {
        tradeNo: "quote_nr_part",
        status: "NEEDS_REFUND",
        createdAt: t,
        totalAmount: 15800,
        unitsDelivered: 1,
        deliveredAny: true,
        items: [item],
      },
      // Inget pack kom ut.
      {
        tradeNo: "quote_nr_none",
        status: "NEEDS_REFUND",
        createdAt: t + 1,
        totalAmount: 7900,
        deliveredAny: false,
        items: [{ ...item, quantity: 1 }],
      },
      // Okänt hur många som kom ut: väntar.
      {
        tradeNo: "quote_nr_unknown",
        status: "NEEDS_REFUND",
        createdAt: t + 2,
        totalAmount: 15800,
        items: [item],
      },
      // Betalningen inte klar: väntar (läses om).
      {
        tradeNo: "quote_nr_wait",
        status: "PAY_PENDING",
        createdAt: t + 3,
        totalAmount: 7900,
        items: [{ ...item, quantity: 1 }],
      },
    );
    await pollOff();
    const nrOrders = async () =>
      (await ordersOf(st.orgId))
        .filter((o) => o.external_id.startsWith("quote_nr"))
        .map((o) => [o.external_id, o.amount_ore, o.test, o.sale_events]);
    expect(await nrOrders()).toEqual([["quote_nr_part:1:1", 7900, false, 1]]);
    const txs = () =>
      rows<{ trade_no: string; outcome: string; delivered_units: number | null }>(
        db(),
        sql`select trade_no, outcome, delivered_units from public.vndy_transactions
            where data_source_id = ${st.sourceId}::uuid and trade_no like 'quote_nr%'
            order by trade_no`,
      );
    expect(await txs()).toEqual([
      { trade_no: "quote_nr_none", outcome: "skipped", delivered_units: 0 },
      { trade_no: "quote_nr_part", outcome: "imported", delivered_units: 1 },
      { trade_no: "quote_nr_unknown", outcome: "pending", delivered_units: null },
      { trade_no: "quote_nr_wait", outcome: "pending", delivered_units: null },
    ]);
    expect((await loadVndyPanelFor(await st.viewer())).source?.needsRefund).toBe(1);

    // Samma läsning igen: inget nytt.
    await pollOff();
    expect(await nrOrders()).toEqual([["quote_nr_part:1:1", 7900, false, 1]]);

    // Vndy visar antalet senare (beloppet som ska betalas tillbaka): ett pack kom ut.
    const unknown = list.find((x) => x.tradeNo === "quote_nr_unknown")!;
    unknown.owedNow = 7900;
    await pollOff();
    expect(await nrOrders()).toEqual([
      ["quote_nr_part:1:1", 7900, false, 1],
      ["quote_nr_unknown:1:1", 7900, false, 1],
    ]);
    // Till sist lämnades båda ut (Vndy: "Mark as delivered"): det andra packet räknas också.
    unknown.status = "DISPENSED";
    delete unknown.owedNow;
    await pollOff();
    expect(await nrOrders()).toEqual([
      ["quote_nr_part:1:1", 7900, false, 1],
      ["quote_nr_unknown:1:1", 7900, false, 1],
      ["quote_nr_unknown:1:2", 7900, false, 1],
    ]);
    expect((await loadVndyPanelFor(await st.viewer())).source?.needsRefund).toBe(0);

    // Vndy betalar tillbaka resten: orderna för det utlämnade packet står kvar.
    list.find((x) => x.tradeNo === "quote_nr_part")!.status = "REFUNDED";
    list.find((x) => x.tradeNo === "quote_nr_none")!.status = "REFUNDED";
    await pollOff();
    expect((await nrOrders()).slice(0, 1)).toEqual([["quote_nr_part:1:1", 7900, false, 1]]);
    const after = await txs();
    expect(after.find((x) => x.trade_no === "quote_nr_part")).toMatchObject({
      outcome: "refunded",
    });
    expect(after.find((x) => x.trade_no === "quote_nr_none")).toMatchObject({
      outcome: "skipped",
    });
  });

  it("ett köp som aldrig blir klart läses inte om efter 30 dagar (stale, syns i kortet)", async () => {
    const sm = await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.source_machines
          where data_source_id = ${st.sourceId}::uuid and external_id = 'vm_test1'`,
    );
    const now = new Date();
    expect(
      await oldestPendingVndy(db(), st.orgId, sm.id, { now, maxAgeS: VNDY_PENDING_MAX_S }),
    ).not.toBeNull();
    const later = new Date(now.getTime() + (VNDY_PENDING_MAX_S + 3600) * 1000);
    expect(
      await oldestPendingVndy(db(), st.orgId, sm.id, { now: later, maxAgeS: VNDY_PENDING_MAX_S }),
    ).toBeNull();
    const panel = await loadVndyPanelFor(await st.viewer());
    expect(panel.source?.stale).toBeGreaterThan(0);
    expect(panel.source?.needsRefund).toBe(0);
  });

  it("testköp (simulated) räknas inte i intäkten; en simulerad automat ger inga köp", async () => {
    const t = sec(new Date()) - 30;
    st.fake.transactions.get("vm_test1")!.push({
      tradeNo: "quote_sim",
      status: "DISPENSED",
      paymentMethod: "simulated",
      createdAt: t,
      completedAt: t + 5,
      totalAmount: 7900,
      items: [{ slotNo: 1, productId: "p_a", name: "Vara A", price: 7900 }],
    });
    st.fake.machines.push({ id: "vm_sim", vmNumber: "9999", isSimulated: true });
    st.fake.transactions.set("vm_sim", [
      {
        tradeNo: "quote_sim_machine",
        status: "DISPENSED",
        createdAt: t,
        completedAt: t + 5,
        totalAmount: 7900,
        items: [{ slotNo: 1, productId: "p_a", name: "Vara A", price: 7900 }],
      },
    ]);
    await pollOff();
    const o = (await ordersOf(st.orgId)).find((x) => x.external_id === "quote_sim:1:1");
    expect(o).toMatchObject({ test: true, sale_events: 1, payment_method: "Testköp (Vndy)" });
    const sim = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.vndy_transactions
          where data_source_id = ${st.sourceId}::uuid and trade_no = 'quote_sim_machine'`,
    );
    expect(sim.n).toBe(0);
    expect(st.fake.calls.some((c) => c.path === "/api/v1/machines/vm_sim/transactions")).toBe(
      false,
    );
  });
});

describe("Sändningen till Vndy: aldrig dubbelt, aldrig borttappat", () => {
  let st: Setup;
  const deps = () => ({ serviceDb: db(), connect: st.connect, env: PUSH_ON });
  const puts = (from: number) => st.fake.calls.slice(from).filter((c) => c.method === "PUT");

  beforeAll(async () => {
    st = await setup({ code: "BL-201" });
    st.fake.machines.push({ id: "vm_test1", vmNumber: "2001" });
    st.fake.slots.set("vm_test1", [
      { slotNo: 1, quantity: 5, productId: "p_a", name: "Vara A", price: 7900 },
      { slotNo: 2, quantity: 3, productId: "p_b", name: "Vara B", price: 12900 },
    ]);
    st.sourceId = (
      await saveVndyTokenFor(await st.viewer(), { token: TOKEN }, { serviceDb: db() })
    ).dataSourceId;
    expect((await st.poll()).ok).toBe(true);
    await asUser(st.owner, (tx) =>
      tx.execute(
        sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_test1', ${st.machineId}::uuid)`,
      ),
    );
    expect((await st.poll()).ok).toBe(true);
    expect(await level(st, st.titleA)).toBe(5);
    expect(await level(st, st.titleB)).toBe(3);
    // Inventeringarna från Vndy ska ligga före ändringarna i testerna (hela sekunder).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("bara titlar som ändrats i appen skrivs; en påfyllning i Vndy av en annan titel står kvar", async () => {
    // Någon fyller på Vara B i Vndys egen admin (3 → 10), appen fyller på Vara A (+3).
    st.fake.slots.get("vm_test1")!.find((x) => x.slotNo === 2)!.quantity = 10;
    await appEvent(st, st.titleA, "refill", 3);
    const calls = st.fake.calls.length;
    const r = await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(puts(calls).map((c) => c.path)).toEqual(["/api/v1/machines/vm_test1/slots/1/stock"]);
    expect(slotQty(st, 1)).toBe(8);
    expect(slotQty(st, 2)).toBe(10);
    // Nästa läsning tar in Vndys påfyllning av Vara B.
    await st.poll();
    expect(await level(st, st.titleB)).toBe(10);
    expect(await level(st, st.titleA)).toBe(8);
  });

  it("två sändningar samtidigt: påfyllningen läggs till en gång", async () => {
    await appEvent(st, st.titleA, "refill", 2);
    expect(await level(st, st.titleA)).toBe(10);
    const applied = st.fake.appliedWrites;
    const [a, b] = await Promise.all([
      pushStockToVndy(st.orgId, [st.machineId], deps()),
      pushStockToVndy(st.orgId, [st.machineId], deps()),
    ]);
    expect([a.machines[0]?.status, b.machines[0]?.status].sort()).toEqual(["nothing", "pushed"]);
    expect(st.fake.appliedWrites).toBe(applied + 1);
    expect(slotQty(st, 1)).toBe(10);
    expect(await level(st, st.titleA)).toBe(10);
  });

  it("en ändring som sparas mitt i sändningen hålls kvar och skickas sedan (cron)", async () => {
    await appEvent(st, st.titleB, "refill", 1);
    // Mitt i sändningen (före skrivningen av Vara B): en påfyllning av Vara A sparas.
    st.fake.beforeNextWrite = () => appEvent(st, st.titleA, "refill", 1);
    const calls = st.fake.calls.length;
    const r = await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(puts(calls).map((c) => c.body)).toEqual([{ quantity: 11, expectedQuantity: 10 }]);
    expect(await level(st, st.titleA)).toBe(11);
    expect(slotQty(st, 1)).toBe(10);
    // Vndys 10 skriver inte över appens 11 (påfyllningen är inte skickad).
    const polled = await st.poll();
    expect(polled.stock?.heldBack).toBeGreaterThan(0);
    expect(await level(st, st.titleA)).toBe(11);
    // Cron tar automaten (ingen sändning har planerats efter ändringen).
    expect((await dueVndyRetries(db(), new Date())).some((d) => d.machineId === st.machineId)).toBe(
      false,
    );
    const later = new Date(Date.now() + 3 * 60_000);
    expect((await dueVndyRetries(db(), later)).some((d) => d.machineId === st.machineId)).toBe(
      true,
    );
    const retried = await retryPendingVndyPushes({
      ...deps(),
      now: () => later,
      deadlineAt: Date.now() + 30_000,
    });
    expect(retried).toMatchObject({ tried: 1, cleared: 1 });
    expect(slotQty(st, 1)).toBe(11);
    expect(slotQty(st, 2)).toBe(11);
  });

  it("inventering och ett köp under sändningen (409): det räknade antalet minus köpet", async () => {
    await appEvent(st, st.titleA, "count", 7);
    // Köpet ska ligga efter inventeringen (Vndys tider är hela sekunder).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    st.fake.sellBeforeNextWrite = { machineId: "vm_test1", slotNo: 1 };
    const calls = st.fake.calls.length;
    const r = await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(r.machines[0]?.status).toBe("pushed");
    expect(puts(calls).map((c) => c.body)).toEqual([
      { quantity: 7, expectedQuantity: 11 },
      { quantity: 6, expectedQuantity: 10 },
    ]);
    expect(await level(st, st.titleA)).toBe(6);
    expect(slotQty(st, 1)).toBe(6);
  });

  it("svinn och ångra i en Vndy-automat sänker facket direkt", async () => {
    const v = await st.viewer();
    const actor = { organizationId: st.orgId, user: v.user };
    await appEvent(st, st.titleB, "waste", -2);
    expect(await level(st, st.titleB)).toBe(9);
    const waste = await pushVndyAfterChange(actor, [st.machineId], {
      serviceDb: db(),
      vndy: { connect: st.connect, env: PUSH_ON },
    });
    expect(waste?.state).toBe("sent");
    expect(slotQty(st, 2)).toBe(9);

    // Ångra en påfyllning som redan skickats: Vndy får det lägre antalet.
    await appEvent(st, st.titleB, "refill", 3);
    await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(slotQty(st, 2)).toBe(12);
    await appEvent(st, st.titleB, "adjustment", -3);
    const lines = await recordUndoForAwish(
      actor,
      [{ machineId: st.machineId, titleId: st.titleB, units: 3 }],
      { serviceDb: db(), vndy: { connect: st.connect, env: PUSH_ON } },
    );
    expect(lines).toEqual([]);
    expect(slotQty(st, 2)).toBe(9);
    // Nästa läsning: ingen påfyllning enligt Vndy, inget ur lagret.
    const out = await warehouseOut(st);
    await st.poll();
    expect(await level(st, st.titleB)).toBe(9);
    expect(await warehouseOut(st)).toBe(out);
  });

  it("sparat men aldrig skickat (telefonen stängdes): automaten väntar och cron skickar", async () => {
    const v = await st.viewer();
    await appEvent(st, st.titleB, "refill", 2);
    await markAwishMachinesPending({ organizationId: st.orgId, user: v.user }, [st.machineId], {
      serviceDb: db(),
      vndy: { env: PUSH_ON },
    });
    const pending = await one<{ status: string; error_kind: string }>(
      db(),
      sql`select status, error_kind from public.vndy_pushes
          where organization_id = ${st.orgId}::uuid order by created_at desc limit 1`,
    );
    expect(pending).toEqual({ status: "failed", error_kind: "pending" });
    const later = new Date(Date.now() + 3 * 60_000);
    expect((await dueVndyRetries(db(), later)).some((d) => d.machineId === st.machineId)).toBe(
      true,
    );
    const retried = await retryPendingVndyPushes({
      ...deps(),
      now: () => later,
      deadlineAt: Date.now() + 30_000,
    });
    expect(retried).toMatchObject({ tried: 1, cleared: 1 });
    expect(slotQty(st, 2)).toBe(11);
  });

  it("en sändning som inte gick fram syns i Fyll på för påfyllaren (vndy_push_pending)", async () => {
    const refiller = await createMember(st.orgId, "refiller");
    const pendingFor = async (u: TestUser) =>
      (
        await asUser(u, (tx) =>
          tx.execute(
            sql`select machine_id::text as machine_id from public.vndy_push_pending(${st.orgId}::uuid)`,
          ),
        )
      ).map((r) => (r as { machine_id: string }).machine_id);
    expect(await pendingFor(refiller)).toEqual([]);
    st.fake.writes = "missing";
    await appEvent(st, st.titleB, "refill", 1);
    const r = await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(r.machines[0]?.status).toBe("error");
    expect(await pendingFor(refiller)).toEqual([st.machineId]);
    // Läsaren får inget.
    const viewer = await createMember(st.orgId, "viewer");
    const denied = await asUser(viewer, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`select * from public.vndy_push_pending(${st.orgId}::uuid)`),
      ),
    );
    expect(denied.code).toBe("42501");
    st.fake.writes = "ok";
    await pushStockToVndy(st.orgId, [st.machineId], deps());
    expect(await pendingFor(refiller)).toEqual([]);
    expect(slotQty(st, 2)).toBe(12);
  });
});

describe("token syns aldrig i fel", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup({ code: "BL-002" });
    st.fake.machines.push({ id: "vm_test1", vmNumber: "1002" });
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("fel token: 401 i läget, inte token; datakällan får status fel", async () => {
    const wrong = `vndy_${"Zz9".repeat(14)}`;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { dataSourceId } = await saveVndyTokenFor(
        await st.viewer(),
        { token: wrong },
        { serviceDb: db() },
      );
      st.sourceId = dataSourceId;
      const r = await st.poll();
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/401/);
      expect(r.message).not.toContain(wrong);
      await expect(
        testVndyConnectionFor(await st.viewer(), { serviceDb: db(), connect: st.connect }),
      ).rejects.toSatisfy((e: unknown) => !String((e as Error).message).includes(wrong));
      const ds = await one<{ config: string; status: string }>(
        db(),
        sql`select config::text as config, status::text as status from public.data_sources
            where id = ${dataSourceId}::uuid`,
      );
      expect(ds.config).not.toContain(wrong);
      expect(ds.status).toBe("error");
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(wrong);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("NEEDS_REFUND som räknats med hela köpet rättas vid nästa läsning", () => {
  let st: Setup;
  const now = new Date();
  const nowS = sec(now);
  const itemA = { slotNo: 1, productId: "p_a", name: "Vara A", price: 7900 };
  const itemB = { slotNo: 2, productId: "p_b", name: "Vara B", price: 12900 };
  // Fem dagar gammalt (utanför 48 timmar), och 40 dagar (utanför 30 dagar: läses inte om).
  const oldAt = nowS - 5 * 86_400;
  const ancientAt = nowS - 40 * 86_400;

  beforeAll(async () => {
    st = await setup({ code: "BL-005" });
    st.fake.machines.push({ id: "vm_refund", vmNumber: "3001" });
    st.fake.slots.set("vm_refund", [
      { slotNo: 1, quantity: 10, productId: "p_a", name: "Vara A", price: 7900 },
      { slotNo: 2, quantity: 10, productId: "p_b", name: "Vara B", price: 12900 },
    ]);
    // Först levererade (som orderna regeln 12–15 dec. 2026 skapade för hela köpet).
    st.fake.transactions.set("vm_refund", [
      {
        tradeNo: "quote_nr_ancient",
        status: "DISPENSED",
        createdAt: ancientAt,
        totalAmount: 7900,
        items: [itemA],
      },
      // Fyra pack, ett kom inte ut (129 kr ska betalas tillbaka).
      {
        tradeNo: "quote_nr_part",
        status: "DISPENSED",
        createdAt: oldAt,
        totalAmount: 41600,
        items: [
          { ...itemA, quantity: 2 },
          { ...itemB, quantity: 2 },
        ],
      },
      // Okänt hur många som kom ut; lämnas ut till sist.
      {
        tradeNo: "quote_nr_late",
        status: "DISPENSED",
        createdAt: oldAt + 10,
        totalAmount: 7900,
        items: [itemA],
      },
      // Okänt; Vndy betalar tillbaka.
      {
        tradeNo: "quote_nr_refund",
        status: "DISPENSED",
        createdAt: oldAt + 20,
        totalAmount: 12900,
        items: [itemB],
      },
      // Inget pack kom ut.
      {
        tradeNo: "quote_nr_none",
        status: "DISPENSED",
        createdAt: nowS - 3600,
        totalAmount: 12900,
        items: [itemB],
      },
      {
        tradeNo: "quote_recent",
        status: "DISPENSED",
        createdAt: nowS - 600,
        completedAt: nowS - 590,
        totalAmount: 7900,
        items: [itemA],
      },
    ]);
    const { dataSourceId } = await saveVndyTokenFor(
      await st.viewer(),
      { token: TOKEN },
      { serviceDb: db() },
    );
    st.sourceId = dataSourceId;
  });
  afterAll(async () => {
    await st.fake.close();
  });

  const pollAt = (at: Date) =>
    pollVndySource({ db: db(), connect: st.connect, env: {}, now: () => at }, st.sourceId, {
      force: true,
    });
  const lastSince = () =>
    Number(st.fake.calls.filter((c) => c.path.endsWith("/transactions")).at(-1)!.query.since);
  const machineState = async () =>
    (
      await one<{ m: Record<string, unknown> | null }>(
        db(),
        sql`select config #> '{vndy,machines,vm_refund}' as m from public.data_sources
            where id = ${st.sourceId}::uuid`,
      )
    ).m;
  const nrOrders = async () =>
    (await ordersOf(st.orgId))
      .filter((o) => o.external_id.startsWith("quote_nr"))
      .map((o) => [o.external_id, o.test]);
  const fake = (tradeNo: string) =>
    st.fake.transactions.get("vm_refund")!.find((x) => x.tradeNo === tradeNo)!;
  /**
   * Pack som köpet drog ur automatens saldo per titel: försäljningarna (−1 per order) och
   * rättelserna (adjustment, källan 'vndy', noteringen med köpet).
   */
  const drawn = async (): Promise<Record<string, number>> => {
    const r = await rows<{ k: string; n: number }>(
      db(),
      sql`with ev as (
            select split_part(o.external_id, ':', 1) as trade, e.title_id, e.quantity
            from public.stock_events e
            join public.orders o on o.organization_id = e.organization_id and o.id = e.order_id
            where e.organization_id = ${st.orgId}::uuid and e.kind = 'sale'
              and o.external_id like 'quote_nr%'
            union all
            select substring(a.note from '[(]köp ([^)]+)[)]'), a.title_id, a.quantity
            from public.stock_events a
            where a.organization_id = ${st.orgId}::uuid and a.kind = 'adjustment'
              and a.source = 'vndy' and a.location_id = ${st.locationId}::uuid
          )
          select ev.trade || ' ' || t.name as k, sum(ev.quantity)::int as n
          from ev join public.titles t on t.id = ev.title_id
          group by 1 order by 1`,
    );
    return Object.fromEntries(r.map((x) => [x.k, x.n]));
  };
  const txRow = (tradeNo: string) =>
    one<{ outcome: string; delivered_units: number | null; refund_open: boolean }>(
      db(),
      sql`select outcome, delivered_units, refund_open from public.vndy_transactions
          where data_source_id = ${st.sourceId}::uuid and trade_no = ${tradeNo}`,
    );

  it("orderna för pack som inte kom ut räknas inte och dras inte ur saldot", async () => {
    // Första gången: hela historiken; automaten kopplas (orderna får automaten och saldot).
    expect((await pollAt(now)).ok).toBe(true);
    await asUser(st.owner, (tx) =>
      tx.execute(
        sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_refund', ${st.machineId}::uuid)`,
      ),
    );
    expect(await nrOrders()).toEqual([
      ["quote_nr_ancient:1:1", false],
      ["quote_nr_late:1:1", false],
      ["quote_nr_none:1:1", false],
      ["quote_nr_part:1:1", false],
      ["quote_nr_part:1:2", false],
      ["quote_nr_part:2:1", false],
      ["quote_nr_part:2:2", false],
      ["quote_nr_refund:1:1", false],
    ]);
    expect(await drawn()).toEqual({
      "quote_nr_ancient Vara A": -1,
      "quote_nr_late Vara A": -1,
      "quote_nr_none Vara B": -1,
      "quote_nr_part Vara A": -2,
      "quote_nr_part Vara B": -2,
      "quote_nr_refund Vara B": -1,
    });

    // Som i produktionen: köpen står som NEEDS_REFUND men räknades med hela köpet.
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.vndy_transactions set vndy_status = 'NEEDS_REFUND'
            where data_source_id = ${st.sourceId}::uuid and trade_no like 'quote_nr%'`,
      ),
    );
    for (const t of st.fake.transactions.get("vm_refund")!) {
      if (t.tradeNo.startsWith("quote_nr")) t.status = "NEEDS_REFUND";
    }
    fake("quote_nr_part").owedNow = 12900;
    fake("quote_nr_none").deliveredAny = false;

    // Nästa läsning: fönstret går tillbaka till det äldsta räknade NEEDS_REFUND (inom 30 dagar).
    const r = await pollAt(now);
    expect(lastSince()).toBe(oldAt);
    expect(r.summary?.notDelivered).toBe(4);
    expect(await nrOrders()).toEqual([
      // Äldre än 30 dagar: läses inte om, står kvar.
      ["quote_nr_ancient:1:1", false],
      ["quote_nr_late:1:1", true],
      ["quote_nr_none:1:1", true],
      ["quote_nr_part:1:1", false],
      ["quote_nr_part:1:2", false],
      ["quote_nr_part:2:1", false],
      ["quote_nr_part:2:2", true],
      ["quote_nr_refund:1:1", true],
    ]);
    // Packen som inte kom ut är tillbaka i saldot.
    expect(await drawn()).toEqual({
      "quote_nr_ancient Vara A": -1,
      "quote_nr_late Vara A": 0,
      "quote_nr_none Vara B": 0,
      "quote_nr_part Vara A": -2,
      "quote_nr_part Vara B": -1,
      "quote_nr_refund Vara B": 0,
    });
    expect(await txRow("quote_nr_part")).toMatchObject({
      outcome: "imported",
      delivered_units: 3,
    });
    expect(await txRow("quote_nr_none")).toMatchObject({ outcome: "skipped", delivered_units: 0 });
    expect(await txRow("quote_nr_late")).toMatchObject({ outcome: "pending" });
    expect((await loadVndyPanelFor(await st.viewer())).source?.needsRefund).toBe(2);
    // Läget per automat står kvar efter körningen (antalet automater skriver inte över det).
    expect(await machineState()).toMatchObject({ txWatermark: nowS - 600 });

    // Samma läsning igen: inget rättas två gånger.
    const again = await pollAt(new Date(now.getTime() + 60_000));
    expect(again.summary?.notDelivered ?? 0).toBe(0);
    expect((await drawn())["quote_nr_part Vara B"]).toBe(-1);
  });

  it("okänt antal: lämnas ut till sist räknas igen; återbetalt förblir borta", async () => {
    fake("quote_nr_late").status = "DISPENSED";
    fake("quote_nr_refund").status = "REFUNDED";
    const later = new Date(now.getTime() + 120_000);
    const r = await pollAt(later);
    expect(r.summary?.restored).toBe(1);
    const orders = Object.fromEntries(await nrOrders());
    expect(orders["quote_nr_late:1:1"]).toBe(false);
    expect(orders["quote_nr_refund:1:1"]).toBe(true);
    const d = await drawn();
    expect(d["quote_nr_late Vara A"]).toBe(-1);
    expect(d["quote_nr_refund Vara B"]).toBe(0);
    expect(await txRow("quote_nr_late")).toMatchObject({ outcome: "imported" });
    expect(await txRow("quote_nr_refund")).toMatchObject({ outcome: "refunded" });
  });

  it("räknat NEEDS_REFUND läses om en gång i timmen; återbetalningen gäller resten", async () => {
    // Inom timmen: bara de senaste 48 timmarna (och väntande köp) läses.
    const soon = new Date(now.getTime() + 180_000);
    await pollAt(soon);
    expect(lastSince()).toBe(nowS - 600 - VNDY_TRAILING_S);

    fake("quote_nr_part").status = "REFUNDED";
    const later = new Date(now.getTime() + (VNDY_REFUND_RECHECK_S + 60) * 1000);
    await pollAt(later);
    expect(lastSince()).toBe(oldAt);
    expect(await txRow("quote_nr_part")).toMatchObject({ outcome: "refunded" });
    const orders = Object.fromEntries(await nrOrders());
    // De utlämnade packen står kvar som försäljning.
    expect([1, 2].map((k) => orders[`quote_nr_part:1:${k}`])).toEqual([false, false]);
    expect(orders["quote_nr_part:2:1"]).toBe(false);
    expect(orders["quote_nr_part:2:2"]).toBe(true);

    // Klart hos Vndy: inget mer att läsa om bakåt.
    await pollAt(new Date(later.getTime() + (VNDY_REFUND_RECHECK_S + 60) * 1000));
    expect(lastSince()).toBe(nowS - 600 - VNDY_TRAILING_S);
  });

  it("stängd månad: orderna ändras inte, köpet syns i kortet", async () => {
    const sm = await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.source_machines
          where data_source_id = ${st.sourceId}::uuid and external_id = 'vm_refund'`,
    );
    // Mitt i förra månaden (i Sverige).
    const d = new Date(now);
    d.setUTCDate(1);
    d.setUTCHours(12, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - 15);
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const base = {
      tradeNo: "quote_nr_closed",
      paymentMethod: "terminal",
      createdAt: d,
      completedAt: d,
      totalOre: 7900,
      unitsDelivered: null,
      deliveredAny: null,
      owedOre: null,
      items: [
        {
          slotNo: 1,
          productId: "p_a",
          name: "Vara A",
          category: null,
          priceOre: 7900,
          finalPriceOre: 7900,
          quantity: 1,
        },
      ],
    };
    const source = { id: st.sourceId, organization_id: st.orgId };
    const sourceMachine = { id: sm.id, externalId: "vm_refund", machineId: st.machineId };
    await importVndyTransactions(db(), {
      source,
      sourceMachine,
      transactions: [{ ...base, status: "DISPENSED" }],
    });
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.period_closes (organization_id, month)
            values (${st.orgId}::uuid, ${month}::date)`,
      ),
    );
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.vndy_transactions set vndy_status = 'NEEDS_REFUND'
            where data_source_id = ${st.sourceId}::uuid and trade_no = 'quote_nr_closed'`,
      ),
    );
    const s = await importVndyTransactions(db(), {
      source,
      sourceMachine,
      transactions: [{ ...base, status: "NEEDS_REFUND", deliveredAny: false }],
    });
    expect(s.notDelivered).toBe(0);
    expect(s.refundOpen).toBe(1);
    expect(Object.fromEntries(await nrOrders())["quote_nr_closed:1:1"]).toBe(false);
    expect(await txRow("quote_nr_closed")).toMatchObject({ refund_open: true });
    expect((await loadVndyPanelFor(await st.viewer())).source?.refundOpen).toBe(1);
  });

  it("antalet automater som skrivit över läget per automat: läget börjar om", async () => {
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.data_sources
            set config = jsonb_set(config, '{vndy,machines}', '1'::jsonb)
            where id = ${st.sourceId}::uuid`,
      ),
    );
    expect((await pollAt(now)).ok).toBe(true);
    expect(await machineState()).toMatchObject({ txWatermark: nowS - 600 });
    const top = await one<{ n: number }>(
      db(),
      sql`select (config #>> '{vndy,machineCount}')::int as n from public.data_sources
          where id = ${st.sourceId}::uuid`,
    );
    expect(top.n).toBe(1);
  });
});

describe("Vndys varunamn: automatisk titel och Att göra", () => {
  let st: Setup;
  const t0 = sec(new Date()) - 2 * 3600;

  beforeAll(async () => {
    st = await setup({ code: "BL-004" });
    st.fake.machines.push({ id: "vm_match", vmNumber: "2001" });
    st.fake.slots.set("vm_match", [
      { slotNo: 1, quantity: 4, productId: "p_dr", name: "Destined Rival Booster", price: 6900 },
      {
        slotNo: 2,
        quantity: 2,
        productId: "p_pe",
        name: "Prismatic Evolutions Booster Pack",
        price: 8900,
      },
      {
        slotNo: 3,
        quantity: 1,
        productId: "p_etb",
        name: "Prismatic Evolutions ETB",
        price: 69900,
      },
      { slotNo: 4, quantity: 6, productId: "p_151", name: "151 Booster", price: 7900 },
      { slotNo: 5, quantity: 9, productId: "p_soda", name: "Läsk", price: 2500 },
    ]);
    st.fake.transactions.set("vm_match", [
      {
        tradeNo: "m_dr",
        status: "DISPENSED",
        createdAt: t0,
        completedAt: t0 + 10,
        totalAmount: 6900,
        items: [{ slotNo: 1, productId: "p_dr", name: "Destined Rival Booster", price: 6900 }],
      },
    ]);
    await asUser(st.owner, (tx) =>
      tx.insert(s.titles).values([
        { organizationId: st.orgId, name: "Prismatic Evolution" },
        { organizationId: st.orgId, name: "Scarlet & Violet 151" },
        { organizationId: st.orgId, name: "Pokémon 151" },
      ]),
    );
    st.sourceId = (
      await saveVndyTokenFor(await st.viewer(), { token: TOKEN }, { serviceDb: db() })
    ).dataSourceId;
  });
  afterAll(async () => {
    await st.fake.close();
  });

  const products = async () =>
    Object.fromEntries(
      (
        await rows<{ product_id: string; title: string | null; match: string | null }>(
          db(),
          sql`select p.product_id, t.name as title, p.match from public.vndy_products p
              left join public.titles t on t.id = p.title_id
              where p.data_source_id = ${st.sourceId}::uuid`,
        )
      ).map((p) => [p.product_id, [p.title, p.match]]),
    );

  it("okopplad automat: köpen läses, varan får ingen titel och ingen rad på Att göra", async () => {
    expect((await st.poll()).ok).toBe(true);
    // Facken läses först när automaten är kopplad: bara varan i köpet finns.
    expect(await products()).toEqual({ p_dr: [null, null] });
    expect(await loadVndyUnmatchedFor(await st.viewer())).toBe(0);
  });

  it("kopplad automat: varor utan titel i facken blir en rad på Att göra (bara ägare och admin)", async () => {
    await asUser(st.owner, (tx) =>
      tx.execute(
        sql`select public.vndy_link_machine(${st.orgId}::uuid, 'vm_match', ${st.machineId}::uuid)`,
      ),
    );
    expect((await st.poll()).ok).toBe(true);
    // Namnet utan förpackning och små stavfel kopplas; ETB, tvetydigt 151 och läsk inte.
    expect(await products()).toEqual({
      p_dr: [null, null],
      p_pe: ["Prismatic Evolution", "auto"],
      p_etb: [null, null],
      p_151: [null, null],
      p_soda: [null, null],
    });
    // p_dr, p_etb, p_151 och p_soda (läsk räknas också).
    expect(await loadVndyUnmatchedFor(await st.viewer())).toBe(4);
    const refiller = await createMember(st.orgId, "refiller");
    expect(await loadVndyUnmatchedFor(await viewerFor(refiller, st.orgId))).toBe(0);
    // Ett dolt fack räknas inte (Vndy döljer facket; nästa läsning sparar det).
    st.fake.slots.get("vm_match")!.find((x) => x.productId === "p_soda")!.hidden = true;
    expect((await st.poll()).ok).toBe(true);
    expect(await loadVndyUnmatchedFor(await st.viewer())).toBe(3);
    const panel = await loadVndyPanelFor(await st.viewer());
    const dr = panel.source?.products.find((p) => p.productId === "p_dr");
    expect(dr).toMatchObject({ titleId: null, inLane: true, untitledOrders: 1 });
  });

  it("en ny titel kopplas vid nästa hämtning; köpen och saldot följer", async () => {
    const before = (await ordersOf(st.orgId)).find((o) => o.external_id === "m_dr:1:1");
    expect(before).toMatchObject({ title: null });
    const [dr] = await asUser(st.owner, (tx) =>
      tx.insert(s.titles).values({ organizationId: st.orgId, name: "Destin Rivals" }).returning(),
    );
    expect((await st.poll()).ok).toBe(true);
    expect((await products()).p_dr).toEqual(["Destin Rivals", "auto"]);
    const after = (await ordersOf(st.orgId)).find((o) => o.external_id === "m_dr:1:1");
    expect(after).toMatchObject({ title: "Destin Rivals", machine_id: st.machineId });
    expect(await level(st, dr!.id)).toBe(4);
    expect(await loadVndyUnmatchedFor(await st.viewer())).toBe(2);

    // Ägarens val står kvar: synken ändrar inte en manuell koppling.
    const v = await st.viewer();
    await mapVndyProductFor(v, { productId: "p_151", titleId: "new" }, { serviceDb: db() });
    expect((await st.poll()).ok).toBe(true);
    expect((await products()).p_151).toEqual(["151 Booster", "manual"]);
    expect(await loadVndyUnmatchedFor(v)).toBe(1);
  });

  it("Koppla inte: en fel automatisk titel kommer inte tillbaka och räknas inte i Att göra", async () => {
    const v = await st.viewer();
    expect((await products()).p_pe).toEqual(["Prismatic Evolution", "auto"]);
    const none = await mapVndyProductFor(
      v,
      { productId: "p_pe", titleId: "none" },
      { serviceDb: db() },
    );
    expect(none).toEqual({ titleId: null, retitled: 0, ignored: true });
    expect((await st.poll()).ok).toBe(true);
    expect((await products()).p_pe).toEqual([null, "none"]);
    // p_etb är kvar; p_pe räknas inte.
    expect(await loadVndyUnmatchedFor(v)).toBe(1);
    // ETB: inte ett pack (Koppla inte) – raden försvinner.
    await mapVndyProductFor(v, { productId: "p_etb", titleId: "none" }, { serviceDb: db() });
    expect(await loadVndyUnmatchedFor(v)).toBe(0);
    const panel = await loadVndyPanelFor(v);
    expect(panel.source?.products.find((p) => p.productId === "p_etb")).toMatchObject({
      titleId: null,
      match: "none",
      inLane: true,
    });
    // "Ingen titel än" (null): tillbaka till automatiskt på namnet.
    await mapVndyProductFor(v, { productId: "p_pe", titleId: null }, { serviceDb: db() });
    expect((await products()).p_pe).toEqual([null, null]);
    expect((await st.poll()).ok).toBe(true);
    expect((await products()).p_pe).toEqual(["Prismatic Evolution", "auto"]);
    // Databasen tillåter inte 'none' med en titel.
    await expect(
      db().execute(
        sql`update public.vndy_products set match = 'none'
            where data_source_id = ${st.sourceId}::uuid and product_id = 'p_pe'`,
      ),
    ).rejects.toThrow();
  });

  it("arkiverad datakälla, arkiverad eller frånkopplad automat: ingen rad på Att göra", async () => {
    const v = await st.viewer();
    await mapVndyProductFor(v, { productId: "p_etb", titleId: null }, { serviceDb: db() });
    expect(await loadVndyUnmatchedFor(v)).toBe(1);
    const inLane = async () =>
      (await loadVndyPanelFor(v)).source?.products.find((p) => p.productId === "p_etb")?.inLane;
    expect(await inLane()).toBe(true);

    await db().execute(
      sql`update public.machines set archived_at = now() where id = ${st.machineId}::uuid`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(0);
    expect(await inLane()).toBe(false);
    await db().execute(
      sql`update public.machines set archived_at = null where id = ${st.machineId}::uuid`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(1);

    await db().execute(
      sql`update public.source_machines set machine_id = null
          where data_source_id = ${st.sourceId}::uuid and external_id = 'vm_match'`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(0);
    await db().execute(
      sql`update public.source_machines set machine_id = ${st.machineId}::uuid
          where data_source_id = ${st.sourceId}::uuid and external_id = 'vm_match'`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(1);

    await db().execute(
      sql`update public.data_sources set archived_at = now() where id = ${st.sourceId}::uuid`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(0);
    await db().execute(
      sql`update public.data_sources set archived_at = null where id = ${st.sourceId}::uuid`,
    );
    expect(await loadVndyUnmatchedFor(v)).toBe(1);
  });

  it("RLS: påfyllaren läser inga fack eller varor (Att göra-raden bygger på RLS)", async () => {
    const refiller = await createMember(st.orgId, "refiller");
    const seen = await asUser(refiller, async (tx) => ({
      lanes: Array.from(
        await tx.execute(
          sql`select 1 from public.vndy_lanes where organization_id = ${st.orgId}::uuid`,
        ),
      ).length,
      products: Array.from(
        await tx.execute(
          sql`select 1 from public.vndy_products where organization_id = ${st.orgId}::uuid`,
        ),
      ).length,
    }));
    expect(seen).toEqual({ lanes: 0, products: 0 });
    // Ägaren ser dem (frågan är inte tom av andra skäl).
    const owner = await asUser(
      st.owner,
      async (tx) =>
        Array.from(
          await tx.execute(
            sql`select 1 from public.vndy_lanes where organization_id = ${st.orgId}::uuid`,
          ),
        ).length,
    );
    expect(owner).toBeGreaterThan(0);
  });
});

describe("Vndy i en demo", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup({ demo: true, code: "BL-003" });
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("ingen token och ingen datakälla", async () => {
    await expect(
      saveVndyTokenFor(await st.viewer(), { token: TOKEN }, { serviceDb: db() }),
    ).rejects.toBeInstanceOf(VndySetupError);
    const forged = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`insert into public.data_sources (organization_id, provider, name)
                       values (${st.orgId}::uuid, 'vndy', 'Vndy')`),
      ),
    );
    expect(forged.code).toBe("BL092");
  });
});
