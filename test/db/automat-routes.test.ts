/**
 * Enhetens API (/api/automat/v1/*) mot testdatabasen med låtsasenheten
 * (src/server/kiosk/testing/fake-device.ts, riktiga P-256-signaturer) och routernas
 * hanterare anropade direkt (handle + handleX, som route.ts gör).
 *
 * - Koppling: kod från Datakällor (ägaren), /pair, nyckelkoden, bekräftelse, kod en gång.
 * - Obekräftad: hjärtslag ja, händelser nej (403), tomma inställningar.
 * - Händelser: boot läser in facken, count sätter antalet, en förgiftad händelse kvitteras och
 *   parkeras utan att stoppa senare, samma seq med ett annat eventId kvitteras och loggas,
 *   nextSeq över 1.
 * - Kvittensen: två versioner med samma kommando; kvittens av den äldre avgör kommandot och
 *   skriver exakt en räkning och ett uttag, en andra kvittens av den nyare ändrar ingenting.
 *   Ett kommando som gick ut efter publiceringen avgörs ändå av en sen kvittens; ett arkiverat
 *   facks kommando skickas aldrig. Hjärtslaget flyttar aldrig appliedRevision bakåt.
 * - Samma eventId på två seq: kön fastnar inte.
 * - Spärr: 401 med samma meddelande som för en okänd enhet.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { dbKioskAuthStore, UNKNOWN_DEVICE_MESSAGE } from "../../src/server/kiosk/auth";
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
  KioskSetupError,
  loadKioskPanelFor,
  revokeKioskDeviceFor,
} from "../../src/server/kiosk/manage";
import { publishKioskConfig } from "../../src/server/kiosk/publish";
import { fingerprint, keyCodeOf } from "../../src/server/kiosk/signature";
import {
  createFakeDevice,
  routeDispatcher,
  type FakeDevice,
} from "../../src/server/kiosk/testing/fake-device";
import { createRateLimiter } from "../../src/server/rate-limit";

import { asPostgres, asUser, createOrg, createUser, db, one, rows, type TestUser } from "./helpers";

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

let ipN = 0;
const device = (nextSeq?: number): FakeDevice =>
  createFakeDevice({ handler: dispatcher, ip: `198.51.100.${(ipN += 1)}`, nextSeq });

interface Org {
  owner: TestUser;
  orgId: string;
  viewer: Viewer;
  titleId: string;
}

async function makeOrg(): Promise<Org> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [title] = await asUser(owner, (tx) =>
    tx.insert(s.titles).values({ organizationId: orgId, name: "Testpack" }).returning(),
  );
  return { owner, orgId, viewer: await viewerFor(owner, orgId), titleId: title!.id };
}

async function addMachine(o: Org, code: string): Promise<string> {
  const [m] = await asUser(o.owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: o.orgId, code, name: `Automat ${code}`, activeFrom: "2026-01-01" })
      .returning(),
  );
  return m!.id;
}

/** Kopplar en låtsasenhet till automaten och bekräftar den (som ägaren). */
async function pairAndConfirm(o: Org, machineId: string, fake: FakeDevice): Promise<void> {
  const view = await createPairingCodeFor(o.viewer, { machineId }, "http://localhost:3000");
  const r = await fake.pair(view.code);
  expect(r.status).toBe(201);
  await confirmKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
}

async function slotsOf(orgId: string, machineId: string) {
  return asPostgres((tx) =>
    rows<{ slot_code: string; quantity: number | null; count_status: string | null }>(
      tx,
      sql`select slot_code, quantity, count_status from public.kiosk_slots
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          order by slot_code`,
    ),
  );
}

