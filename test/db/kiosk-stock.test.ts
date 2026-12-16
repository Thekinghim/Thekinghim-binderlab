/**
 * Egen app, steg 2 (20270110000200_automat_lager.sql, src/server/kiosk/stock.ts och
 * commands.ts) mot testdatabasen med låtsasenheten (riktiga P-256-signaturer):
 *
 * - Automatens typade händelser blir lagerhändelser med källan 'kiosk': inventering räknar
 *   titelns fack, påfyllning drar n pack ur lagret, aldrig härlett ur antalet.
 * - Ett kommando från webben: publicera → hämta → kvittera → lagerhändelse; en konflikt skriver
 *   ingen.
 * - Lager: en påfyllning i appen blir ett kommando (origin 'lager') vars kvittens inte skriver
 *   en händelse till, så att packen inte dras två gånger.
 * - Källkontrollen: 'kiosk' får räkning, svinn och negativ justering, aldrig köp.
 * - En händelse i en stängd månad sparas nu med en notering.
 * - Påfyllaren kan skicka antal men ser inga versioner, priser eller prisgodkännanden och kan
 *   inte stoppa eller ändra facken.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { dbKioskAuthStore } from "../../src/server/kiosk/auth";
import { createLagerCommands, createStockCommandFor } from "../../src/server/kiosk/commands";
import { stopMachineFor } from "../../src/server/kiosk/controls";
import {
  handleAck,
  handleConfig,
  handleEvents,
  handleHeartbeat,
  handlePair,
  type DeviceApiDeps,
} from "../../src/server/kiosk/device-api";
import { handle } from "../../src/server/kiosk/http";
import { confirmKioskDeviceFor, createPairingCodeFor } from "../../src/server/kiosk/manage";
import { saveKioskSlotsFor } from "../../src/server/kiosk/slots";
import {
  createFakeDevice,
  routeDispatcher,
  type FakeDevice,
} from "../../src/server/kiosk/testing/fake-device";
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
  rollback,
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

interface Setup {
  owner: TestUser;
  orgId: string;
  viewer: Viewer;
  titleId: string;
  machineId: string;
  centralId: string;
  machineLocId: string;
  fake: FakeDevice;
  slot: Record<string, string>;
}

async function setup(): Promise<Setup> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const viewer = await viewerFor(owner, orgId);
  const [title] = await asUser(owner, (tx) =>
    tx.insert(s.titles).values({ organizationId: orgId, name: "Testpack" }).returning(),
  );
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({
        organizationId: orgId,
        code: "L-01",
        name: "Lagerautomat",
        activeFrom: "2026-01-01",
      })
      .returning(),
  );
  const fake = createFakeDevice({ handler: dispatcher, ip: "198.51.100.200" });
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
        { code: "A2", motorAddr: 1, motorSlot: 2, name: "Tomt fack", priceOre: 0, capacity: 10 },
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
    rows: [{ slotId: slot.A1!, titleId: title!.id, priceOre: 6900, capacity: 10, hidden: false }],
  });
  const central = await asPostgres((tx) =>
    one<{ id: string }>(
      tx,
      sql`select id::text as id from public.stock_locations
          where organization_id = ${orgId}::uuid and is_central`,
    ),
  );
  // 20 pack i standardlagret.
  await asPostgres((tx) =>
    tx.execute(
      sql`insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at)
          values (${orgId}::uuid, ${central.id}::uuid, ${title!.id}::uuid, 'count', 20, now() - interval '1 hour')`,
    ),
  );
  const loc = await asPostgres((tx) =>
    one<{ id: string }>(
      tx,
      sql`insert into public.stock_locations (organization_id, kind, machine_id, name)
          values (${orgId}::uuid, 'machine', ${machine!.id}::uuid, 'L-01 Lagerautomat')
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
    centralId: central.id,
    machineLocId: loc.id,
    fake,
    slot,
  };
}

async function eventsAt(orgId: string, locationId: string) {
  return asPostgres((tx) =>
    rows<{
      id: string;
      kind: string;
      quantity: number;
      source: string | null;
      note: string | null;
    }>(
      tx,
      sql`select id::text as id, kind::text as kind, quantity, source, note from public.stock_events
          where organization_id = ${orgId}::uuid and location_id = ${locationId}::uuid
          order by seq`,
    ),
  );
}

async function level(orgId: string, locationId: string, titleId: string): Promise<number> {
  const r = await asPostgres((tx) =>
    rows<{ quantity: number }>(
      tx,
      sql`select quantity from public.stock_levels
          where organization_id = ${orgId}::uuid and location_id = ${locationId}::uuid
            and title_id = ${titleId}::uuid`,
    ),
  );
  return Number(r[0]?.quantity ?? 0);
}

/** Hämtar den senaste versionen och kvitterar den med kommandonas utfall. */
async function pullAndAck(
  st: Setup,
  outcome: (c: { id: string; kind: string; quantity: number; expectedQuantity: number | null }) => {
    status: "applied" | "conflict";
    quantityAfter: number;
  },
) {
  const cfg = await st.fake.pullConfig();
  expect(cfg.status).toBe(200);
  const commands = cfg.body.commands as Array<{
    id: string;
    kind: string;
    quantity: number;
    expectedQuantity: number | null;
  }>;
  const r = await st.fake.ack(Number(cfg.body.revision), String(cfg.body.fingerprint), {
    commands: commands.map((c) => ({ id: c.id, ...outcome(c) })),
  });
  expect(r.status).toBe(200);
  return commands;
}

