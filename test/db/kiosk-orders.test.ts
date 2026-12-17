/**
 * Egen app, steg 3 (20270110000300_automat_forsaljning.sql, src/server/kiosk/orders.ts och
 * review.ts) mot testdatabasen med låtsasenheten (riktiga P-256-signaturer). Bara låtsasdata.
 *
 * - Köp före orders_from blir aldrig order (Nayax räknade dem).
 * - "Börja läsa försäljning från automaten" sätter orders_from en gång.
 * - Ett köp blir en order per pack med försäljningshändelse; samma köp igen ändrar inget.
 * - Simulatorn och testköp blir aldrig order.
 * - Kundvagn med 2 levererade och 1 osäker (NEEDS_REVIEW): 3 order, Att göra räknar 1;
 *   godkänd återbetalning blir exakt ett kundärende, orderna ändras inte; beslutet går till
 *   automaten och kvitteras en gång.
 * - Ett köp i en stängd månad sparas nu, och granskningen går ändå (återbetalningen i dag).
 * - Ett beslut i automaten (review_local) speglas.
 * - Klienter kan inte skapa order från automaten (guarden).
 * - Nayax: köp i automatens fönster blir inte order (status 'kiosk', länkad till automatens
 *   order), köp före fönstret blir det; Nayax-köp + automatens köp = exakt en order.
 * - Läsaren läser köpen, påfyllaren inget.
 * - Köpets egen tid avgör orders_from: ett sent beslut i automaten för ett köp före orders_from
 *   blir varken order eller kundärende.
 * - Kundärendet pekar på de pack som ägaren kryssade i.
 * - Ett köp som inte går att räkna in behåller fackens antal och kan räknas in igen.
 * - Spärren: fönstret slutar vid det sista inräknade köpet; Nayax-köp efter det blir order
 *   (exakt en order per köp), även de som redan markerats 'kiosk'.
 * - Preliminärt saldo räknar inte Nayax-order i automatens fönster.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { dbKioskAuthStore } from "../../src/server/kiosk/auth";
import {
  handleAck,
  handleConfig,
  handleEvents,
  handleHeartbeat,
  handlePair,
  type DeviceApiDeps,
} from "../../src/server/kiosk/device-api";
import { handle } from "../../src/server/kiosk/http";
import {
  confirmKioskDeviceFor,
  createPairingCodeFor,
  revokeKioskDeviceFor,
} from "../../src/server/kiosk/manage";
import {
  decideKioskReviewFor,
  loadKioskReviewCountFor,
  loadKioskReviewRowsFor,
  startKioskOrdersFor,
} from "../../src/server/kiosk/review";
import { publishKioskConfig } from "../../src/server/kiosk/publish";
import { retryParkedKioskEventsFor } from "../../src/server/kiosk/retry";
import { saveKioskSlotsFor } from "../../src/server/kiosk/slots";
import {
  createFakeDevice,
  routeDispatcher,
  type FakeDevice,
} from "../../src/server/kiosk/testing/fake-device";
import { importNayaxSales, nayaxSourceId } from "../../src/server/nayax/reconcile";
import type { NayaxSale } from "../../src/server/nayax/parse";
import { createRateLimiter } from "../../src/server/rate-limit";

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
vi.mock("next/cache", () => ({
  revalidateTag: () => undefined,
  revalidatePath: () => undefined,
  unstable_cache: <T>(fn: T) => fn,
  unstable_expireTag: () => undefined,
}));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const deps = (): DeviceApiDeps => {
  const d = db();
  return {
    db: d,
    auth: {
      store: dbKioskAuthStore(d),
      limiter: createRateLimiter({ limit: 100_000, windowMs: 60_000 }),
      now: () => Date.now(),
    },
  };
};

const dispatcher = routeDispatcher({
  "POST /api/automat/v1/pair": (req) => handle(() => handlePair(req, deps())),
  "POST /api/automat/v1/heartbeat": (req) => handle(() => handleHeartbeat(req, deps())),
  "POST /api/automat/v1/events": (req) => handle(() => handleEvents(req, deps())),
  "GET /api/automat/v1/config": (req) => handle(() => handleConfig(req, deps())),
  "POST /api/automat/v1/config/ack": (req) => handle(() => handleAck(req, deps())),
});

let keyN = 0;
const key = () => `testnyckel-${Date.now()}-${(keyN += 1)}`;
let ipN = 10;

interface Setup {
  owner: TestUser;
  orgId: string;
  viewer: Viewer;
  titleId: string;
  machineId: string;
  code: string;
  machineLocId: string;
  fake: FakeDevice;
  slot: Record<string, string>;
}

async function setup(code: string): Promise<Setup> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const viewer = await viewerFor(owner, orgId);
  const [title] = await asUser(owner, (tx) =>
    tx.insert(s.titles).values({ organizationId: orgId, name: "Testpack" }).returning(),
  );
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Säljautomat", activeFrom: "2026-01-01" })
      .returning(),
  );
  const fake = createFakeDevice({ handler: dispatcher, ip: `198.51.100.${(ipN += 1)}` });
  const view = await createPairingCodeFor(
    viewer,
    { machineId: machine!.id },
    "http://localhost:3000",
  );
  expect((await fake.pair(view.code)).status).toBe(201);
  await confirmKioskDeviceFor(viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
  const boot = await fake.send([
    fake.event("boot", {
      planogram: [
        { code: "A1", motorAddr: 1, motorSlot: 1, name: "Testpack", priceOre: 6900, capacity: 10 },
        { code: "A2", motorAddr: 1, motorSlot: 2, name: "Testpack", priceOre: 6900, capacity: 10 },
        { code: "A3", motorAddr: 1, motorSlot: 3, name: "Testpack", priceOre: 6900, capacity: 10 },
      ],
    }),
  ]);
  expect(boot.status).toBe(200);
  const slotRows = await asPostgres((tx) =>
    rows<{ id: string; slot_code: string }>(
      tx,
      sql`select id::text as id, slot_code from public.kiosk_slots
          where organization_id = ${orgId}::uuid and machine_id = ${machine!.id}::uuid`,
    ),
  );
  const slot = Object.fromEntries(slotRows.map((r) => [r.slot_code, r.id]));
  await saveKioskSlotsFor(viewer, {
    machineId: machine!.id,
    rows: ["A1", "A2", "A3"].map((c) => ({
      slotId: slot[c]!,
      titleId: title!.id,
      priceOre: 6900,
      capacity: 10,
      hidden: false,
    })),
  });
  const loc = await asPostgres((tx) =>
    one<{ id: string }>(
      tx,
      sql`insert into public.stock_locations (organization_id, kind, machine_id, name)
          values (${orgId}::uuid, 'machine', ${machine!.id}::uuid, ${`${code} Säljautomat`})
          on conflict (organization_id, machine_id) do update set name = stock_locations.name
          returning id::text as id`,
    ),
  );
  return {
    owner,
    orgId,
    viewer,
    titleId: title!.id,
    machineId: machine!.id,
    code,
    machineLocId: loc.id,
    fake,
    slot,
  };
}

/** Ett köp som appen skickar (OrderEntry). */
function entry(over: Record<string, unknown> = {}, at = Date.now()): Record<string, unknown> {
  return {
    id: randomUUID(),
    startedMs: at - 30_000,
    timestampMs: at,
    slotCode: "A1",
    name: "Testpack",
    priceOre: 6900,
    result: "OK",
    fault: null,
    mode: "REAL",
    ...over,
  };
}

