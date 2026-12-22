/**
 * Synk del B (docs/automat-api.md B.0–B.10) mot testdatabasen med låtsasenheten och
 * routernas hanterare anropade direkt:
 *
 * - Livstecknet: features, pendingCommands, pendingRelease, updateWindow; hälsan sparas, ett
 *   stickprov per 5 minuter, ett okänt värde i ett nytt fält ger aldrig 400.
 * - Fjärrkommandon: bara ägare och admin skapar (läsare och påfyllare nekas i tjänsten),
 *   samma klick två gånger ger ett kommando, ett likadant öppet kommando nekas, signaturen på
 *   GET/POST /commands, livscykeln (bara framåt, avslutat är slutgiltigt, okända id listas),
 *   avbryt, utgång, betalspärren, uppladdningsadressen och filen.
 * - price_changed: senaste ändringen vinner, en äldre händelse sparas som automatens pris,
 *   samma händelse två gånger räknas en gång, ett pris som sparas i webben vinner sedan igen.
 * - Appversioner: uppladdad APK läses, samma fil igen, ingen nedgradering, ny signerare kräver
 *   ett ja, godkänn (bara ägare och admin), GET /release med signerad adress, ota_* och
 *   livstecknets versionCode, ett misslyckat byte pausar versionen, avbryt före installation.
 * - Felkoder (B.9) och ping (B.10).
 */