describe("Egen app: automaten och lagret", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup();
  });

  it("inventering i automaten blir en räkning med källan kiosk och fyllnaden skrivs", async () => {
    const r = await st.fake.send([st.fake.event("count", { slot: "A1", quantity: 4 })]);
    expect(r.status).toBe(200);
    const ev = await eventsAt(st.orgId, st.machineLocId);
    expect(ev.map((e) => [e.kind, e.quantity, e.source])).toEqual([["count", 4, "kiosk"]]);
    const fill = await asPostgres((tx) =>
      one<{ fill: Array<Record<string, unknown>>; synced: Date | null }>(
        tx,
        sql`select awish_fill as fill, awish_synced_at as synced from public.stock_locations
            where id = ${st.machineLocId}::uuid`,
      ),
    );
    expect(fill.synced).not.toBeNull();
    expect(fill.fill).toEqual([
      expect.objectContaining({ title_id: st.titleId, units: 4, capacity: 10, slot_codes: ["A1"] }),
    ]);
    expect(fill.fill[0]).not.toHaveProperty("slot_nos");
    // Samma antal igen: ingen ny räkning.
    await st.fake.send([st.fake.event("count", { slot: "A1", quantity: 4 })]);
    expect(await eventsAt(st.orgId, st.machineLocId)).toHaveLength(1);
  });

  it("påfyllning i automaten: räkningen och n pack ur standardlagret", async () => {
    const before = await level(st.orgId, st.centralId, st.titleId);
    await st.fake.send([st.fake.event("refill", { slot: "A1", n: 3, quantityAfter: 7 })]);
    expect(await level(st.orgId, st.machineLocId, st.titleId)).toBe(7);
    expect(await level(st.orgId, st.centralId, st.titleId)).toBe(before - 3);
    const wh = (await eventsAt(st.orgId, st.centralId)).at(-1)!;
    expect(wh).toMatchObject({ kind: "adjustment", quantity: -3, source: "kiosk" });
    expect(wh.note).toMatch(/^Automat-påfyllning L-01/);
  });

  it("ett kommando från webben: publicera, hämta, kvittera, lagerhändelse", async () => {
    const r = await createStockCommandFor(
      st.viewer,
      {
        machineId: st.machineId,
        slotId: st.slot.A1,
        kind: "waste",
        quantity: 1,
        expectedQuantity: 7,
        note: "Trasigt",
        idempotencyKey: key(),
      },
      { serviceDb: db() },
    );
    expect(r.replayed).toBe(false);
    expect(r.message).toContain("Svinn −1 i A1");
    expect(r.message).not.toMatch(/\d\s?kr\b|öre/);
    const sent = await pullAndAck(st, (c) => ({
      status: "applied",
      quantityAfter: (c.expectedQuantity ?? 0) - c.quantity,
    }));
    expect(sent.map((c) => c.id)).toContain(r.commandId);
    const cmd = await asPostgres((tx) =>
      one<{ status: string; stock_event_id: string | null }>(
        tx,
        sql`select status, stock_event_id::text as stock_event_id from public.kiosk_stock_commands
            where id = ${r.commandId}::uuid`,
      ),
    );
    expect(cmd.status).toBe("applied");
    expect(cmd.stock_event_id).not.toBeNull();
    const ev = await eventsAt(st.orgId, st.machineLocId);
    expect(ev.find((e) => e.id === cmd.stock_event_id)).toMatchObject({
      kind: "waste",
      quantity: -1,
      source: "kiosk",
    });
    expect(await level(st.orgId, st.machineLocId, st.titleId)).toBe(6);
    // Ett nytt kommando; samma nyckel igen ger inget till.
    const again = await createStockCommandFor(
      st.viewer,
      {
        machineId: st.machineId,
        slotId: st.slot.A1,
        kind: "waste",
        quantity: 1,
        expectedQuantity: 7,
        idempotencyKey: "x".repeat(8),
      },
      { serviceDb: db() },
    );
    expect(again.replayed).toBe(false);
    const replay = await createStockCommandFor(
      st.viewer,
      {
        machineId: st.machineId,
        slotId: st.slot.A1,
        kind: "waste",
        quantity: 1,
        expectedQuantity: 7,
        idempotencyKey: "x".repeat(8),
      },
      { serviceDb: db() },
    );
    expect(replay).toMatchObject({ replayed: true, commandId: again.commandId });
    // Automaten svarar konflikt: ingen lagerhändelse.
    const count = (await eventsAt(st.orgId, st.machineLocId)).length;
    await pullAndAck(st, () => ({ status: "conflict", quantityAfter: 6 }));
    const conflicted = await asPostgres((tx) =>
      one<{ status: string; stock_event_id: string | null }>(
        tx,
        sql`select status, stock_event_id::text as stock_event_id from public.kiosk_stock_commands
            where id = ${again.commandId}::uuid`,
      ),
    );
    expect(conflicted).toEqual({ status: "conflict", stock_event_id: null });
    expect(await eventsAt(st.orgId, st.machineLocId)).toHaveLength(count);
  });

  it("Lager: påfyllning i appen och kommandot drar packen en gång", async () => {
    const whBefore = await level(st.orgId, st.centralId, st.titleId);
    const machineBefore = await level(st.orgId, st.machineLocId, st.titleId);
    await asUser(st.owner, (tx) =>
      tx.execute(
        sql`select public.register_refill(${st.orgId}::uuid, ${st.machineId}::uuid, ${st.titleId}::uuid,
              2, true, now(), null)`,
      ),
    );
    // Automaten tog redan 3 pack ur lagret i dag (påfyllningen ovan): register_refill kvittar.
    expect(await level(st.orgId, st.centralId, st.titleId)).toBe(whBefore);
    const out = await createLagerCommands(db(), {
      orgId: st.orgId,
      machineIds: [st.machineId],
      actorId: st.owner.id,
    });
    expect(out).toEqual([{ machineId: st.machineId, created: 1, skipped: 0 }]);
    // En andra körning skapar inget nytt.
    const again = await createLagerCommands(db(), {
      orgId: st.orgId,
      machineIds: [st.machineId],
      actorId: st.owner.id,
    });
    expect(again[0]?.created ?? 0).toBe(0);
    const eventsBefore = (await eventsAt(st.orgId, st.machineLocId)).length;
    const sent = await pullAndAck(st, (c) => ({
      status: "applied",
      quantityAfter: (c.expectedQuantity ?? 0) + c.quantity,
    }));
    expect(sent.map((c) => [c.kind, c.quantity])).toEqual([["refill", 2]]);
    const cmd = await asPostgres((tx) =>
      one<{ origin: string; status: string; stock_event_id: string | null }>(
        tx,
        sql`select origin, status, stock_event_id::text as stock_event_id from public.kiosk_stock_commands
            where id = ${sent[0]!.id}::uuid`,
      ),
    );
    expect(cmd).toMatchObject({ origin: "lager", status: "applied" });
    expect(cmd.stock_event_id).not.toBeNull();
    // Kvittensen av ett Lager-kommando skriver ingen lagerhändelse.
    expect(await eventsAt(st.orgId, st.machineLocId)).toHaveLength(eventsBefore);
    expect(await level(st.orgId, st.centralId, st.titleId)).toBe(whBefore);
    expect(await level(st.orgId, st.machineLocId, st.titleId)).toBe(machineBefore + 2);
  });

  it("påfyllaren skickar antal men ser inga versioner, priser eller godkännanden", async () => {
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.kiosk_price_acks (organization_id, machine_id, slot_code, title_id, price_ore)
            values (${st.orgId}::uuid, ${st.machineId}::uuid, 'A1', ${st.titleId}::uuid, 6900)`,
      ),
    );
    const refiller = await createMember(st.orgId, "refiller");
    const rv = await viewerFor(refiller, st.orgId);
    const r = await createStockCommandFor(
      rv,
      {
        machineId: st.machineId,
        slotId: st.slot.A1,
        kind: "count",
        quantity: 8,
        origin: "fyll_pa",
        idempotencyKey: key(),
      },
      { serviceDb: db() },
    );
    expect(r.commandId).not.toBe("");
    const seen = await asUser(refiller, async (tx) => ({
      configs: (await rows(tx, sql`select id from public.kiosk_configs`)).length,
      prices: (await rows(tx, sql`select id from public.kiosk_slot_prices`)).length,
      acks: (await rows(tx, sql`select id from public.kiosk_price_acks`)).length,
    }));
    expect(seen).toEqual({ configs: 0, prices: 0, acks: 0 });
    const ownerSees = await asUser(st.owner, (tx) =>
      rows(tx, sql`select id from public.kiosk_price_acks`),
    );
    expect(ownerSees).toHaveLength(1);
    await expect(
      saveKioskSlotsFor(rv, {
        machineId: st.machineId,
        rows: [
          { slotId: st.slot.A1!, titleId: st.titleId, priceOre: 100, capacity: 10, hidden: false },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      stopMachineFor(
        rv,
        { machineId: st.machineId, typed: "L-01", reason: "Testar stopp", idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow();
    const ins = await asUser(refiller, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.kiosk_price_acks (organization_id, machine_id, slot_code, title_id, price_ore)
              values (${st.orgId}::uuid, ${st.machineId}::uuid, 'A2', ${st.titleId}::uuid, 100)`,
        ),
      ),
    );
    expect(ins.ok).toBe(false);
  });

  it("källan kiosk får räkning, svinn och negativ justering men aldrig köp", async () => {
    const tryKind = (kind: string, quantity: number) =>
      rollback((tx) =>
        attempt(tx, (sp) =>
          sp.execute(
            sql`insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at, source)
                values (${st.orgId}::uuid, ${st.machineLocId}::uuid, ${st.titleId}::uuid, ${kind}::public.stock_event_kind,
                        ${quantity}, now(), 'kiosk')`,
          ),
        ),
      );
    expect((await tryKind("count", 3)).ok).toBe(true);
    expect((await tryKind("waste", -1)).ok).toBe(true);
    expect((await tryKind("adjustment", -1)).ok).toBe(true);
    const sale = await tryKind("sale", -1);
    expect(sale.ok ? null : sale.code).toBe("23514");
    const plus = await tryKind("adjustment", 1);
    expect(plus.ok ? null : plus.code).toBe("23514");
  });

  it("en sen händelse i en stängd månad sparas nu med en notering", async () => {
    const old = new Date(Date.now() - 40 * 86_400_000);
    const month = `${old.toISOString().slice(0, 7)}-01`;
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into public.period_closes (organization_id, month) values (${st.orgId}::uuid, ${month}::date)`,
      ),
    );
    const r = await st.fake.send([
      st.fake.event("waste", { slot: "A1", n: 1, reason: "Trasigt" }, old.getTime()),
    ]);
    expect(r.status).toBe(200);
    const last = await asPostgres((tx) =>
      one<{ kind: string; quantity: number; note: string | null; recent: boolean }>(
        tx,
        sql`select kind::text as kind, quantity, note, occurred_at > now() - interval '1 hour' as recent
            from public.stock_events
            where organization_id = ${st.orgId}::uuid and location_id = ${st.machineLocId}::uuid
              and kind = 'waste'
            order by seq desc limit 1`,
      ),
    );
    expect(last).toMatchObject({ kind: "waste", quantity: -1, recent: true });
    expect(last.note).toContain(`Sen uppladdning, hände ${old.toISOString().slice(0, 7)}`);
  });
});
