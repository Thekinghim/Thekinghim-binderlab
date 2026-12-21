/**
 * Enhetens API (/api/automat/v1/*): koppling, livstecken, händelser, inställningar och
 * kvittens. Routerna i src/app/api/automat/v1 är tunna skal runt funktionerna här; testerna
 * (test/db/automat-routes.test.ts) anropar routerna direkt med låtsasautomaten.
 *
 * Allt körs med systemrollen och avgränsas av organisationen och automaten ur enhetens rad
 * (./auth.ts), aldrig ur anropet. Kontraktet: docs/automat-api.md.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { freshServiceDb, type Db, type Tx } from "@/db/client";
import { clientIp } from "@/server/request-info";
import { safeErrorForLog } from "@/server/errors";

import {
  authenticateDevice,
  BAD_SIGNATURE_MESSAGE,
  canonicalFor,
  checkSkew,
  consumeOrThrow,
  defaultAuthDeps,
  readSignedHeaders,
  RATE_MESSAGE,
  type AuthenticatedDevice,
  type KioskAuthDeps,
} from "./auth";
import {
  commandStockEffect,
  type StockCommandKind,
  type StockCommandOrigin,
} from "./commands-model";
import { ackSchema, configFingerprint, emptyConfigBody, type ConfigBody } from "./config-model";
import { markKioskOnline } from "./connectivity";
import { deliverDeviceCommands, pendingCommandCount, storeCommandResults } from "./device-commands";
import { eventsBatchSchema, projectDeviceEvents, storeKioskEvents } from "./events";
import {
  HEARTBEAT_SAMPLE_MS,
  healthOf,
  heartbeatSchema,
  SERVER_FEATURES,
  updateWindowFor,
} from "./heartbeat-model";
import { json, KioskHttpError, parseJson, readBody } from "./http";
import { badSignatureLimit, ipLimit, MAX_BODY, MAX_PAIR_ATTEMPTS, pairLimit } from "./limits";
import { syncKioskPriceAlerts } from "./price-guard";
import type { PrivateFileStore } from "./private-files";
import { configLock, publishKioskConfig } from "./publish";
import { pendingReleaseFor, reconcileRollouts, releaseForDevice } from "./releases";
import {
  fingerprint,
  hashPairingCode,
  keyCodeOf,
  normalizePairingCode,
  p256KeyOf,
  verifySignature,
} from "./signature";
import { ensureKioskSource, ensureKioskSourceMachine } from "./source";
import { writeKioskStock } from "./stock";

type Row = Record<string, unknown>;

async function q<T extends Row>(db: Db | Tx, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export interface DeviceApiDeps {
  readonly db?: Db;
  readonly auth?: KioskAuthDeps;
  readonly now?: () => Date;
  /** Privata filer (uppladdningar och APK); standard: kioskPrivateStore(). */
  readonly files?: PrivateFileStore;
}

async function resolve(deps: DeviceApiDeps) {
  const db = deps.db ?? (await freshServiceDb());
  const auth = deps.auth ?? defaultAuthDeps(db);
  const now = deps.now ?? (() => new Date(auth.now()));
  return { db, auth, now };
}

export const CODE_MESSAGE = "Koden gäller inte längre. Skapa en ny i Binderlab.";
export const LIVE_DEVICE_MESSAGE =
  "Automaten har redan en kopplad enhet. Spärra den först i Binderlab.";

// ---------------------------------------------------------------------------
// POST /pair
// ---------------------------------------------------------------------------

export const pairSchema = z.object({
  code: z.string().min(1, "Koden saknas.").max(20),
  publicKey: z.string().min(40, "Nyckeln saknas.").max(400),
  appVersion: z.string().trim().min(1).max(40),
  mode: z.enum(["SIMULATOR", "REAL"]),
  deviceLabel: z.string().trim().max(80).nullable().optional(),
  nextSeq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
});

export interface PairResponse {
  readonly deviceId: string;
  readonly keyCode: string;
  readonly machine: { readonly code: string; readonly name: string };
  readonly config: { readonly revision: number };
}

type PairOutcome =
  | { kind: "ok"; body: PairResponse }
  | { kind: "invalid" }
  | { kind: "bad_signature" }
  | { kind: "live_device" }
  | { kind: "key_in_use" };