import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { AuthorizationError, listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { dbKioskAuthStore } from "../../src/server/kiosk/auth";
import {
  handleCommandsGet,
  handleCommandsPost,
  handleConfig,
  handleEvents,
  handleHeartbeat,
  handlePair,
  handlePing,
  handleRelease,
  type DeviceApiDeps,
} from "../../src/server/kiosk/device-api";
import {
  cancelDeviceCommandFor,
  createDeviceCommandFor,
  readDeviceCommandFileFor,
} from "../../src/server/kiosk/device-commands";
import { handle } from "../../src/server/kiosk/http";
import { confirmKioskDeviceFor, createPairingCodeFor } from "../../src/server/kiosk/manage";
import {
  KIOSK_UPLOADS_BUCKET,
  KIOSK_APK_BUCKET,
  FileExistsError,
  LocalPrivateFileStore,
  type PrivateFileStore,
} from "../../src/server/kiosk/private-files";
import { publishKioskConfig } from "../../src/server/kiosk/publish";
import {
  approveReleaseFor,
  cancelRolloutFor,
  createReleaseFor,
  resumeReleaseFor,
} from "../../src/server/kiosk/releases";
import { buildApk } from "../../src/server/kiosk/testing/apk-builder";
import {
  createFakeDevice,
  routeDispatcher,
  type FakeDevice,
} from "../../src/server/kiosk/testing/fake-device";
import { createRateLimiter } from "../../src/server/rate-limit";

import {
  asPostgres,
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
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

const files = new LocalPrivateFileStore(mkdtempSync(path.join(tmpdir(), "automat-sync-")), {
  APP_URL: "https://binderlab.test",
  KIOSK_LOCAL_FILES_SECRET: "testnyckel-for-lokala-filer-0123456789",
});

/** Serverns klocka i testerna (kan flyttas framåt för utgång och tidsgränser). */
let shiftMs = 0;
const serverNow = () => new Date(Date.now() + shiftMs);

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** Lagret där varje uppladdningsadress misslyckas (som ett fel i Storage). */
const brokenUploads: PrivateFileStore = {
  kind: "local",
  signedUpload: async () => {
    throw new Error("lagringen svarar inte");
  },
  signedDownload: (b, p, o) => files.signedDownload(b, p, o),
  get: (b, p) => files.get(b, p),
  prefix: (b, p, n) => files.prefix(b, p, n),
};
let failUploads = false;

const deps = (): DeviceApiDeps => {
  const d = db();
  return {
    db: d,
    files: failUploads ? brokenUploads : files,
    now: serverNow,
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
  "GET /api/automat/v1/commands": (req) => handle(() => handleCommandsGet(req, deps())),
  "POST /api/automat/v1/commands": (req) => handle(() => handleCommandsPost(req, deps())),
  "GET /api/automat/v1/release": (req) => handle(() => handleRelease(req, deps())),
});

let ipN = 0;
const device = (): FakeDevice =>
  createFakeDevice({ handler: dispatcher, ip: `198.51.100.${(ipN += 1)}` });

interface Org {
  owner: TestUser;
  orgId: string;
  viewer: Viewer;
}

async function makeOrg(): Promise<Org> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  return { owner, orgId, viewer: await viewerFor(owner, orgId) };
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

async function pair(o: Org, machineId: string, fake: FakeDevice, confirm = true): Promise<void> {
  const view = await createPairingCodeFor(o.viewer, { machineId }, "http://localhost:3000");
  const r = await fake.pair(view.code);
  expect(r.status).toBe(201);
  if (confirm)
    await confirmKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
}

/** Facken A1 och A2 via automatens första planogram (boot). */
async function boot(fake: FakeDevice): Promise<void> {
  const r = await fake.send([
    fake.event("boot", {
      planogram: [
        { code: "A1", motorAddr: 1, motorSlot: 0, name: "Fack ett", priceOre: 5900 },
        { code: "A2", motorAddr: 1, motorSlot: 1, name: "Fack två", priceOre: 6900 },
      ],
    }),
  ]);
  expect(r.status).toBe(200);
}

const key = () => `k${Math.random().toString(36).slice(2, 14)}`;

async function expectForbidden(p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(AuthorizationError);
}

// ---------------------------------------------------------------------------

describe("livstecknet (B.1, B.2)", () => {
  let o: Org;
  let machineId: string;
  const fake = device();

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "SYN-01");
    await pair(o, machineId, fake, false);
  });

  it("testmaskin: får installera en ny appversion hela dygnet", async () => {
    const t = await makeOrg();
    const id = await addMachine(t, "SYN-T1");
    await db().execute(sql`update public.machines set is_test = true where id = ${id}::uuid`);
    const dev = device();
    await pair(t, id, dev, false);
    const r = await dev.heartbeat({ versionCode: 3, versionName: "0.3.0" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      updateWindow: { from: "00:00", to: "23:59", tz: "Europe/Stockholm" },
    });
  });

  it("obekräftad: features och nattfönstret, inga kommandon eller versioner", async () => {
    const r = await fake.heartbeat({ versionCode: 3, versionName: "0.3.0" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      confirmed: false,
      pendingCommands: 0,
      pendingRelease: null,
      updateWindow: { from: "03:00", to: "05:00", tz: "Europe/Stockholm" },
    });
    expect(r.body.features).toEqual(
      expect.arrayContaining([
        "commands.v1",
        "release.v1",
        "events.price_changed",
        "events.ota",
        "errors.code",
      ]),
    );
  });

  it("sparar hälsan, ett stickprov per 5 minuter och tål okända värden", async () => {
    await confirmKioskDeviceFor(o.viewer, { deviceId: fake.deviceId!, keyCode: fake.keyCode! });
    const r1 = await fake.heartbeat({
      versionCode: 4,
      versionName: "0.4.0",
      temperatureC: 6.5,
      wifiRssi: -61,
      screen: "selling",
      idle: true,
      busyReason: null,
      capabilities: ["sync_now", "ota"],
    });
    expect(r1.status).toBe(200);
    // Ett okänt läge på skärmen blir null, aldrig 400.
    const r2 = await fake.heartbeat({ versionCode: 4, screen: "dansgolv", temperatureC: "varm" });
    expect(r2.status).toBe(200);
    expect(r2.body.confirmed).toBe(true);
    const [d] = await asPostgres((tx) =>
      rows<{ version_code: number; version_name: string; health: Record<string, unknown> }>(
        tx,
        sql`select version_code, version_name, health from public.kiosk_devices
            where id = ${fake.deviceId}::uuid`,
      ),
    );
    expect(d).toMatchObject({ version_code: 4, version_name: "0.4.0" });
    expect(d!.health).toMatchObject({ screen: null, temperatureC: null });
    const samples = await asPostgres((tx) =>
      rows(tx, sql`select 1 from public.kiosk_heartbeats where device_id = ${fake.deviceId}::uuid`),
    );
    // Det obekräftade livstecknet och de två här ligger inom 5 minuter: ett stickprov.
    expect(samples).toHaveLength(1);
  });

  it("serverTime i inställningarna och händelsernas svar (C.1)", async () => {
    const c = await fake.pullConfig();
    expect(c.status).toBe(200);
    expect(typeof c.body.serverTime).toBe("number");
    const e = await fake.send([]);
    expect(typeof e.body.serverTime).toBe("number");
  });
});

// ---------------------------------------------------------------------------