async function kioskOrders(orgId: string) {
  return asPostgres((tx) =>
    rows<{
      id: string;
      external_id: string;
      amount_ore: number;
      ordered_at: Date;
      title_id: string | null;
    }>(
      tx,
      sql`select o.id::text as id, o.external_id, o.amount_ore::int as amount_ore, o.ordered_at,
                 o.title_id::text as title_id
          from public.orders o
          join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
          where o.organization_id = ${orgId}::uuid and ds.provider = 'kiosk'
          order by o.external_id`,
    ),
  );
}

async function allOrders(orgId: string, machineId: string) {
  return asPostgres((tx) =>
    rows<{ id: string; provider: string }>(
      tx,
      sql`select o.id::text as id, ds.provider::text as provider
          from public.orders o
          join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
          where o.organization_id = ${orgId}::uuid and o.machine_id = ${machineId}::uuid`,
    ),
  );
}

async function lastEvent(orgId: string, deviceId: string) {
  return asPostgres((tx) =>
    one<{ projected_at: Date | null; projection_error: string | null }>(
      tx,
      sql`select projected_at, projection_error from public.kiosk_events
          where organization_id = ${orgId}::uuid and device_id = ${deviceId}::uuid
          order by seq desc limit 1`,
    ),
  );
}

async function startOrders(st: Setup): Promise<string> {
  const r = await startKioskOrdersFor(
    st.viewer,
    { machineId: st.machineId, typed: st.code },
    { serviceDb: db() },
  );
  return r.ordersFrom;
}