export async function handlePair(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const headers = readSignedHeaders(req, { pair: true });
  const { db, auth, now } = await resolve(deps);
  const ip = clientIp(req.headers);
  await consumeOrThrow(auth.limiter, [ipLimit(ip), pairLimit(ip)]);
  checkSkew(headers.ts, auth.now());
  const raw = await readBody(req, MAX_BODY.pair);
  const input = pairSchema.parse(parseJson(raw));
  const code = normalizePairingCode(input.code);
  if (!code) throw new KioskHttpError(400, CODE_MESSAGE, { code: "bad_code" });
  const spki = Buffer.from(input.publicKey, "base64");
  if (!p256KeyOf(spki)) {
    throw new KioskHttpError(400, "Nyckeln ska vara EC P-256 (SPKI, base64).");
  }
  const text = canonicalFor(req, headers, raw);
  const at = now();

  const outcome = await db.transaction(async (tx): Promise<PairOutcome> => {
    const [row] = await q<Row>(
      tx,
      sql`select c.id::text as id, c.organization_id::text as org_id, c.machine_id::text as machine_id,
                 c.attempts, c.created_by::text as created_by,
                 o.is_demo, o.archived_at is not null as org_archived,
                 m.archived_at is not null as machine_archived, m.code as machine_code,
                 m.name as machine_name
          from private.kiosk_pairing_codes c
          join public.organizations o on o.id = c.organization_id
          join public.machines m on m.organization_id = c.organization_id and m.id = c.machine_id
          where c.code_hash = ${hashPairingCode(code)} and c.used_at is null
            and c.expires_at > ${at.toISOString()}::timestamptz
          for update of c`,
    );
    if (
      !row ||
      row.is_demo === true ||
      row.org_archived === true ||
      row.machine_archived === true
    ) {
      return { kind: "invalid" };
    }
    if (!verifySignature(spki, text, headers.signature)) {
      // Rätt kod men fel signatur: räknas. Vid 5 bränns koden.
      await tx.execute(
        sql`update private.kiosk_pairing_codes
            set attempts = attempts + 1,
                expires_at = case when attempts + 1 >= ${MAX_PAIR_ATTEMPTS}
                                  then ${at.toISOString()}::timestamptz else expires_at end
            where id = ${String(row.id)}::uuid`,
      );
      return { kind: "bad_signature" };
    }
    const orgId = String(row.org_id);
    const machineId = String(row.machine_id);
    const [live] = await q<Row>(
      tx,
      sql`select 1 as x from public.kiosk_devices
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
            and revoked_at is null`,
    );
    if (live) return { kind: "live_device" };
    const fp = fingerprint(spki);
    const [used] = await q<Row>(
      tx,
      sql`select 1 as x from public.kiosk_devices where key_fingerprint = ${fp}`,
    );
    if (used) return { kind: "key_in_use" };

    const dataSourceId = await ensureKioskSource(tx, orgId);
    const sourceMachineId = await ensureKioskSourceMachine(tx, {
      orgId,
      dataSourceId,
      machineId,
      machineCode: String(row.machine_code),
    });
    const [device] = await q<{ id: string }>(
      tx,
      sql`insert into public.kiosk_devices (organization_id, data_source_id, source_machine_id,
            machine_id, public_key, key_fingerprint, label, paired_at, paired_by, app_version, mode,
            last_seq)
          values (${orgId}::uuid, ${dataSourceId}::uuid, ${sourceMachineId}::uuid, ${machineId}::uuid,
            ${spki}, ${fp}, ${input.deviceLabel?.trim() || null}, ${at.toISOString()}::timestamptz,
            ${String(row.created_by)}::uuid, ${input.appVersion}, ${input.mode}, ${input.nextSeq - 1})
          returning id::text as id`,
    );
    const deviceId = device!.id;
    await tx.execute(
      sql`update private.kiosk_pairing_codes
          set used_at = ${at.toISOString()}::timestamptz, used_by_device = ${deviceId}::uuid
          where id = ${String(row.id)}::uuid`,
    );
    await tx.execute(
      sql`insert into public.kiosk_actions (organization_id, machine_id, actor_id, kind, request,
            idempotency_key, status)
          values (${orgId}::uuid, ${machineId}::uuid, ${String(row.created_by)}::uuid, 'pair',
            ${JSON.stringify({ deviceId, appVersion: input.appVersion, mode: input.mode })}::jsonb,
            ${`pair:${deviceId}`}, 'ok')`,
    );
    const { revision } = await publishKioskConfig(
      tx,
      { orgId, machineId, reason: "pairing", actorId: String(row.created_by), onlyIfNone: true },
      at,
    );
    return {
      kind: "ok",
      body: {
        deviceId,
        keyCode: keyCodeOf(fp),
        machine: { code: String(row.machine_code), name: String(row.machine_name) },
        config: { revision },
      },
    };
  });

  switch (outcome.kind) {
    case "ok":
      return json(201, outcome.body);
    case "invalid":
      throw new KioskHttpError(400, CODE_MESSAGE, { code: "bad_code" });
    case "bad_signature": {
      const decision = await auth.limiter.consume([badSignatureLimit(ip)]);
      if (!decision.allowed) throw new KioskHttpError(429, RATE_MESSAGE);
      throw new KioskHttpError(401, BAD_SIGNATURE_MESSAGE, { code: "bad_signature" });
    }
    case "live_device":
      throw new KioskHttpError(409, LIVE_DEVICE_MESSAGE, { code: "live_device" });
    case "key_in_use":
      throw new KioskHttpError(
        409,
        "Nyckeln används redan. Skapa en ny nyckel i appen och försök igen.",
        {
          code: "key_in_use",
        },
      );
  }
}