describe("fjärrkommandon (B.3)", () => {
  let o: Org;
  let machineId: string;
  let viewerRole: Viewer;
  let refiller: Viewer;
  let admin: Viewer;
  const fake = device();
  const stranger = device();

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "CMD-01");
    await pair(o, machineId, fake);
    await boot(fake);
    viewerRole = await viewerFor(await createMember(o.orgId, "viewer"), o.orgId);
    refiller = await viewerFor(await createMember(o.orgId, "refiller"), o.orgId);
    admin = await viewerFor(await createMember(o.orgId, "admin"), o.orgId);
    const other = await makeOrg();
    const otherMachine = await addMachine(other, "CMD-99");
    await pair(other, otherMachine, stranger);
  });

  it("läsare och påfyllare får inte skapa kommandon", async () => {
    const raw = { machineId, command: { kind: "sync_now" }, idempotencyKey: key() };
    await expectForbidden(createDeviceCommandFor(viewerRole, raw, { serviceDb: db() }));
    await expectForbidden(createDeviceCommandFor(refiller, raw, { serviceDb: db() }));
  });

  it("samma klick två gånger ger ett kommando; ett likadant öppet nekas", async () => {
    const k = key();
    const raw = { machineId, command: { kind: "sync_now" }, idempotencyKey: k };
    const a = await createDeviceCommandFor(o.viewer, raw, { serviceDb: db() });
    const b = await createDeviceCommandFor(o.viewer, raw, { serviceDb: db() });
    expect(b).toMatchObject({ id: a.id, replayed: true });
    await expect(
      createDeviceCommandFor(admin, { ...raw, idempotencyKey: key() }, { serviceDb: db() }),
    ).rejects.toThrow(/väntar redan/);
  });

  it("omstart och test kräver ett ja; okänt fack nekas", async () => {
    await expect(
      createDeviceCommandFor(
        o.viewer,
        { machineId, command: { kind: "reboot" }, idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow();
    await expect(
      createDeviceCommandFor(
        o.viewer,
        {
          machineId,
          command: { kind: "test_vend", slot: "C9", confirmed: true },
          idempotencyKey: key(),
        },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/C9/);
  });

  it("GET kräver signaturen och en bekräftad enhet", async () => {
    const tampered = await fake.request("GET", "/api/automat/v1/commands", undefined, {
      tamper: (r) => {
        r.headers["x-automat-signature"] = Buffer.alloc(64, 1).toString("base64");
      },
    });
    expect(tampered.status).toBe(401);
    expect(tampered.body.code).toBe("bad_signature");
    const unconfirmed = device();
    const m2 = await addMachine(o, "CMD-02");
    await pair(o, m2, unconfirmed, false);
    const r = await unconfirmed.commands();
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("unconfirmed");
  });

  it("livscykeln: hämtat, pågår, klart; avslutat är slutgiltigt; okända id listas", async () => {
    const shot = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "screenshot" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    const hb = await fake.heartbeat();
    expect(hb.body.pendingCommands).toBeGreaterThanOrEqual(2);
    const g = await fake.commands();
    expect(g.status).toBe(200);
    const list = g.body.commands as Array<Record<string, unknown>>;
    const got = list.find((c) => c.id === shot.id)!;
    expect(got).toMatchObject({ kind: "screenshot", status: "delivered" });
    const upload = (got.args as { upload: { url: string; method: string; maxBytes: number } })
      .upload;
    expect(upload).toMatchObject({ method: "PUT", maxBytes: 5 * 1024 * 1024 });
    expect(upload.url).toMatch(/^https:\/\/binderlab\.test\/api\/automat\/v1\/filer\?t=/);
    // Andra organisationens enhet ser inte kommandot och kan inte svara på det.
    const foreign = await stranger.commandResults([{ id: shot.id, status: "succeeded" }]);
    expect(foreign.body).toMatchObject({ results: [], unknown: [shot.id] });

    expect((await fake.commandResults([{ id: shot.id, status: "running" }])).body.results).toEqual([
      { id: shot.id, status: "running" },
    ]);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16),
    ]);
    await files.put(KIOSK_UPLOADS_BUCKET, `${o.orgId}/${machineId}/${shot.id}.png`, png);
    const done = await fake.commandResults([
      {
        id: shot.id,
        status: "succeeded",
        result: { sizeBytes: png.length, width: 800, height: 1280 },
      },
    ]);
    expect(done.status).toBe(200);
    // Samma svar igen: inget händer. Ett annat avslut ignoreras.
    await fake.commandResults([{ id: shot.id, status: "succeeded" }]);
    const again = await fake.commandResults([
      { id: shot.id, status: "failed", reasonCode: "too_large" },
    ]);
    expect(again.body.results).toEqual([{ id: shot.id, status: "succeeded" }]);
    const unknownId = "00000000-0000-4000-8000-000000000001";
    expect(
      (await fake.commandResults([{ id: unknownId, status: "running" }])).body.unknown,
    ).toEqual([unknownId]);

    const file = await readDeviceCommandFileFor(viewerRole, shot.id, { files });
    expect(file).toMatchObject({ kind: "inline", type: "image/png" });
    if (file?.kind !== "inline") throw new Error("väntade inline");
    expect(file.bytes.byteLength).toBe(png.length);
    // Påfyllaren ser inte kommandona (RLS).
    expect(await readDeviceCommandFileFor(refiller, shot.id, { files })).toBeNull();
  });

  it("avbryt före start; automatens avslut efter avbryt sparas ändå", async () => {
    const t = await createDeviceCommandFor(
      o.viewer,
      {
        machineId,
        command: { kind: "test_vend", slot: "A2", confirmed: true },
        idempotencyKey: key(),
      },
      { serviceDb: db() },
    );
    await expectForbidden(
      cancelDeviceCommandFor(viewerRole, { machineId, commandId: t.id }, { serviceDb: db() }),
    );
    await cancelDeviceCommandFor(o.viewer, { machineId, commandId: t.id }, { serviceDb: db() });
    const g = await fake.commands();
    expect((g.body.commands as Array<{ id: string }>).some((c) => c.id === t.id)).toBe(false);
    const r = await fake.commandResults([
      { id: t.id, status: "succeeded", result: { outcome: "TEST_OK", itemResult: "DELIVERED" } },
    ]);
    expect(r.body.results).toEqual([{ id: t.id, status: "succeeded" }]);
  });

  it("ett kommando som passerat expiresAt skickas inte", async () => {
    const c = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "read_diagnostics" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    shiftMs = 16 * 60_000;
    try {
      const g = await fake.commands();
      expect((g.body.commands as Array<{ id: string }>).some((x) => x.id === c.id)).toBe(false);
      const [row] = await asPostgres((tx) =>
        rows<{ status: string }>(
          tx,
          sql`select status from public.kiosk_device_commands where id = ${c.id}::uuid`,
        ),
      );
      expect(row!.status).toBe("expired");
    } finally {
      shiftMs = 0;
    }
  });

  it("loggarna går via en signerad adress; innehållet kontrolleras först", async () => {
    const logs = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "upload_logs" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    await fake.commands();
    const zipPath = `${o.orgId}/${machineId}/${logs.id}.zip`;
    await files.put(KIOSK_UPLOADS_BUCKET, zipPath, Buffer.from("inte en zip"));
    await fake.commandResults([{ id: logs.id, status: "succeeded", result: { sizeBytes: 11 } }]);
    expect(await readDeviceCommandFileFor(o.viewer, logs.id, { files })).toBeNull();
    await files.put(
      KIOSK_UPLOADS_BUCKET,
      zipPath,
      Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]),
    );
    const file = await readDeviceCommandFileFor(viewerRole, logs.id, { files });
    expect(file).toMatchObject({ kind: "redirect" });
    if (file?.kind !== "redirect") throw new Error("väntade redirect");
    expect(file.url).toMatch(/^https:\/\/binderlab\.test\/api\/automat\/v1\/filer\?t=/);
    expect(file.name).toMatch(/^CMD-01-loggar-[0-9a-f]{8}\.zip$/);
    expect(await readDeviceCommandFileFor(refiller, logs.id, { files })).toBeNull();
  });

  it("ett fel i lagringen stoppar bara uppladdningskommandot, inte de andra", async () => {
    const shot = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "screenshot" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    const diag = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "read_diagnostics" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    failUploads = true;
    let g;
    try {
      g = await fake.commands();
    } finally {
      failUploads = false;
    }
    expect(g.status).toBe(200);
    const ids = (g.body.commands as Array<{ id: string }>).map((c) => c.id);
    expect(ids).toContain(diag.id);
    expect(ids).not.toContain(shot.id);
    // Nästa hämtning (lagringen svarar igen) har skärmbilden med adress.
    const again = (await fake.commands()).body.commands as Array<{
      id: string;
      args: Record<string, unknown>;
    }>;
    expect(again.find((c) => c.id === shot.id)?.args.upload).toBeTruthy();
    await fake.commandResults([
      { id: shot.id, status: "failed", reasonCode: "too_large" },
      { id: diag.id, status: "succeeded", result: {} },
    ]);
  });

  it("ett avbrutet kommando som automaten hämtat räknas en stund, så att den hämtar igen", async () => {
    const t = await createDeviceCommandFor(
      o.viewer,
      {
        machineId,
        command: { kind: "test_vend", slot: "A1", confirmed: true },
        idempotencyKey: key(),
      },
      { serviceDb: db() },
    );
    await fake.commands();
    const before = (await fake.heartbeat()).body.pendingCommands as number;
    await cancelDeviceCommandFor(o.viewer, { machineId, commandId: t.id }, { serviceDb: db() });
    expect((await fake.heartbeat()).body.pendingCommands).toBe(before);
    const g = await fake.commands();
    expect((g.body.commands as Array<{ id: string }>).some((c) => c.id === t.id)).toBe(false);
    shiftMs = 13 * 60_000;
    try {
      const hb = await fake.heartbeat();
      const [open] = await asPostgres((tx) =>
        rows<{ n: number }>(
          tx,
          sql`select count(*)::int as n from public.kiosk_device_commands
              where device_id = ${fake.deviceId}::uuid
                and status in ('queued', 'delivered', 'deferred', 'running')
                and expires_at > ${serverNow().toISOString()}::timestamptz`,
        ),
      );
      // Efter 12 minuter räknas bara de öppna.
      expect(hb.body.pendingCommands).toBe(Number(open!.n));
    } finally {
      shiftMs = 0;
    }
  });

  it("betalspärren släpps aldrig på distans", async () => {
    await fake.heartbeat({ latch: { vend: "MOTOR_TIMEOUT", payment: "Köp 123 okänt" } });
    await expect(
      createDeviceCommandFor(
        o.viewer,
        { machineId, command: { kind: "resume_after_fault" }, idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/Att granska/);
    await fake.heartbeat({ latch: { vend: "MOTOR_TIMEOUT", payment: null } });
    const ok = await createDeviceCommandFor(
      o.viewer,
      { machineId, command: { kind: "resume_after_fault" }, idempotencyKey: key() },
      { serviceDb: db() },
    );
    const g = await fake.commands();
    const got = (g.body.commands as Array<{ id: string; args: Record<string, unknown> }>).find(
      (x) => x.id === ok.id,
    );
    expect(got?.args).toEqual({ expectedFault: "MOTOR_TIMEOUT" });
  });
});