describe("koppling", () => {
  let o: Org;
  let machineId: string;
  const fake = device();

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "K-01");
  });

  it("kopplar med koden; nyckelkoden räknas på nyckeln, i SQL och TS", async () => {
    const view = await createPairingCodeFor(o.viewer, { machineId }, "http://localhost:3000");
    expect(view.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(view.qr).toContain("binderlab-automat://pair?");
    const r = await fake.pair(view.code.toLowerCase());
    expect(r.status).toBe(201);
    expect(r.body.machine).toEqual({ code: "K-01", name: "Automat K-01" });
    const fp = fingerprint(Buffer.from(fake.publicKeyB64, "base64"));
    expect(fake.keyCode).toBe(keyCodeOf(fp));
    const sqlCode = await asPostgres((tx) =>
      one<{ c: string }>(tx, sql`select private.kiosk_key_code(${fp}) as c`),
    );
    expect(sqlCode.c).toBe(fake.keyCode);
    // Koden gäller en gång.
    const again = await device().pair(view.code);
    expect(again.status).toBe(400);
  });

  it("en obekräftad enhet: hjärtslag ja, händelser 403, tomma inställningar", async () => {
    const hb = await fake.heartbeat();
    expect(hb.status).toBe(200);
    expect(hb.body).toMatchObject({ confirmed: false, configRevision: 0, ackedSeq: 0 });
    const ev = await fake.send([fake.event("fault", { code: "x" })]);
    expect(ev.status).toBe(403);
    fake.nextSeq -= 1;
    const cfg = await fake.pullConfig();
    expect(cfg.status).toBe(200);
    expect(cfg.body).toMatchObject({ revision: 0, slots: [] });
    const panel = await loadKioskPanelFor(o.viewer);
    expect(panel.devices.map((d) => d.keyCode)).toEqual([fake.keyCode]);
    expect(panel.machines.map((m) => m.code)).not.toContain("K-01");
  });

  it("bekräftas med rätt kod; fel kod ger ett fel", async () => {
    await expect(
      confirmKioskDeviceFor(o.viewer, {
        deviceId: fake.deviceId!,
        keyCode: fake.keyCode === "000000" ? "000001" : "000000",
      }),
    ).rejects.toThrow();
    await confirmKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
    const hb = await fake.heartbeat();
    expect(hb.body).toMatchObject({ confirmed: true });
    expect(Number(hb.body.configRevision)).toBeGreaterThanOrEqual(1);
    const online = await asPostgres((tx) =>
      one<{ online: boolean }>(
        tx,
        sql`select sm.awish_online as online from public.source_machines sm
            join public.kiosk_devices d on d.source_machine_id = sm.id
            where d.id = ${fake.deviceId!}::uuid`,
      ),
    );
    expect(online.online).toBe(true);
  });

  it("en automat med en levande enhet får ingen ny kod", async () => {
    await expect(
      createPairingCodeFor(o.viewer, { machineId }, "http://localhost:3000"),
    ).rejects.toThrow();
  });
});

describe("händelser", () => {
  let o: Org;
  let machineId: string;
  const fake = device();

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "H-01");
    await pairAndConfirm(o, machineId, fake);
  });

  it("boot läser in facken och count sätter antalet", async () => {
    const r = await fake.send([
      fake.event("boot", {
        planogram: [
          {
            code: "A1",
            motorAddr: 1,
            motorSlot: 1,
            name: "Testpack",
            priceOre: 6900,
            capacity: 10,
          },
          { code: "A2", motorAddr: 1, motorSlot: 2, name: "Testbox", priceOre: 12900, capacity: 5 },
        ],
      }),
      fake.event("count", { slot: "A1", quantity: 7 }),
    ]);
    expect(r.status).toBe(200);
    expect(r.body.ackedSeq).toBe(2);
    expect(await slotsOf(o.orgId, machineId)).toEqual([
      { slot_code: "A1", quantity: 7, count_status: "raknat" },
      { slot_code: "A2", quantity: null, count_status: null },
    ]);
  });

  it("en förgiftad händelse kvitteras och parkeras; senare händelser räknas in", async () => {
    const poison = fake.event("count", { slot: "Z9", quantity: 1 });
    const after = fake.event("count", { slot: "A2", quantity: 3 });
    const r = await fake.send([poison, after]);
    expect(r.body.ackedSeq).toBe(after.seq);
    const ev = await asPostgres((tx) =>
      rows<{ seq: number; projected_at: Date | null; projection_error: string | null }>(
        tx,
        sql`select seq::int as seq, projected_at, projection_error from public.kiosk_events
            where device_id = ${fake.deviceId!}::uuid and seq in (${poison.seq}, ${after.seq})
            order by seq`,
      ),
    );
    expect(ev[0]!.projected_at).toBeNull();
    expect(ev[0]!.projection_error).toContain("Z9");
    expect(ev[1]!.projected_at).not.toBeNull();
    expect((await slotsOf(o.orgId, machineId))[1]).toMatchObject({ slot_code: "A2", quantity: 3 });
  });

  it("samma seq med ett annat eventId kvitteras, sparas inte och loggas", async () => {
    const e = fake.event("count", { slot: "A1", quantity: 6 });
    expect((await fake.send([e])).body.ackedSeq).toBe(e.seq);
    const twin = { ...e, eventId: crypto.randomUUID(), payload: { slot: "A1", quantity: 1 } };
    const r = await fake.send([twin]);
    expect(r.status).toBe(200);
    expect(r.body.ackedSeq).toBe(e.seq);
    // Samma händelse igen: idempotent.
    expect((await fake.send([e])).body.ackedSeq).toBe(e.seq);
    expect((await slotsOf(o.orgId, machineId))[0]).toMatchObject({ quantity: 6 });
    const conflicts = await asPostgres((tx) =>
      rows(
        tx,
        sql`select status from public.kiosk_actions
            where organization_id = ${o.orgId}::uuid and kind = 'event_conflict'`,
      ),
    );
    expect(conflicts).toEqual([{ status: "failed" }]);
  });

  it("samma eventId på seq N och N+1: kön går vidare (platshållare på N+1)", async () => {
    const e = fake.event("fault", { code: "dubblett" });
    const again = { ...fake.event("fault", { code: "dubblett" }), eventId: e.eventId };
    const r = await fake.send([e, again]);
    expect(r.status).toBe(200);
    expect(r.body.ackedSeq).toBe(again.seq);
    const ev = await asPostgres((tx) =>
      rows<{ seq: number; kind: string; dup: string | null; projected: boolean }>(
        tx,
        sql`select seq::int as seq, kind, payload->>'duplicateOf' as dup, projected_at is not null as projected
            from public.kiosk_events
            where device_id = ${fake.deviceId!}::uuid and seq in (${e.seq}, ${again.seq})
            order by seq`,
      ),
    );
    expect(ev).toEqual([
      { seq: e.seq, kind: "fault", dup: null, projected: true },
      { seq: again.seq, kind: "fault", dup: e.eventId, projected: true },
    ]);
    // Nästa händelse kvitteras som vanligt.
    const next = fake.event("fault", { code: "efter" });
    expect((await fake.send([next])).body.ackedSeq).toBe(next.seq);
  });

  it("en lucka i seq kvitteras bara fram till luckan", async () => {
    const skipped = fake.event("fault", { code: "a" });
    const later = fake.event("fault", { code: "b" });
    const r = await fake.send([later]);
    expect(r.body.ackedSeq).toBe(skipped.seq - 1);
    const filled = await fake.send([skipped]);
    expect(filled.body.ackedSeq).toBe(later.seq);
  });
});