describe("Egen app: försäljningen från automaten", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup("F-01");
  });

  it("köp före orders_from blir aldrig order", async () => {
    const r = await st.fake.send([st.fake.event("order", entry())]);
    expect(r.status).toBe(200);
    expect(await kioskOrders(st.orgId)).toEqual([]);
    const ev = await lastEvent(st.orgId, st.fake.deviceId!);
    expect(ev.projected_at).not.toBeNull();
    expect(ev.projection_error).toBe("före försäljningsimport");
  });

  it("orders_from sätts en gång (ägaren), samma tid igen; klienten kan inte ändra den", async () => {
    const first = await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    expect(await startOrders(st)).toBe(first);
    const out = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_devices set orders_from = now() - interval '1 day'
              where organization_id = ${st.orgId}::uuid and id = ${st.fake.deviceId!}::uuid`,
        ),
      ),
    );
    // Kolumnrättigheten (42501) eller guarden (BL142): bara servern sätter tiden.
    expect(["42501", "BL142"]).toContain(out.code);
    const twice = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.kiosk_devices set orders_from = now()
              where organization_id = ${st.orgId}::uuid and id = ${st.fake.deviceId!}::uuid`,
        ),
      ),
    );
    expect(twice.code).toBe("BL141");
  });

  it("ett köp blir en order med försäljningshändelse; samma köp igen ändrar inget", async () => {
    const e = entry({ nayaxTransactionId: null });
    const ev = st.fake.event("order", { ...e, quantityAfter: { A1: 5 } });
    expect((await st.fake.send([ev])).status).toBe(200);
    const orders = await kioskOrders(st.orgId);
    expect(orders).toEqual([
      expect.objectContaining({
        external_id: `${String(e.id)}:0`,
        amount_ore: 6900,
        title_id: st.titleId,
      }),
    ]);
    const sale = await asPostgres((tx) =>
      rows<{ quantity: number }>(
        tx,
        sql`select quantity from public.stock_events
            where organization_id = ${st.orgId}::uuid and order_id = ${orders[0]!.id}::uuid
              and kind = 'sale'`,
      ),
    );
    expect(sale.map((x) => Number(x.quantity))).toEqual([-1]);
    const slotRow = await asPostgres((tx) =>
      one<{ slot_code: string; item_index: number }>(
        tx,
        sql`select slot_code, item_index from public.kiosk_order_slots
            where organization_id = ${st.orgId}::uuid and order_id = ${orders[0]!.id}::uuid`,
      ),
    );
    expect(slotRow).toEqual({ slot_code: "A1", item_index: 0 });
    const price = await asPostgres((tx) =>
      one<{ price_ore: number }>(
        tx,
        sql`select price_ore::int as price_ore from public.machine_sale_prices
            where organization_id = ${st.orgId}::uuid and machine_id = ${st.machineId}::uuid
              and title_id = ${st.titleId}::uuid`,
      ),
    );
    expect(price.price_ore).toBe(6900);

    // Samma händelse igen (samma seq) och samma köp i en ny händelse: inga nya order.
    expect((await st.fake.send([ev])).status).toBe(200);
    expect((await st.fake.send([st.fake.event("order", e)])).status).toBe(200);
    expect(await kioskOrders(st.orgId)).toHaveLength(1);
    const attempts = await asPostgres((tx) =>
      rows<{ orders: number }>(
        tx,
        sql`select orders from public.kiosk_vend_attempts
            where organization_id = ${st.orgId}::uuid and order_ref = ${String(e.id)}`,
      ),
    );
    expect(attempts.map((a) => Number(a.orders))).toEqual([1]);
  });

  it("simulatorn och testköp blir aldrig order (köpet sparas för felsökning)", async () => {
    const before = (await kioskOrders(st.orgId)).length;
    const sim = entry({ mode: "SIMULATOR" });
    const test = entry({ result: "TEST_OK" });
    await st.fake.send([st.fake.event("order", sim), st.fake.event("order", test)]);
    expect(await kioskOrders(st.orgId)).toHaveLength(before);
    const tests = await asPostgres((tx) =>
      rows<{ is_test: boolean }>(
        tx,
        sql`select is_test from public.kiosk_vend_attempts
            where organization_id = ${st.orgId}::uuid
              and order_ref in (${String(sim.id)}, ${String(test.id)})`,
      ),
    );
    expect(tests.map((t) => t.is_test)).toEqual([true, true]);
  });

  it("kundvagn 2 levererade + 1 osäker: 3 order, Att granska, godkänd återbetalning, kvittens", async () => {
    const before = await kioskOrders(st.orgId);
    const cart = entry({
      result: "NEEDS_REVIEW",
      paidOre: 20_700,
      deliveredOre: 13_800,
      refundOre: 6900,
      fault: "Ingen kvittens från motorn",
      items: [
        { code: "A1", name: "Testpack", priceOre: 6900, result: "DELIVERED" },
        { code: "A2", name: "Testpack", priceOre: 6900, result: "DELIVERED" },
        { code: "A3", name: "Testpack", priceOre: 6900, result: "UNCERTAIN" },
      ],
    });
    expect((await st.fake.send([st.fake.event("order", cart)])).status).toBe(200);
    const after = await kioskOrders(st.orgId);
    expect(after.length - before.length).toBe(3);
    const ordersSnapshot = JSON.stringify(after);

    expect(await loadKioskReviewCountFor(st.viewer)).toBe(1);
    const [row] = await loadKioskReviewRowsFor(st.viewer);
    expect(row).toMatchObject({ reference: expect.any(String), refundOre: 6900 });
    expect(row!.items).toHaveLength(3);

    const res = await decideKioskReviewFor(
      st.viewer,
      { attemptId: row!.id, decision: "REFUND_APPROVED", refundItems: [2], idempotencyKey: key() },
      { serviceDb: db() },
    );
    expect(res.message).toContain("Gör återbetalningen i Nayax");
    expect(await loadKioskReviewCountFor(st.viewer)).toBe(0);

    const incidents = await asPostgres((tx) =>
      rows<{
        kind: string;
        refunded_ore: number;
        status: string;
        order_id: string | null;
        title_id: string | null;
        today: boolean;
      }>(
        tx,
        sql`select i.kind, i.refunded_ore::int as refunded_ore, i.status, i.order_id::text as order_id,
                   i.title_id::text as title_id,
                   i.refunded_on = (now() at time zone o.timezone)::date as today
            from public.incidents i join public.organizations o on o.id = i.organization_id
            where i.organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(incidents).toEqual([
      expect.objectContaining({
        kind: "refund",
        refunded_ore: 6900,
        status: "resolved",
        title_id: st.titleId,
        today: true,
      }),
    ]);
    expect(incidents[0]!.order_id).toBe(
      after.find((o) => o.external_id === `${String(cart.id)}:2`)!.id,
    );
    // Orderna ändras aldrig (ingen test_purchase_at).
    expect(JSON.stringify(await kioskOrders(st.orgId))).toBe(ordersSnapshot);
    const marked = await asPostgres((tx) =>
      rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.orders
            where organization_id = ${st.orgId}::uuid and test_purchase_at is not null`,
      ),
    );
    expect(Number(marked[0]!.n)).toBe(0);
    const slots = await asPostgres((tx) =>
      rows<{ slot_code: string; count_status: string; count_reason: string }>(
        tx,
        sql`select slot_code, count_status, count_reason from public.kiosk_slots
            where organization_id = ${st.orgId}::uuid and machine_id = ${st.machineId}::uuid
            order by slot_code`,
      ),
    );
    expect(
      slots.every((x) => x.count_status === "behover_raknas" && x.count_reason === "granskning"),
    ).toBe(true);

    // Andra gången: redan granskat.
    await expect(
      decideKioskReviewFor(
        st.viewer,
        { attemptId: row!.id, decision: "NO_REFUND", idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow("redan granskat");

    // Nästa version bär beslutet; automaten kvitterar; en andra kvittens ändrar inget.
    const cfg = await st.fake.pullConfig();
    expect(cfg.status).toBe(200);
    expect(cfg.body.decisions).toEqual([
      { orderRef: cart.id, decision: "REFUND_APPROVED", decidedAt: expect.any(String) },
    ]);
    const ack = await st.fake.ack(Number(cfg.body.revision), String(cfg.body.fingerprint), {
      decisions: [{ orderRef: String(cart.id), applied: true }],
    });
    expect(ack.status).toBe(200);
    expect(ack.body.decisions).toBe(1);
    const acked = await asPostgres((tx) =>
      one<{ decision_acked_at: Date | null; decision_revision: number | null }>(
        tx,
        sql`select decision_acked_at, decision_revision from public.kiosk_vend_attempts
            where id = ${row!.id}::uuid`,
      ),
    );
    expect(acked.decision_acked_at).not.toBeNull();
    expect(acked.decision_revision).toBe(Number(cfg.body.revision));
    const again = await st.fake.ack(Number(cfg.body.revision), String(cfg.body.fingerprint), {
      decisions: [{ orderRef: String(cart.id), applied: true }],
    });
    expect(again.body.decisions).toBe(0);
    // Ett kvitterat beslut skickas inte i nästa version.
    await publishKioskConfig(db(), {
      orgId: st.orgId,
      machineId: st.machineId,
      reason: "planogram",
      actorId: null,
    });
    const later = await st.fake.pullConfig(Number(cfg.body.revision));
    expect(Number(later.body.revision)).toBeGreaterThan(Number(cfg.body.revision));
    expect(later.body.decisions).toEqual([]);
  });

  it("ett beslut i automaten (review_local) speglas, med kundärende för återbetalningen", async () => {
    const cart = entry({
      result: "NEEDS_REVIEW",
      paidOre: 13_800,
      items: [
        { code: "A1", name: "Testpack", priceOre: 6900, result: "DELIVERED" },
        { code: "A2", name: "Testpack", priceOre: 6900, result: "NOT_DELIVERED" },
      ],
    });
    await st.fake.send([st.fake.event("order", cart)]);
    const incidentsBefore = await asPostgres((tx) =>
      one<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.incidents where organization_id = ${st.orgId}::uuid`,
      ),
    );
    await st.fake.send([
      st.fake.event("review_local", {
        orderRef: cart.id,
        decision: "REFUND_APPROVED",
        decidedAt: Date.now(),
      }),
    ]);
    const a = await asPostgres((tx) =>
      one<{
        decision: string;
        decision_origin: string;
        decision_refund_ore: number;
        decision_acked_at: Date | null;
      }>(
        tx,
        sql`select decision, decision_origin, decision_refund_ore::int as decision_refund_ore, decision_acked_at
            from public.kiosk_vend_attempts
            where organization_id = ${st.orgId}::uuid and order_ref = ${String(cart.id)}`,
      ),
    );
    expect(a).toMatchObject({
      decision: "REFUND_APPROVED",
      decision_origin: "device",
      decision_refund_ore: 6900,
    });
    expect(a.decision_acked_at).not.toBeNull();
    const incidentsAfter = await asPostgres((tx) =>
      one<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.incidents where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(Number(incidentsAfter.n)).toBe(Number(incidentsBefore.n) + 1);
    expect(await loadKioskReviewCountFor(st.viewer)).toBe(0);
  });

  it("guarden: en klient kan inte skapa en order från automaten", async () => {
    const source = await asPostgres((tx) =>
      one<{ id: string; sm: string }>(
        tx,
        sql`select data_source_id::text as id, source_machine_id::text as sm from public.kiosk_devices
            where organization_id = ${st.orgId}::uuid and id = ${st.fake.deviceId!}::uuid`,
      ),
    );
    const out = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
                ordered_at, amount_ore, machine_id, source_machine_id, source_hash)
              values (${st.orgId}::uuid, ${source.id}::uuid, 'falsk:0', 'Falsk', now(), 100,
                ${st.machineId}::uuid, ${source.sm}::uuid, md5('falsk'))`,
        ),
      ),
    );
    expect(out.code).toBe("42501");
  });

  it("läsaren läser köpen; påfyllaren ser inga köp och inget att granska", async () => {
    const viewerUser = await createMember(st.orgId, "viewer");
    const refiller = await createMember(st.orgId, "refiller");
    const count = (u: TestUser, table: string) =>
      asUser(u, (tx) =>
        one<{ n: number }>(
          tx,
          sql`select count(*)::int as n from ${sql.identifier(table)}
              where organization_id = ${st.orgId}::uuid`,
        ),
      );
    expect(Number((await count(viewerUser, "kiosk_vend_attempts")).n)).toBeGreaterThan(0);
    expect(Number((await count(viewerUser, "kiosk_order_slots")).n)).toBeGreaterThan(0);
    expect(Number((await count(refiller, "kiosk_vend_attempts")).n)).toBe(0);
    expect(Number((await count(refiller, "kiosk_order_slots")).n)).toBe(0);
    expect(await loadKioskReviewCountFor(await viewerFor(refiller, st.orgId))).toBe(0);
    expect(await loadKioskReviewRowsFor(await viewerFor(viewerUser, st.orgId))).toEqual([]);
  });
});