// ---------------------------------------------------------------------------

describe("pris ändrat på automaten (B.5)", () => {
  let o: Org;
  let machineId: string;
  const fake = device();

  async function price(code: string) {
    const [p] = await asPostgres((tx) =>
      rows<{ price_ore: string; price_source: string; device_price_ore: string | null }>(
        tx,
        sql`select p.price_ore, p.price_source, p.device_price_ore from public.kiosk_slot_prices p
            join public.kiosk_slots s on s.organization_id = p.organization_id and s.id = p.slot_id
            where s.machine_id = ${machineId}::uuid and s.slot_code = ${code} and s.archived_at is null`,
      ),
    );
    return p
      ? {
          ore: Number(p.price_ore),
          source: p.price_source,
          device: p.device_price_ore === null ? null : Number(p.device_price_ore),
        }
      : null;
  }

  async function panelPrice(code: string, ore: number) {
    await asUser(o.owner, (tx) =>
      tx.execute(sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore)
                     select s.organization_id, s.machine_id, s.id, ${ore}
                     from public.kiosk_slots s
                     where s.machine_id = ${machineId}::uuid and s.slot_code = ${code} and s.archived_at is null
                     on conflict (organization_id, slot_id) do update set price_ore = excluded.price_ore`),
    );
  }

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "PRI-01");
    await pair(o, machineId, fake);
    await boot(fake);
  });

  it("en nyare ändring på automaten blir utkastets pris; samma händelse två gånger räknas en gång", async () => {
    await panelPrice("A1", 5900);
    const e = fake.event(
      "price_changed",
      {
        slot: "A1",
        priceOre: 7900,
        previousPriceOre: 5900,
        source: "device",
        at: Date.now() + 1000,
      },
      Date.now() + 1000,
    );
    expect((await fake.send([e])).status).toBe(200);
    expect(await price("A1")).toMatchObject({ ore: 7900, source: "device" });
    // Samma seq igen (automaten skickar om): ingenting nytt.
    expect((await fake.send([e])).status).toBe(200);
    const stored = await asPostgres((tx) =>
      rows(
        tx,
        sql`select 1 from public.kiosk_events where device_id = ${fake.deviceId}::uuid and kind = 'price_changed'`,
      ),
    );
    expect(stored).toHaveLength(1);
  });

  it("en äldre ändring sparas bara som automatens pris", async () => {
    await panelPrice("A2", 6900);
    const old = Date.now() - 3_600_000;
    await fake.send(
      [fake.event("price_changed", { slot: "A2", priceOre: 4900, source: "device", at: old }, old)],
      Date.now(),
    );
    expect(await price("A2")).toMatchObject({ ore: 6900, source: "panel", device: 4900 });
    const [ev] = await asPostgres((tx) =>
      rows<{ projection_error: string | null; projected_at: unknown }>(
        tx,
        sql`select projection_error, projected_at from public.kiosk_events
            where device_id = ${fake.deviceId}::uuid and kind = 'price_changed' order by seq desc limit 1`,
      ),
    );
    expect(ev!.projected_at).not.toBeNull();
    expect(ev!.projection_error).toMatch(/Binderlabs pris är nyare/);
  });

  it("ett pris som sparas i webben efteråt vinner igen", async () => {
    await panelPrice("A1", 8900);
    expect(await price("A1")).toMatchObject({ ore: 8900, source: "panel" });
  });

  async function lastNote(): Promise<string | null> {
    const [ev] = await asPostgres((tx) =>
      rows<{ projection_error: string | null }>(
        tx,
        sql`select projection_error from public.kiosk_events
            where device_id = ${fake.deviceId}::uuid order by seq desc limit 1`,
      ),
    );
    return ev!.projection_error;
  }

  const publish = () =>
    publishKioskConfig(db(), {
      orgId: o.orgId,
      machineId,
      reason: "planogram",
      actorId: o.owner.id,
    });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("en ändring på automaten från en äldre version förlorar mot ett publicerat pris", async () => {
    await panelPrice("A1", 8900);
    const r1 = await publish();
    await panelPrice("A1", 6000);
    const r2 = await publish();
    expect(r2.revision).toBeGreaterThan(r1.revision);
    // Automaten hade r1 och ändrade (efter webbens ändring) till 7500; r2 bytte priset, så
    // automaten släpper sin ändring och säljer för 6000. Utkastet ska stå kvar.
    const now = Date.now();
    await fake.send([
      fake.event(
        "price_changed",
        { slot: "A1", priceOre: 7500, source: "device", at: now, basedOnRevision: r1.revision },
        now,
      ),
    ]);
    expect(await price("A1")).toMatchObject({ ore: 6000, source: "panel", device: 7500 });
    expect(await lastNote()).toMatch(/Binderlabs pris är nyare/);
    // Från den senaste versionen: automatens ändring vinner (senaste ändringen).
    const later = Date.now() + 5;
    await pause(10);
    await fake.send([
      fake.event(
        "price_changed",
        { slot: "A1", priceOre: 7700, source: "device", at: later, basedOnRevision: r2.revision },
        later,
      ),
    ]);
    expect(await price("A1")).toMatchObject({ ore: 7700, source: "device", device: 7700 });
  });

  it("utan basedOnRevision: ändrat före en publicering som bytte priset förlorar", async () => {
    await panelPrice("A2", 6100);
    await publish();
    await pause(20);
    await panelPrice("A2", 6200);
    await pause(20);
    const edited = Date.now();
    await pause(20);
    await publish();
    await fake.send([
      fake.event(
        "price_changed",
        { slot: "A2", priceOre: 5000, source: "device", at: edited },
        edited,
      ),
    ]);
    expect(await price("A2")).toMatchObject({ ore: 6200, source: "panel", device: 5000 });
  });

  it("en klocka som inte är rättad eller går före vinner aldrig", async () => {
    await panelPrice("A2", 6300);
    await pause(20);
    const now = Date.now();
    await fake.send(
      [
        fake.event(
          "price_changed",
          { slot: "A2", priceOre: 5100, source: "device", at: now, clockTrusted: false },
          now,
        ),
      ],
      now,
    );
    expect(await price("A2")).toMatchObject({ ore: 6300, source: "panel", device: 5100 });
    // En timme fram (men skickad med rätt tid): räknas som mottagningstiden, så en senare
    // ändring på automaten vinner ändå.
    const future = Date.now() + 3_600_000;
    await fake.send(
      [fake.event("price_changed", { slot: "A2", priceOre: 5200, source: "device" }, future)],
      Date.now(),
    );
    expect(await price("A2")).toMatchObject({ ore: 5200, source: "device" });
    await pause(20);
    const next = Date.now();
    await fake.send(
      [fake.event("price_changed", { slot: "A2", priceOre: 5300, source: "device" }, next)],
      next,
    );
    expect(await price("A2")).toMatchObject({ ore: 5300, source: "device" });
  });

  it("en rad utan stämpel: en äldre händelse flyttar inte jämförelsen till nu", async () => {
    await panelPrice("A2", 6400);
    await asPostgres(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update public.kiosk_slot_prices p set price_changed_at = null,
              updated_at = now() - interval '1 hour', device_price_at = null
            from public.kiosk_slots s
            where s.organization_id = p.organization_id and s.id = p.slot_id
              and s.machine_id = ${machineId}::uuid and s.slot_code = 'A2'`,
      );
    });
    // Automaten har den senaste versionen (ingen publicering efter dess version).
    const { revision } = await publish();
    const old = Date.now() - 2 * 3_600_000;
    const ev = (ore: number, at: number) =>
      fake.event(
        "price_changed",
        { slot: "A2", priceOre: ore, source: "device", basedOnRevision: revision },
        at,
      );
    await fake.send([ev(4000, old)], Date.now());
    expect(await price("A2")).toMatchObject({ ore: 6400, device: 4000 });
    await fake.send([ev(4100, Date.now() - 30 * 60_000)], Date.now());
    expect(await price("A2")).toMatchObject({ ore: 4100, source: "device" });
  });

  it("ett okänt fack parkeras inte tyst: händelsen får ett fel", async () => {
    await fake.send([
      fake.event("price_changed", { slot: "B7", priceOre: 100, source: "device", at: Date.now() }),
    ]);
    const [ev] = await asPostgres((tx) =>
      rows<{ projection_error: string | null }>(
        tx,
        sql`select projection_error from public.kiosk_events
            where device_id = ${fake.deviceId}::uuid and kind = 'price_changed' order by seq desc limit 1`,
      ),
    );
    expect(ev!.projection_error).toMatch(/B7/);
  });
});