describe("nextSeq över 1", () => {
  it("en app som sålt före kopplingen börjar på sin egen seq", async () => {
    const o = await makeOrg();
    const machineId = await addMachine(o, "N-01");
    const fake = device(100);
    await pairAndConfirm(o, machineId, fake);
    const hb = await fake.heartbeat();
    expect(hb.body.ackedSeq).toBe(99);
    const r = await fake.send([fake.event("fault", { code: "x" })]);
    expect(r.body.ackedSeq).toBe(100);
  });
});

describe("inställningar och kvittens", () => {
  it("kvittens av en äldre version avgör kommandot; en andra kvittens ändrar inget", async () => {
    const o = await makeOrg();
    const machineId = await addMachine(o, "C-01");
    const fake = device();
    await pairAndConfirm(o, machineId, fake);
    await fake.send([
      fake.event("boot", {
        planogram: [{ code: "A1", motorAddr: 1, motorSlot: 1, name: "Testpack" }],
      }),
      fake.event("count", { slot: "A1", quantity: 2 }),
    ]);
    const slot = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`select id::text as id from public.kiosk_slots
            where organization_id = ${o.orgId}::uuid and machine_id = ${machineId}::uuid`,
      ),
    );
    // Facket får en titel, så att kvittensen skriver lagerhändelser (räkning + uttag).
    const [title] = await asUser(o.owner, (tx) =>
      tx.insert(s.titles).values({ organizationId: o.orgId, name: "Kvittenspack" }).returning(),
    );
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.kiosk_slots set title_id = ${title!.id}::uuid
            where organization_id = ${o.orgId}::uuid and id = ${slot.id}::uuid`,
      ),
    );
    const kioskStock = () =>
      asPostgres((tx) =>
        rows<{ kind: string; quantity: number; loc: string }>(
          tx,
          sql`select e.kind::text as kind, e.quantity, l.kind::text as loc
              from public.stock_events e
              join public.stock_locations l on l.organization_id = e.organization_id and l.id = e.location_id
              where e.organization_id = ${o.orgId}::uuid and e.source = 'kiosk'
              order by e.seq`,
        ),
      );
    expect(await kioskStock()).toEqual([]);
    const cmd = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
              quantity, expected_quantity, expires_at, idempotency_key)
            values (${o.orgId}::uuid, ${machineId}::uuid, ${slot.id}::uuid, 'refill', 5, 2,
              now() + interval '1 day', ${`test-${crypto.randomUUID()}`})
            returning id::text as id`,
      ),
    );
    const n = await publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "command",
      actorId: o.owner.id,
    });
    const n1 = await publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "planogram",
      actorId: o.owner.id,
    });
    expect(n1.revision).toBe(n.revision + 1);

    const cfg = await fake.pullConfig();
    expect(cfg.body.revision).toBe(n1.revision);
    expect((cfg.body.commands as Array<{ id: string }>).map((c) => c.id)).toEqual([cmd.id]);
    expect(await fake.pullConfig(n1.revision)).toMatchObject({
      body: { revision: n1.revision, unchanged: true },
    });

    // Automaten hade redan tillämpat version N (samma innehåll som N+1).
    const stored = await asPostgres((tx) =>
      one<{ fingerprint: string }>(
        tx,
        sql`select fingerprint from public.kiosk_configs
            where organization_id = ${o.orgId}::uuid and machine_id = ${machineId}::uuid
              and revision = ${n.revision}`,
      ),
    );
    const ackN = await fake.ack(n.revision, stored.fingerprint, {
      commands: [{ id: cmd.id, status: "applied", quantityAfter: 7 }],
    });
    expect(ackN.status).toBe(200);
    expect(ackN.body.commands).toBe(1);

    const before = await asPostgres((tx) =>
      one<{ status: string; applied_at: Date; device_quantity: number }>(
        tx,
        sql`select status, applied_at, device_quantity from public.kiosk_stock_commands
            where id = ${cmd.id}::uuid`,
      ),
    );
    expect(before).toMatchObject({ status: "applied", device_quantity: 7 });
    // Exakt en räkning i automaten och ett uttag ur lagret.
    const stockAfterN = await kioskStock();
    expect(stockAfterN).toEqual([
      { kind: "count", quantity: 7, loc: "machine" },
      { kind: "adjustment", quantity: -5, loc: "warehouse" },
    ]);

    const ackN1 = await fake.ack(n1.revision, String(cfg.body.fingerprint), {
      commands: [{ id: cmd.id, status: "conflict", quantityAfter: 1 }],
    });
    expect(ackN1.status).toBe(200);
    expect(ackN1.body.commands).toBe(0);
    const after = await asPostgres((tx) =>
      one<{ status: string; applied_at: Date; device_quantity: number }>(
        tx,
        sql`select status, applied_at, device_quantity from public.kiosk_stock_commands
            where id = ${cmd.id}::uuid`,
      ),
    );
    expect(after).toEqual(before);
    expect((await slotsOf(o.orgId, machineId))[0]).toMatchObject({ quantity: 7 });
    // Den andra kvittensen skriver ingen lagerhändelse till.
    expect(await kioskStock()).toEqual(stockAfterN);

    const wrong = await fake.ack(n1.revision, "a".repeat(64));
    expect(wrong.status).toBe(409);
    const dev = await asPostgres((tx) =>
      one<{ applied_revision: number }>(
        tx,
        sql`select applied_revision from public.kiosk_devices where id = ${fake.deviceId!}::uuid`,
      ),
    );
    expect(dev.applied_revision).toBe(n1.revision);

    // Ett hjärtslag med en lägre version (appen ominstallerad) flyttar den aldrig bakåt.
    expect((await fake.heartbeat({ appliedRevision: 0 })).status).toBe(200);
    const dev2 = await asPostgres((tx) =>
      one<{ applied_revision: number }>(
        tx,
        sql`select applied_revision from public.kiosk_devices where id = ${fake.deviceId!}::uuid`,
      ),
    );
    expect(dev2.applied_revision).toBe(n1.revision);
  });

  it("ett kommando som gick ut efter publiceringen avgörs ändå av en sen kvittens", async () => {
    const o = await makeOrg();
    const machineId = await addMachine(o, "C-02");
    const fake = device();
    await pairAndConfirm(o, machineId, fake);
    await fake.send([
      fake.event("boot", {
        planogram: [{ code: "A1", motorAddr: 1, motorSlot: 1, name: "Testpack" }],
      }),
      fake.event("count", { slot: "A1", quantity: 2 }),
    ]);
    const slot = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`select id::text as id from public.kiosk_slots
            where organization_id = ${o.orgId}::uuid and machine_id = ${machineId}::uuid`,
      ),
    );
    const cmd = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
              quantity, expected_quantity, expires_at, idempotency_key)
            values (${o.orgId}::uuid, ${machineId}::uuid, ${slot.id}::uuid, 'refill', 3, 2,
              now() + interval '1 day', ${`test-${crypto.randomUUID()}`})
            returning id::text as id`,
      ),
    );
    const n = await publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "command",
      actorId: o.owner.id,
    });
    const cfg = await fake.pullConfig();
    expect(cfg.body.revision).toBe(n.revision);
    // Automaten var borta i mer än ett dygn: kommandot gick ut och en ny publicering avbröt det.
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.kiosk_stock_commands set expires_at = now() - interval '1 minute'
            where id = ${cmd.id}::uuid`,
      ),
    );
    await publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "planogram",
      actorId: o.owner.id,
    });
    const cancelled = await asPostgres((tx) =>
      one<{ status: string }>(
        tx,
        sql`select status from public.kiosk_stock_commands where id = ${cmd.id}::uuid`,
      ),
    );
    expect(cancelled.status).toBe("cancelled");
    const ack = await fake.ack(n.revision, String(cfg.body.fingerprint), {
      commands: [{ id: cmd.id, status: "applied", quantityAfter: 5 }],
    });
    expect(ack.body.commands).toBe(1);
    const done = await asPostgres((tx) =>
      one<{ status: string; device_quantity: number }>(
        tx,
        sql`select status, device_quantity from public.kiosk_stock_commands where id = ${cmd.id}::uuid`,
      ),
    );
    expect(done).toEqual({ status: "applied", device_quantity: 5 });
    expect((await slotsOf(o.orgId, machineId))[0]).toMatchObject({ quantity: 5 });
  });

  it("ett arkiverat facks väntande kommando skickas aldrig och avbryts", async () => {
    const o = await makeOrg();
    const machineId = await addMachine(o, "C-03");
    const fake = device();
    await pairAndConfirm(o, machineId, fake);
    await fake.send([
      fake.event("boot", {
        planogram: [{ code: "A1", motorAddr: 1, motorSlot: 1, name: "Testpack" }],
      }),
    ]);
    const slot = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`select id::text as id from public.kiosk_slots
            where organization_id = ${o.orgId}::uuid and machine_id = ${machineId}::uuid`,
      ),
    );
    const cmd = await asPostgres((tx) =>
      one<{ id: string }>(
        tx,
        sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
              quantity, expires_at, idempotency_key)
            values (${o.orgId}::uuid, ${machineId}::uuid, ${slot.id}::uuid, 'count', 4,
              now() + interval '1 day', ${`test-${crypto.randomUUID()}`})
            returning id::text as id`,
      ),
    );
    await asPostgres(async (tx) => {
      await tx.execute(
        sql`update public.kiosk_slots set archived_at = now() where id = ${slot.id}::uuid`,
      );
      await tx.execute(
        sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr, motor_slot)
            values (${o.orgId}::uuid, ${machineId}::uuid, 'A1', 1, 1)`,
      );
    });
    await publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "planogram",
      actorId: o.owner.id,
    });
    const cfg = await fake.pullConfig();
    expect(cfg.body.commands).toEqual([]);
    const row = await asPostgres((tx) =>
      one<{ status: string; config_revision: number | null }>(
        tx,
        sql`select status, config_revision from public.kiosk_stock_commands where id = ${cmd.id}::uuid`,
      ),
    );
    expect(row).toEqual({ status: "cancelled", config_revision: null });
  });
});

describe("spärr", () => {
  it("en spärrad enhet får samma 401 som en okänd", async () => {
    const o = await makeOrg();
    const machineId = await addMachine(o, "S-01");
    const fake = device();
    await pairAndConfirm(o, machineId, fake);
    await expect(
      revokeKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, typed: "S-02" }),
    ).rejects.toBeInstanceOf(KioskSetupError);
    await revokeKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, typed: "s-01" });
    const hb = await fake.heartbeat();
    expect(hb.status).toBe(401);
    expect(hb.body.error).toBe(UNKNOWN_DEVICE_MESSAGE);
    const stranger = device();
    stranger.deviceId = crypto.randomUUID();
    const unknown = await stranger.heartbeat();
    expect(unknown.status).toBe(401);
    expect(unknown.body.error).toBe(UNKNOWN_DEVICE_MESSAGE);
    // Automaten kan kopplas igen (med en ny nyckel).
    const view = await createPairingCodeFor(o.viewer, { machineId }, "http://localhost:3000");
    expect(view.code).toBeTruthy();
  });
});