describe("Egen app: stängd månad", () => {
  it("ett sent köp sparas nu med en notering, och granskningen går (återbetalning i dag)", async () => {
    const st = await setup("F-02");
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 10, 12));
    const month = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-01`;
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.kiosk_devices set orders_from = ${new Date(prev.getTime() - 86_400_000).toISOString()}::timestamptz
            where organization_id = ${st.orgId}::uuid and id = ${st.fake.deviceId!}::uuid`,
      ),
    );
    await asUser(st.owner, (tx) =>
      tx.execute(sql`select public.close_period(${st.orgId}, ${month}::date)`),
    );
    const cart = entry(
      {
        result: "NEEDS_REVIEW",
        items: [
          { code: "A1", name: "Testpack", priceOre: 6900, result: "DELIVERED" },
          { code: "A2", name: "Testpack", priceOre: 6900, result: "UNCERTAIN" },
        ],
      },
      prev.getTime(),
    );
    // Automatens klocka stämmer (sentAtMs nu); köpet hände förra månaden.
    await st.fake.send([st.fake.event("order", cart, prev.getTime())]);
    const ev = await lastEvent(st.orgId, st.fake.deviceId!);
    expect(ev.projection_error).toMatch(/^Sen uppladdning, hände /);
    const orders = await kioskOrders(st.orgId);
    expect(orders).toHaveLength(2);
    for (const o of orders)
      expect(Date.now() - new Date(o.ordered_at).getTime()).toBeLessThan(10 * 60_000);
    const [row] = await loadKioskReviewRowsFor(st.viewer);
    await decideKioskReviewFor(
      st.viewer,
      { attemptId: row!.id, decision: "REFUND_APPROVED", idempotencyKey: key() },
      { serviceDb: db() },
    );
    const inc = await asPostgres((tx) =>
      rows<{ refunded_ore: number }>(
        tx,
        sql`select refunded_ore::int as refunded_ore from public.incidents where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(inc.map((i) => i.refunded_ore)).toEqual([6900]);
  });
});

describe("Egen app och Nayax: inget köp räknas två gånger", () => {
  it("Nayax-köp i automatens fönster blir inte order; före fönstret blir de det", async () => {
    const st = await setup("F-03");
    const nayaxMachine = { id: "N-F03", name: null, serial: null, device: null, operatorId: null };
    await db().transaction(async (tx) => {
      const source = await nayaxSourceId(tx, st.orgId);
      await tx.execute(
        sql`insert into public.source_machines (organization_id, data_source_id, external_id,
              external_name, machine_id)
            values (${st.orgId}::uuid, ${source}::uuid, 'N-F03', 'Nayax F-03', ${st.machineId}::uuid)`,
      );
    });
    const sale = (id: string, paidAt: Date): NayaxSale => ({
      transactionId: id,
      kind: "sale",
      refundOf: null,
      machine: nayaxMachine,
      amountOre: 6900,
      currency: "SEK",
      paidAt,
      product: "Testpack",
      productCode: null,
      paymentMethod: "Card",
      line: 1,
    });
    // Före orders_from: en order från Nayax.
    const early = new Date(Date.now() - 3_600_000);
    const s1 = await importNayaxSales(db(), {
      organizationId: st.orgId,
      sales: [sale("TX-FORE", early)],
      trigger: "schedule",
      fileName: "test",
      actorUserId: null,
    });
    expect(s1.created).toBe(1);
    expect(s1.kiosk).toBe(0);

    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    // Automatens köp med Nayax transaktions-id, och samma köp från Nayax.
    const at = Date.now();
    const e = entry({ nayaxTransactionId: "TX-EFTER" }, at);
    await st.fake.send([st.fake.event("order", e, at)]);
    const s2 = await importNayaxSales(db(), {
      organizationId: st.orgId,
      sales: [sale("TX-EFTER", new Date(at)), sale("TX-UTAN-APP", new Date(at + 1000))],
      trigger: "schedule",
      fileName: "test",
      actorUserId: null,
    });
    expect(s2.created).toBe(0);
    expect(s2.kiosk).toBe(2);
    const all = await allOrders(st.orgId, st.machineId);
    expect(all.filter((o) => o.provider === "nayax")).toHaveLength(1);
    expect(all.filter((o) => o.provider === "kiosk")).toHaveLength(1);
    const tx = await asPostgres((t) =>
      rows<{ transaction_id: string; status: string; order_id: string | null }>(
        t,
        sql`select transaction_id, status, order_id::text as order_id from public.nayax_transactions
            where organization_id = ${st.orgId}::uuid order by transaction_id`,
      ),
    );
    const kioskOrder = all.find((o) => o.provider === "kiosk")!.id;
    expect(tx).toEqual([
      { transaction_id: "TX-EFTER", status: "kiosk", order_id: kioskOrder },
      expect.objectContaining({ transaction_id: "TX-FORE", status: "created" }),
      { transaction_id: "TX-UTAN-APP", status: "kiosk", order_id: null },
    ]);
  });
});

/** Nayax-källan och automatens Nayax-id (låtsas). */
async function nayaxFor(st: Setup, external: string) {
  const nayaxMachine = { id: external, name: null, serial: null, device: null, operatorId: null };
  const source = await db().transaction(async (tx) => {
    const id = await nayaxSourceId(tx, st.orgId);
    await tx.execute(
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, machine_id)
          values (${st.orgId}::uuid, ${id}::uuid, ${external}, ${`Nayax ${external}`}, ${st.machineId}::uuid)`,
    );
    return id;
  });
  const sale = (id: string, paidAt: Date): NayaxSale => ({
    transactionId: id,
    kind: "sale",
    refundOf: null,
    machine: nayaxMachine,
    amountOre: 6900,
    currency: "SEK",
    paidAt,
    product: "Testpack",
    productCode: null,
    paymentMethod: "Card",
    line: 1,
  });
  const importSales = (sales: NayaxSale[]) =>
    importNayaxSales(db(), {
      organizationId: st.orgId,
      sales,
      trigger: "schedule",
      fileName: "test",
      actorUserId: null,
    });
  return { source, sale, importSales };
}