// ---------------------------------------------------------------------------

describe("appversioner (B.7)", () => {
  let o: Org;
  let machineId: string;
  let viewerRole: Viewer;
  const fake = device();
  const CERT = Buffer.from("testcertifikat-for-appversioner-0001", "latin1");
  const OTHER = Buffer.from("ett-annat-testcertifikat-0002", "latin1");

  async function upload(spec: {
    versionCode: number;
    versionName: string;
    cert?: Buffer;
    pkg?: string;
  }): Promise<string> {
    const bytes = buildApk({
      packageName: spec.pkg ?? "se.binderlab.automat",
      versionCode: spec.versionCode,
      versionName: spec.versionName,
      cert: spec.cert ?? CERT,
    });
    const p = `${o.orgId}/${crypto.randomUUID()}.apk`;
    await files.put(KIOSK_APK_BUCKET, p, bytes);
    return p;
  }

  async function rollout(id: string) {
    const [r] = await asPostgres((tx) =>
      rows<{ status: string; reason: string | null }>(
        tx,
        sql`select status, reason from public.kiosk_app_rollouts where id = ${id}::uuid`,
      ),
    );
    return r!;
  }

  beforeAll(async () => {
    o = await makeOrg();
    machineId = await addMachine(o, "OTA-01");
    await pair(o, machineId, fake);
    viewerRole = await viewerFor(await createMember(o.orgId, "viewer"), o.orgId);
    await fake.heartbeat({ versionCode: 1, versionName: "0.1.0" });
  });

  let v2: string;
  let v3: string;
  let v4: string;

  it("en uppladdad APK skrivs aldrig över", async () => {
    const p = await upload({ versionCode: 2, versionName: "0.2.0" });
    await expect(files.put(KIOSK_APK_BUCKET, p, Buffer.from("annat"))).rejects.toBeInstanceOf(
      FileExistsError,
    );
    // Automatens loggar och skärmbilder får skrivas om (automaten försöker igen).
    const q = `${o.orgId}/${machineId}/${crypto.randomUUID()}.png`;
    await files.put(KIOSK_UPLOADS_BUCKET, q, Buffer.from("ett"));
    await files.put(KIOSK_UPLOADS_BUCKET, q, Buffer.from("två"));
  });

  it("läser APK:n; samma fil igen; fel app och nedgradering nekas", async () => {
    const p = await upload({ versionCode: 2, versionName: "0.2.0" });
    const r = await createReleaseFor(o.viewer, { storagePath: p }, { serviceDb: db(), files });
    expect(r.kind).toBe("created");
    if (r.kind !== "created") throw new Error("väntade created");
    v2 = r.releaseId;
    expect(r.info).toMatchObject({
      versionCode: 2,
      versionName: "0.2.0",
      signerSha256: createHash("sha256").update(CERT).digest("hex"),
    });
    const again = await createReleaseFor(
      o.viewer,
      { storagePath: await upload({ versionCode: 2, versionName: "0.2.0" }) },
      { serviceDb: db(), files },
    );
    expect(again).toMatchObject({ kind: "created", releaseId: v2, replayed: true });
    await expect(
      createReleaseFor(
        o.viewer,
        {
          storagePath: await upload({ versionCode: 9, versionName: "9", pkg: "com.example.annan" }),
        },
        { serviceDb: db(), files },
      ),
    ).rejects.toThrow(/inte Binderlab Automat/);
    await expect(
      createReleaseFor(
        o.viewer,
        { storagePath: await upload({ versionCode: 1, versionName: "0.0.9", cert: OTHER }) },
        { serviceDb: db(), files },
      ),
    ).rejects.toThrow(/nyare/);
    await expectForbidden(
      createReleaseFor(viewerRole, { storagePath: p }, { serviceDb: db(), files }),
    );
    // En annan organisations sökväg godtas aldrig.
    await expect(
      createReleaseFor(
        o.viewer,
        { storagePath: `00000000-0000-4000-8000-000000000000/${crypto.randomUUID()}.apk` },
        { serviceDb: db(), files },
      ),
    ).rejects.toThrow(/Ladda upp/);
  });

  it("en ny signerare kräver ett uttryckligt ja", async () => {
    const p = await upload({ versionCode: 3, versionName: "0.3.0", cert: OTHER });
    const ask = await createReleaseFor(o.viewer, { storagePath: p }, { serviceDb: db(), files });
    expect(ask.kind).toBe("signer_changed");
    const yes = await createReleaseFor(
      o.viewer,
      { storagePath: p, confirmSignerChange: true },
      { serviceDb: db(), files },
    );
    expect(yes.kind).toBe("created");
    if (yes.kind === "created") v3 = yes.releaseId;
  });

  it("godkänn → pendingRelease → GET /release → ota_* → installerad", async () => {
    await expectForbidden(
      approveReleaseFor(
        viewerRole,
        { releaseId: v2, machineId, idempotencyKey: key() },
        { serviceDb: db() },
      ),
    );
    const k = key();
    const a = await approveReleaseFor(
      o.viewer,
      { releaseId: v2, machineId, idempotencyKey: k },
      { serviceDb: db() },
    );
    const a2 = await approveReleaseFor(
      o.viewer,
      { releaseId: v2, machineId, idempotencyKey: k },
      { serviceDb: db() },
    );
    expect(a2).toMatchObject({ rolloutId: a.rolloutId, replayed: true });

    const hb = await fake.heartbeat({ versionCode: 1 });
    expect(hb.body.pendingRelease).toEqual({ releaseId: v2, versionCode: 2 });
    const rel = await fake.release();
    expect(rel.status).toBe(200);
    expect(rel.body.release).toMatchObject({
      releaseId: v2,
      versionCode: 2,
      versionName: "0.2.0",
      signerSha256: createHash("sha256").update(CERT).digest("hex"),
    });
    const url = (rel.body.release as { apkUrl: string }).apkUrl;
    expect(url).toMatch(/^https:\/\/binderlab\.test\/api\/automat\/v1\/filer\?t=/);

    await fake.send([
      fake.event("ota_downloaded", {
        releaseId: v2,
        versionCode: 2,
        sha256: "0".repeat(64),
        sizeBytes: 1,
      }),
      fake.event("ota_installing", { releaseId: v2, versionCode: 2, fromVersionCode: 1 }),
    ]);
    expect((await rollout(a.rolloutId)).status).toBe("installing");
    // Avbryt går inte när installationen börjat.
    await expect(
      cancelRolloutFor(o.viewer, { rolloutId: a.rolloutId }, { serviceDb: db() }),
    ).rejects.toThrow(/redan/);
    const after = await fake.heartbeat({ versionCode: 2, versionName: "0.2.0" });
    expect(after.body.pendingRelease).toBeNull();
    expect((await rollout(a.rolloutId)).status).toBe("installed");
    // Ett sent ota_downloaded flyttar inte bytet bakåt.
    await fake.send([fake.event("ota_downloaded", { releaseId: v2, versionCode: 2 })]);
    expect((await rollout(a.rolloutId)).status).toBe("installed");
    expect((await fake.release()).body.release).toBeNull();
  });

  it("ett misslyckat byte pausar versionen; avbryt före installation", async () => {
    const a = await approveReleaseFor(
      o.viewer,
      { releaseId: v3, machineId, idempotencyKey: key() },
      { serviceDb: db() },
    );
    await fake.send([
      fake.event("ota_failed", {
        releaseId: v3,
        versionCode: 3,
        stage: "verify",
        reason: "signer_mismatch",
      }),
    ]);
    expect(await rollout(a.rolloutId)).toMatchObject({
      status: "failed",
      reason: "signer_mismatch",
    });
    const hb = await fake.heartbeat({ versionCode: 2 });
    expect(hb.body.pendingRelease).toBeNull();
    await expect(
      approveReleaseFor(
        o.viewer,
        { releaseId: v3, machineId, idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/pausad/);
    await resumeReleaseFor(o.viewer, { releaseId: v3 }, { serviceDb: db() });
    // Automaten provar aldrig igen en version som misslyckats på den: nytt godkännande nekas.
    await expect(
      approveReleaseFor(
        o.viewer,
        { releaseId: v3, machineId, idempotencyKey: key() },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/redan misslyckats/);
    // Ett misslyckande utan känd version ("unknown") sparas med en notering, parkeras inte.
    await fake.send([fake.event("ota_failed", { releaseId: "unknown", reason: "no_state" })]);
    const [ev] = await asPostgres((tx) =>
      rows<{ projection_error: string | null; projected_at: unknown }>(
        tx,
        sql`select projection_error, projected_at from public.kiosk_events
            where device_id = ${fake.deviceId}::uuid order by seq desc limit 1`,
      ),
    );
    expect(ev!.projected_at).not.toBeNull();
    expect(ev!.projection_error).toMatch(/Okänd appversion/);

    const r4 = await createReleaseFor(
      o.viewer,
      { storagePath: await upload({ versionCode: 4, versionName: "0.4.0", cert: OTHER }) },
      { serviceDb: db(), files },
    );
    if (r4.kind !== "created") throw new Error("väntade created");
    v4 = r4.releaseId;
    const b = await approveReleaseFor(
      o.viewer,
      { releaseId: v4, machineId, idempotencyKey: key() },
      { serviceDb: db() },
    );
    expect((await fake.heartbeat({ versionCode: 2 })).body.pendingRelease).toEqual({
      releaseId: v4,
      versionCode: 4,
    });
    await cancelRolloutFor(o.viewer, { rolloutId: b.rolloutId }, { serviceDb: db() });
    expect((await rollout(b.rolloutId)).status).toBe("cancelled");
    expect((await fake.heartbeat({ versionCode: 2 })).body.pendingRelease).toBeNull();
  });

  it("installerar men rapporterar inte den nya versionen inom 15 minuter: misslyckat", async () => {
    const a = await approveReleaseFor(
      o.viewer,
      { releaseId: v4, machineId, idempotencyKey: key() },
      { serviceDb: db() },
    );
    await fake.send([
      fake.event("ota_installing", { releaseId: v4, versionCode: 4, fromVersionCode: 2 }),
    ]);
    shiftMs = 16 * 60_000;
    try {
      await fake.heartbeat({ versionCode: 2 });
    } finally {
      shiftMs = 0;
    }
    expect(await rollout(a.rolloutId)).toMatchObject({
      status: "failed",
      reason: "health_timeout",
    });
  });
});

// ---------------------------------------------------------------------------

describe("felkoder (B.9) och ping (B.10)", () => {
  it("okänd enhet och fel klocka har en code", async () => {
    const fake = device();
    fake.deviceId = "00000000-0000-4000-8000-0000000000aa";
    const r = await fake.heartbeat();
    expect(r.status).toBe(401);
    expect(r.body.code).toBe("unknown_device");
    const skew = await fake.request(
      "POST",
      "/api/automat/v1/heartbeat",
      {},
      { ts: Date.now() - 3_600_000 },
    );
    expect(skew.status).toBe(401);
    expect(skew.body).toMatchObject({ code: "clock" });
  });

  it("ping svarar 204 med serverns tid", async () => {
    const r = await handle(async () => handlePing(() => new Date(1_765_900_000_000)));
    expect(r.status).toBe(204);
    expect(r.headers.get("x-automat-server-time")).toBe("1765900000000");
  });
});