// ---------------------------------------------------------------------------
// POST /heartbeat
// ---------------------------------------------------------------------------

export { heartbeatSchema };

async function latestRevision(db: Db | Tx, orgId: string, machineId: string): Promise<number> {
  const [row] = await q<{ revision: number | null }>(
    db,
    sql`select max(revision) as revision from public.kiosk_configs
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
  );
  return row?.revision === null || row?.revision === undefined ? 0 : Number(row.revision);
}

export async function handleHeartbeat(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, MAX_BODY.heartbeat);
  const a = await authenticateDevice(req, raw, { requireConfirmed: false }, auth);
  const input = heartbeatSchema.parse(parseJson(raw));
  const at = now();
  const latch = input.latch
    ? { vend: input.latch.vend ?? null, payment: input.latch.payment ?? null }
    : null;
  const health = healthOf(input);
  const versionCode = input.versionCode ?? null;
  const [sample] = await q<{ sample: boolean }>(
    db,
    sql`update public.kiosk_devices
        set last_seen_at = ${at.toISOString()}::timestamptz,
            app_version = coalesce(${input.appVersion ?? null}, app_version),
            mode = coalesce(${input.mode ?? null}, mode),
            latch = ${latch === null ? null : JSON.stringify(latch)}::jsonb,
            last_fault = ${input.lastFault ?? null},
            outbox_len = ${input.outboxLen ?? null},
            -- Aldrig bakåt (en ominstallerad app börjar om på 0); som i kvittensen.
            applied_revision = case when ${input.appliedRevision ?? null}::int is null then applied_revision
                                    else greatest(coalesce(applied_revision, 0), ${input.appliedRevision ?? null}::int) end,
            version_code = coalesce(${versionCode}::int, version_code),
            version_name = coalesce(${input.versionName ?? null}, version_name),
            health = coalesce(${health === null ? null : JSON.stringify(health)}::jsonb, health),
            health_at = case when ${health !== null} then ${at.toISOString()}::timestamptz else health_at end
        where organization_id = ${a.orgId}::uuid and id = ${a.device.id}::uuid
        returning not exists (
          select 1 from public.kiosk_heartbeats h
          where h.organization_id = ${a.orgId}::uuid and h.device_id = ${a.device.id}::uuid
            and h.at > ${new Date(at.getTime() - HEARTBEAT_SAMPLE_MS).toISOString()}::timestamptz
        ) as sample`,
  );
  if (sample?.sample) {
    await db.execute(
      sql`insert into public.kiosk_heartbeats (organization_id, device_id, machine_id, at, version_code,
            latch, outbox_len, health)
          values (${a.orgId}::uuid, ${a.device.id}::uuid, ${a.machineId}::uuid, ${at.toISOString()}::timestamptz,
            ${versionCode}::int, ${latch === null ? null : JSON.stringify(latch)}::jsonb,
            ${input.outboxLen ?? null}::int, ${health === null ? null : JSON.stringify(health)}::jsonb)`,
    );
  }
  const confirmed = a.device.confirmedAt !== null;
  if (confirmed) {
    try {
      await markKioskOnline(
        db,
        { orgId: a.orgId, dataSourceId: a.dataSourceId, machineId: a.machineId },
        at,
      );
    } catch (error) {
      // Anslutningen är bara ett läge; livstecknet är redan sparat.
      console.error("[automat] anslutningen", safeErrorForLog(error));
    }
    try {
      await reconcileRollouts(db, a, versionCode, at);
    } catch (error) {
      console.error("[automat] appbytet", safeErrorForLog(error));
    }
  }
  return json(200, {
    serverTime: at.getTime(),
    configRevision: confirmed ? await latestRevision(db, a.orgId, a.machineId) : 0,
    ackedSeq: a.device.lastSeq,
    confirmed,
    features: SERVER_FEATURES,
    pendingCommands: confirmed ? await pendingCommandCount(db, a, at) : 0,
    pendingRelease: confirmed ? await pendingReleaseFor(db, a, versionCode) : null,
    updateWindow: updateWindowFor(await isTestMachine(db, a)),
  });
}

// ---------------------------------------------------------------------------
// POST /events
// ---------------------------------------------------------------------------

export async function handleEvents(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, MAX_BODY.events);
  const a = await authenticateDevice(req, raw, { requireConfirmed: true }, auth);
  const input = eventsBatchSchema.parse(parseJson(raw));
  const scope = { orgId: a.orgId, deviceId: a.device.id, machineId: a.machineId };
  const stored = await storeKioskEvents(db, scope, input, now());
  // Projektionen efter kvittensen: ett fel här stoppar aldrig automatens kö (cron tar resten).
  try {
    await projectDeviceEvents(db, scope, { now });
  } catch (error) {
    console.error("[automat] projektionen", safeErrorForLog(error));
  }
  // Ett pris som ändrats på automaten går genom prisvakten som en ändring i webben.
  // Händelserna är redan sparade och kvitterade: ett fel här ger aldrig 500 (då skulle automaten
  // vänta och skicka om i onödan); prisvakten körs igen vid nästa prisändring.
  if (input.events.some((e) => e.kind === "price_changed")) {
    try {
      await syncKioskPriceAlerts(db, {
        org: a.orgId,
        machineId: a.machineId,
        code: a.device.machineCode,
        now: now(),
      });
    } catch (error) {
      console.error("[automat] prisvakten", safeErrorForLog(error));
    }
  }
  return json(200, { ackedSeq: stored.ackedSeq, serverTime: now().getTime() });
}

// ---------------------------------------------------------------------------
// GET /config?have=<rev>
// ---------------------------------------------------------------------------

function withFingerprint(body: ConfigBody): Record<string, unknown> {
  return { ...body, fingerprint: configFingerprint(body) };
}

export async function handleConfig(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, 0);
  const a = await authenticateDevice(req, raw, { requireConfirmed: false }, auth);
  const haveRaw = new URL(req.url).searchParams.get("have");
  const have = haveRaw !== null && /^[0-9]{1,10}$/.test(haveRaw) ? Number(haveRaw) : 0;
  const empty = emptyConfigBody({ code: a.device.machineCode, name: a.device.machineName }, now());
  const serverTime = now().getTime();
  if (a.device.confirmedAt === null) return json(200, { ...withFingerprint(empty), serverTime });
  const [row] = await q<{ revision: number; body: ConfigBody; fingerprint: string }>(
    db,
    sql`select revision, body, fingerprint from public.kiosk_configs
        where organization_id = ${a.orgId}::uuid and machine_id = ${a.machineId}::uuid
        order by revision desc
        limit 1`,
  );
  if (!row) return json(200, { ...withFingerprint(empty), serverTime });
  if (have >= Number(row.revision)) {
    return json(200, { revision: Number(row.revision), unchanged: true, serverTime });
  }
  // serverTime ligger utanför fingeravtrycket (automaten tar bort det innan den räknar).
  return json(200, {
    ...row.body,
    revision: Number(row.revision),
    fingerprint: row.fingerprint,
    serverTime,
  });
}

// ---------------------------------------------------------------------------
// POST /config/ack
// ---------------------------------------------------------------------------

export async function handleAck(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, MAX_BODY.ack);
  const a = await authenticateDevice(req, raw, { requireConfirmed: true }, auth);
  const input = ackSchema.parse(parseJson(raw));
  const at = now();
  const result = await db.transaction(async (tx) => {
    await tx.execute(configLock(a.machineId));
    const [config] = await q<{ id: string; fingerprint: string; acked_at: Date | null }>(
      tx,
      sql`select id::text as id, fingerprint, acked_at from public.kiosk_configs
          where organization_id = ${a.orgId}::uuid and machine_id = ${a.machineId}::uuid
            and revision = ${input.revision}`,
    );
    // Vilken version som helst som finns och har samma fingeravtryck godtas: en kvittens av en
    // äldre version får inte tappa kommandon som automaten redan har utfört.
    if (!config || config.fingerprint !== input.fingerprint) return null;
    await tx.execute(
      sql`update public.kiosk_configs
          set acked_at = ${at.toISOString()}::timestamptz, ack_status = ${input.status},
              ack_detail = ${JSON.stringify({
                reason: input.reason ?? null,
                commands: input.commands,
                decisions: input.decisions,
              })}::jsonb
          where organization_id = ${a.orgId}::uuid and id = ${config.id}::uuid and acked_at is null`,
    );
    if (input.status === "applied") {
      await tx.execute(
        sql`update public.kiosk_devices
            set applied_revision = greatest(coalesce(applied_revision, 0), ${input.revision}::int)
            where organization_id = ${a.orgId}::uuid and id = ${a.device.id}::uuid`,
      );
    }
    // Kommandona efter id, oberoende av version, och bara från 'pending' (en andra kvittens
    // gör ingenting), eller ett kommando som avbröts (gick ut) efter att ha publicerats: automaten
    // har hämtat och utfört det, så lagret måste följa med. Ett utfört kommando blir lagerhändelser (./stock.ts), utom från Lager
    // (där händelsen redan finns) och vid en konflikt.
    let settled = 0;
    for (const c of input.commands) {
      const [prev] = await q<{ quantity: number | null }>(
        tx,
        sql`select s.quantity from public.kiosk_stock_commands c
            join public.kiosk_slots s on s.organization_id = c.organization_id and s.id = c.slot_id
            where c.organization_id = ${a.orgId}::uuid and c.machine_id = ${a.machineId}::uuid
              and c.id = ${c.id}::uuid`,
      );
      const slotBefore =
        prev?.quantity === null || prev?.quantity === undefined ? null : Number(prev.quantity);
      const updated = await q<{
        slot_id: string;
        kind: StockCommandKind;
        quantity: number;
        origin: StockCommandOrigin;
        actor_id: string | null;
        from_location_id: string | null;
        note: string | null;
      }>(
        tx,
        sql`update public.kiosk_stock_commands
            set status = ${c.status}, applied_at = ${at.toISOString()}::timestamptz,
                device_quantity = ${c.quantityAfter ?? null}::int
            where organization_id = ${a.orgId}::uuid and machine_id = ${a.machineId}::uuid
              and id = ${c.id}::uuid
              and (status = 'pending' or (status = 'cancelled' and config_revision is not null))
            returning slot_id::text as slot_id, kind, quantity, origin, actor_id::text as actor_id,
                      from_location_id::text as from_location_id, note`,
      );
      const cmd = updated[0];
      if (!cmd) continue;
      settled += 1;
      if (c.quantityAfter !== null && c.quantityAfter !== undefined) {
        await tx.execute(
          sql`update public.kiosk_slots
              set quantity = ${c.quantityAfter}::int, quantity_at = ${at.toISOString()}::timestamptz,
                  count_status = case when ${cmd.kind === "count" && c.status === "applied"}
                                      then 'raknat' else coalesce(count_status, 'uppskattat') end,
                  count_reason = case when ${cmd.kind === "count" && c.status === "applied"}
                                      then 'inventering' else count_reason end
              where organization_id = ${a.orgId}::uuid and id = ${cmd.slot_id}::uuid
                and (quantity_at is null or quantity_at <= ${at.toISOString()}::timestamptz)`,
        );
      }
      const effect = commandStockEffect(
        { kind: cmd.kind, quantity: Number(cmd.quantity), origin: cmd.origin },
        c.status,
      );
      if (!effect) continue;
      try {
        // Egen sparpunkt: ett fel i lagret stoppar aldrig kvittensen (automaten har redan
        // utfört kommandot); felet loggas och syns i kommandots rad (utan händelse).
        const written = await tx.transaction((sp) =>
          writeKioskStock(
            sp,
            {
              orgId: a.orgId,
              machineId: a.machineId,
              slotId: cmd.slot_id,
              kind: effect.kind,
              n: effect.n,
              at,
              performedBy: cmd.actor_id,
              fromLocationId: cmd.from_location_id,
              reason: cmd.note,
              slotBefore,
            },
            at,
          ),
        );
        if (written.eventId) {
          await tx.execute(
            sql`update public.kiosk_stock_commands set stock_event_id = ${written.eventId}::uuid
                where organization_id = ${a.orgId}::uuid and id = ${c.id}::uuid`,
          );
        }
      } catch (error) {
        console.error("[automat] lagret för kommandot", safeErrorForLog(error));
      }
    }
    // Besluten (granskningen) efter köpets id, en gång: en upprepad kvittens ändrar inget.
    let decisions = 0;
    const refs = [...new Set(input.decisions.map((d) => d.orderRef))];
    if (refs.length > 0) {
      const acked = await q<{ id: string }>(
        tx,
        sql`update public.kiosk_vend_attempts
            set decision_acked_at = ${at.toISOString()}::timestamptz
            where organization_id = ${a.orgId}::uuid and device_id = ${a.device.id}::uuid
              and decision is not null and decision_acked_at is null
              and order_ref in (select jsonb_array_elements_text(${JSON.stringify(refs)}::jsonb))
            returning id::text as id`,
      );
      decisions = acked.length;
    }
    return { settled, decisions };
  });
  if (!result)
    throw new KioskHttpError(
      409,
      "Okänd version eller fel fingeravtryck. Hämta inställningarna igen.",
      {
        code: "conflict",
      },
    );
  return json(200, {
    ok: true,
    revision: input.revision,
    commands: result.settled,
    decisions: result.decisions,
    serverTime: at.getTime(),
  });
}

// ---------------------------------------------------------------------------
// GET och POST /commands (B.3)
// ---------------------------------------------------------------------------

export async function handleCommandsGet(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, 0);
  const a = await authenticateDevice(req, raw, { requireConfirmed: true }, auth);
  const at = now();
  const commands = await deliverDeviceCommands(db, a, at, deps.files);
  return json(200, { serverTime: at.getTime(), commands });
}

export async function handleCommandsPost(
  req: Request,
  deps: DeviceApiDeps = {},
): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, MAX_BODY.commands);
  const a = await authenticateDevice(req, raw, { requireConfirmed: true }, auth);
  const at = now();
  const out = await storeCommandResults(db, a, parseJson(raw), at);
  return json(200, { serverTime: at.getTime(), results: out.results, unknown: out.unknown });
}

// ---------------------------------------------------------------------------
// GET /release (B.7)
// ---------------------------------------------------------------------------

export async function handleRelease(req: Request, deps: DeviceApiDeps = {}): Promise<Response> {
  const { db, auth, now } = await resolve(deps);
  const raw = await readBody(req, 0);
  const a = await authenticateDevice(req, raw, { requireConfirmed: true }, auth);
  const at = now();
  const release = await releaseForDevice(db, a, at, deps.files);
  return json(200, { serverTime: at.getTime(), release });
}

// ---------------------------------------------------------------------------
// GET /ping (B.10): osignerad, ingen databas
// ---------------------------------------------------------------------------

export function handlePing(now: () => Date = () => new Date()): Response {
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store", "x-automat-server-time": String(now().getTime()) },
  });
}

export type { AuthenticatedDevice };

/** Är automaten en testmaskin? (Fel → nej: då gäller det vanliga nattfönstret.) */
async function isTestMachine(db: Db | Tx, a: AuthenticatedDevice): Promise<boolean> {
  try {
    const [row] = await q<{ is_test: boolean | null }>(
      db,
      sql`select is_test from public.machines
          where id = ${a.machineId}::uuid and organization_id = ${a.orgId}::uuid`,
    );
    return row?.is_test === true;
  } catch (error) {
    console.error("[automat] testmaskin", safeErrorForLog(error));
    return false;
  }
}