async function nayaxStatus(orgId: string) {
  return asPostgres((t) =>
    rows<{ transaction_id: string; status: string }>(
      t,
      sql`select transaction_id, status from public.nayax_transactions
          where organization_id = ${orgId}::uuid order by transaction_id`,
    ),
  );
}

async function incidentCount(orgId: string): Promise<number> {
  const r = await asPostgres((tx) =>
    one<{ n: number }>(
      tx,
      sql`select count(*)::int as n from public.incidents where organization_id = ${orgId}::uuid`,
    ),
  );
  return Number(r.n);
}

describe("Egen app: köpets egen tid och de valda packen", () => {
  it("ett sent beslut i automaten för ett köp före orders_from blir ingen order och inget kundärende", async () => {
    const st = await setup("F-04");
    const t0 = Date.now() - 60_000;
    const sale = entry(
      {
        result: "NEEDS_REVIEW",
        paidOre: 13_800,
        items: [
          { code: "A1", name: "Testpack", priceOre: 6900, result: "DELIVERED" },
          { code: "A2", name: "Testpack", priceOre: 6900, result: "UNCERTAIN" },
        ],
      },
      t0,
    );
    await st.fake.send([st.fake.event("order", sale, t0)]);
    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    // Automaten skriver beslutet som en ny rad för samma köp (samma timestampMs), långt senare.
    const decided = { ...sale, result: "REFUND_APPROVED", decidedMs: Date.now() };
    expect((await st.fake.send([st.fake.event("order", decided, Date.now())])).status).toBe(200);
    expect(await kioskOrders(st.orgId)).toEqual([]);
    expect(await incidentCount(st.orgId)).toBe(0);
    const ev = await lastEvent(st.orgId, st.fake.deviceId!);
    expect(ev.projection_error).toBe("före försäljningsimport");
    const attempts = await asPostgres((tx) =>
      one<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.kiosk_vend_attempts where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(Number(attempts.n)).toBe(0);
  });

  it("kundärendet pekar på det pack som ägaren kryssade i, inte på det osäkra", async () => {
    const st = await setup("F-05");
    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    const [other] = await asUser(st.owner, (tx) =>
      tx.insert(s.titles).values({ organizationId: st.orgId, name: "Annat pack" }).returning(),
    );
    await saveKioskSlotsFor(st.viewer, {
      machineId: st.machineId,
      rows: [
        { slotId: st.slot.A1!, titleId: other!.id, priceOre: 4500, capacity: 10, hidden: false },
      ],
    });
    const cart = entry({
      result: "NEEDS_REVIEW",
      paidOre: 11_400,
      items: [
        { code: "A1", name: "Annat pack", priceOre: 4500, result: "DELIVERED" },
        { code: "A2", name: "Testpack", priceOre: 6900, result: "UNCERTAIN" },
      ],
    });
    await st.fake.send([st.fake.event("order", cart)]);
    const orders = await kioskOrders(st.orgId);
    expect(orders).toHaveLength(2);
    const [row] = await loadKioskReviewRowsFor(st.viewer);
    // Ägaren återbetalar det levererade (skadade) packet, inte det osäkra.
    const res = await decideKioskReviewFor(
      st.viewer,
      { attemptId: row!.id, decision: "REFUND_APPROVED", refundItems: [0], idempotencyKey: key() },
      { serviceDb: db() },
    );
    expect(res.message).toContain("45,00\u00a0kr");
    const inc = await asPostgres((tx) =>
      one<{ order_id: string; title_id: string | null; refunded_ore: number }>(
        tx,
        sql`select order_id::text as order_id, title_id::text as title_id, refunded_ore::int as refunded_ore
            from public.incidents where organization_id = ${st.orgId}::uuid`,
      ),
    );
    expect(inc).toEqual({
      order_id: orders.find((o) => o.external_id === `${String(cart.id)}:0`)!.id,
      title_id: other!.id,
      refunded_ore: 4500,
    });
  });
});

describe("Egen app: parkerade köp", () => {
  it("ett köp som inte går att räkna in behåller fackens antal och kan räknas in igen", async () => {
    const st = await setup("F-06");
    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    const bad = { ...entry(), result: "KONSTIGT", quantityAfter: { A1: 4 } };
    expect((await st.fake.send([st.fake.event("order", bad)])).status).toBe(200);
    const parked = await asPostgres((tx) =>
      one<{ id: string; projected_at: Date | null; projection_attempts: number }>(
        tx,
        sql`select id::text as id, projected_at, projection_attempts from public.kiosk_events
            where organization_id = ${st.orgId}::uuid and device_id = ${st.fake.deviceId!}::uuid
            order by seq desc limit 1`,
      ),
    );
    expect(parked.projected_at).toBeNull();
    expect(Number(parked.projection_attempts)).toBe(5);
    const qty = await asPostgres((tx) =>
      one<{ quantity: number }>(
        tx,
        sql`select quantity from public.kiosk_slots where id = ${st.slot.A1!}::uuid`,
      ),
    );
    expect(Number(qty.quantity)).toBe(4);
    expect(await kioskOrders(st.orgId)).toEqual([]);

    // Ett giltigt köp som parkerades efter fem misslyckade försök (databasen svarade inte): e2
    // kommer före e1 (ett hål), parkeras, sedan fylls hålet. Ägaren försöker igen: köpet blir
    // order, det trasiga stannar parkerat.
    const e1 = st.fake.event("order", entry());
    const e2 = st.fake.event("order", entry());
    await st.fake.send([e2]);
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.kiosk_events set projection_attempts = 5,
              projection_error = 'Databasen svarade inte.'
            where organization_id = ${st.orgId}::uuid and device_id = ${st.fake.deviceId!}::uuid
              and seq = ${e2.seq}`,
      ),
    );
    await st.fake.send([e1]);
    expect(await kioskOrders(st.orgId)).toHaveLength(1);
    const r = await retryParkedKioskEventsFor(
      st.viewer,
      { machineId: st.machineId },
      { serviceDb: db() },
    );
    expect(r).toMatchObject({ projected: 1, parked: 1 });
    expect(await kioskOrders(st.orgId)).toHaveLength(2);
    expect(Number(qty.quantity)).toBe(4);
  });
});

describe("Egen app och Nayax: spärren och preliminärt saldo", () => {
  it("efter spärren blir Nayax-köp efter det sista inräknade köpet order, exakt en per köp", async () => {
    const st = await setup("F-07");
    const nx = await nayaxFor(st, "N-F07");
    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    const t1 = Date.now();
    // Automaten hann skicka köpet t1, men inte köpet t1 + 60 s (offline), sedan spärras den.
    await st.fake.send([st.fake.event("order", entry({ nayaxTransactionId: "TX-1" }, t1), t1)]);
    const s1 = await nx.importSales([
      nx.sale("TX-1", new Date(t1 - 5)),
      nx.sale("TX-2", new Date(t1 + 60_000)),
    ]);
    expect(s1.kiosk).toBe(2);
    await revokeKioskDeviceFor(st.viewer, { deviceId: st.fake.deviceId!, typed: st.code });
    const dev = await asPostgres((tx) =>
      one<{ orders_until: Date | null }>(
        tx,
        sql`select orders_until from public.kiosk_devices where id = ${st.fake.deviceId!}::uuid`,
      ),
    );
    expect(new Date(dev.orders_until!).getTime()).toBe(t1);
    expect(await nayaxStatus(st.orgId)).toEqual([
      { transaction_id: "TX-1", status: "kiosk" },
      { transaction_id: "TX-2", status: "pending" },
    ]);
    // Nästa import stämmer av det som väntar; ett köp efter spärren blir också order.
    const s2 = await nx.importSales([nx.sale("TX-3", new Date(Date.now() + 1_000))]);
    expect(s2.created).toBe(2);
    expect(await nayaxStatus(st.orgId)).toEqual([
      { transaction_id: "TX-1", status: "kiosk" },
      { transaction_id: "TX-2", status: "created" },
      { transaction_id: "TX-3", status: "created" },
    ]);
    const all = await allOrders(st.orgId, st.machineId);
    expect(all.filter((o) => o.provider === "kiosk")).toHaveLength(1);
    expect(all.filter((o) => o.provider === "nayax")).toHaveLength(2);
    // Den spärrade enheten räknas aldrig in igen.
    const late = await st.fake.send([st.fake.event("order", entry({}, t1 + 60_000), t1 + 60_000)]);
    expect(late.status).toBe(401);
  });

  it("preliminärt saldo räknar inte Nayax-order i automatens fönster, men före och efter det", async () => {
    const st = await setup("F-08");
    const nx = await nayaxFor(st, "N-F08");
    const s1 = await nx.importSales([nx.sale("TX-FORE", new Date(Date.now() - 3_600_000))]);
    expect(s1.created).toBe(1);
    await startOrders(st);
    await new Promise((r) => setTimeout(r, 20));
    const sm = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`select id::text as id from public.source_machines
            where organization_id = ${st.orgId}::uuid and data_source_id = ${nx.source}::uuid`,
      ),
    );
    // En Nayax-order i fönstret (t.ex. importerad före en ändring): ska inte räknas.
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title, title_id,
              ordered_at, amount_ore, payment_method, machine_id, source_machine_id, source_hash)
            values (${st.orgId}::uuid, ${nx.source}::uuid, 'TX-I-FONSTRET', 'Testpack', ${st.titleId}::uuid,
              now(), 6900, 'Kort', ${st.machineId}::uuid, ${sm.id}::uuid, md5('TX-I-FONSTRET'))`,
      ),
    );
    // Awishs antal efter köpen: försäljningshändelserna räknas inte längre in i saldot.
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source)
            values (${st.orgId}::uuid, ${st.machineLocId}::uuid, ${st.titleId}::uuid, 'count', 5,
                    now() + interval '1 minute', null, 'awish')`,
      ),
    );
    const gaps = async () =>
      asUser(st.owner, (tx) =>
        rows<{ unregistered: number }>(
          tx,
          sql`select unregistered from public.preliminary_stock_gaps(${st.orgId}::uuid, now() - interval '1 day')
              where title_id = ${st.titleId}::uuid`,
        ),
      );
    expect((await gaps()).map((g) => Number(g.unregistered))).toEqual([1]);
    // Spärrad utan inräknade köp: inget fönster, båda räknas.
    await revokeKioskDeviceFor(st.viewer, { deviceId: st.fake.deviceId!, typed: st.code });
    expect((await gaps()).map((g) => Number(g.unregistered))).toEqual([2]);
  });
});
