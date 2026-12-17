/**
 * Fjärrkommandon (kiosk_device_commands, docs/automat-api.md B.3): Styrning → Fjärrstyrning
 * skapar och avbryter (ägare och admin, kontrollerat här mot databasen, inte bara dolt i
 * webben), automaten hämtar (GET /commands) och svarar (POST /commands).
 *
 * Allt skrivs med systemrollen, alltid för organisationen och automaten som kontrollerats
 * (webben) eller ur enhetens rad (automaten, ./auth.ts). Regler: ./device-commands-model.ts.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import { safeErrorForLog } from "@/server/errors";
import type { Viewer } from "@/server/data/core/loaders";

import type { AuthenticatedDevice } from "./auth";
import {
  boundedResult,
  COMMAND_EXPIRY_MS,
  COMMAND_RATE,
  commandArgs,
  commandResultsSchema,
  createDeviceCommandInput,
  DEVICE_COMMAND_LABEL,
  isTerminal,
  isUploadKind,
  OPEN_STATUSES,
  transition,
  UPLOAD_SPEC,
  type DeviceCommandKind,
  type DeviceCommandStatus,
} from "./device-commands-model";
import {
  KIOSK_NOT_PAIRED,
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  keyOf,
  kioskMachineFor,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import {
  KIOSK_UPLOADS_BUCKET,
  kioskPrivateStore,
  type PrivateFileStore,
  type SignedUpload,
} from "./private-files";

type Executor = Db | Tx;

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function ms(v: unknown): number {
  const d = v instanceof Date ? v : new Date(String(v));
  return d.getTime();
}

const OPEN_SQL = sql`('queued', 'delivered', 'deferred', 'running')`;

/**
 * Så länge ett avbrutet (redan hämtat) kommando räknas i livstecknets pendingCommands. Automaten
 * kör bara kommandon ur en hämtning som är högst 10 minuter gammal; lite marginal på det.
 */
export const CANCEL_NOTICE_MS = 12 * 60_000;

/** Pågående kommandon som passerat expires_at blir 'expired'. */
export async function expireDeviceCommands(
  db: Executor,
  scope: { orgId: string; machineId?: string; deviceId?: string },
  now: Date,
): Promise<number> {
  const rows = await rowsOf<{ id: string }>(
    db,
    sql`update public.kiosk_device_commands
        set status = 'expired', done_at = ${now.toISOString()}::timestamptz
        where organization_id = ${scope.orgId}::uuid
          ${scope.machineId ? sql`and machine_id = ${scope.machineId}::uuid` : sql``}
          ${scope.deviceId ? sql`and device_id = ${scope.deviceId}::uuid` : sql``}
          and status in ${OPEN_SQL}
          and expires_at <= ${now.toISOString()}::timestamptz
        returning id::text as id`,
  );
  return rows.length;
}

/** Antal kommandon som väntar på enheten (heartbeat pendingCommands). */
export async function pendingCommandCount(
  db: Executor,
  a: AuthenticatedDevice,
  now: Date,
): Promise<number> {
  // Ett nyss avbrutet kommando som automaten redan hämtat räknas med en stund: då hämtar den
  // listan igen och släpper det (automaten kör bara det som fanns i senaste hämtningen).
  const cancelledSince = new Date(now.getTime() - CANCEL_NOTICE_MS).toISOString();
  const [row] = await rowsOf<{ n: number }>(
    db,
    sql`select count(*)::int as n from public.kiosk_device_commands
        where organization_id = ${a.orgId}::uuid and device_id = ${a.device.id}::uuid
          and ((status in ${OPEN_SQL} and expires_at > ${now.toISOString()}::timestamptz)
            or (status = 'cancelled' and delivered_at is not null
                and cancelled_at > ${cancelledSince}::timestamptz))`,
  );
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Automaten: GET /commands
// ---------------------------------------------------------------------------

export interface DeviceCommandWire {
  readonly id: string;
  readonly kind: DeviceCommandKind;
  readonly args: Record<string, unknown>;
  readonly status: DeviceCommandStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** Enhetens väntande kommandon (äldst först, högst 20); queued blir delivered. */
export async function deliverDeviceCommands(
  db: Db,
  a: AuthenticatedDevice,
  now: Date,
  files?: PrivateFileStore,
): Promise<DeviceCommandWire[]> {
  const list = await db.transaction(async (tx) => {
    await expireDeviceCommands(tx, { orgId: a.orgId, deviceId: a.device.id }, now);
    const rows = await rowsOf<{
      id: string;
      kind: DeviceCommandKind;
      args: Record<string, unknown>;
      status: DeviceCommandStatus;
      created_at: unknown;
      expires_at: unknown;
      upload_path: string | null;
    }>(
      tx,
      sql`select id::text as id, kind, args, status, created_at, expires_at, upload_path
          from public.kiosk_device_commands
          where organization_id = ${a.orgId}::uuid and device_id = ${a.device.id}::uuid
            and status in ${OPEN_SQL} and expires_at > ${now.toISOString()}::timestamptz
          order by created_at, id
          limit 20
          for update`,
    );
    const queued = rows.filter((r) => r.status === "queued").map((r) => r.id);
    if (queued.length > 0) {
      await tx.execute(
        sql`update public.kiosk_device_commands
            set status = 'delivered', delivered_at = ${now.toISOString()}::timestamptz
            where organization_id = ${a.orgId}::uuid and device_id = ${a.device.id}::uuid
              and status = 'queued'
              and id in (select jsonb_array_elements_text(${JSON.stringify(queued)}::jsonb)::uuid)`,
      );
    }
    return rows.map((r) => ({
      ...r,
      status: r.status === "queued" ? ("delivered" as const) : r.status,
    }));
  });
  const out: DeviceCommandWire[] = [];
  for (const r of list) {
    const args: Record<string, unknown> = { ...(r.args ?? {}) };
    const expiresAt = ms(r.expires_at);
    if (isUploadKind(r.kind) && r.upload_path) {
      const spec = UPLOAD_SPEC[r.kind];
      // En ny adress vid varje hämtning (automaten hämtar igen om den gått ut).
      let up: SignedUpload;
      try {
        const store = files ?? kioskPrivateStore();
        up = await store.signedUpload(KIOSK_UPLOADS_BUCKET, r.upload_path, {
          contentType: spec.contentType,
          expiresInS: Math.max(60, Math.ceil((expiresAt - now.getTime()) / 1000)),
          now: now.getTime(),
        });
      } catch (error) {
        // Ett fel i lagringen stoppar bara det här kommandot (nästa hämtning försöker igen),
        // inte de andra (sync_now, restart_app …).
        console.error("[automat] uppladdningsadressen", safeErrorForLog(error));
        continue;
      }
      args.upload = {
        url: up.url,
        method: up.method,
        headers: up.headers,
        maxBytes: spec.maxBytes,
        expiresAt: up.expiresAt,
      };
    }
    out.push({
      id: r.id,
      kind: r.kind,
      args,
      status: r.status,
      createdAt: ms(r.created_at),
      expiresAt,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Automaten: POST /commands
// ---------------------------------------------------------------------------

export interface CommandResultsOutcome {
  readonly results: { id: string; status: DeviceCommandStatus }[];
  readonly unknown: string[];
}

/** Automatens svar: bara steg framåt; samma svar igen gör ingenting. */
export async function storeCommandResults(
  db: Db,
  a: AuthenticatedDevice,
  raw: unknown,
  now: Date,
): Promise<CommandResultsOutcome> {
  const input = commandResultsSchema.parse(raw);
  return db.transaction(async (tx) => {
    const results: { id: string; status: DeviceCommandStatus }[] = [];
    const unknown: string[] = [];
    for (const r of input.results) {
      const id = r.id.toLowerCase();
      const [row] = await rowsOf<{ status: DeviceCommandStatus; kind: DeviceCommandKind }>(
        tx,
        sql`select status, kind from public.kiosk_device_commands
            where organization_id = ${a.orgId}::uuid and device_id = ${a.device.id}::uuid
              and id = ${id}::uuid
            for update`,
      );
      if (!row) {
        unknown.push(id);
        continue;
      }
      const t = transition(row.status, r.status);
      if (t.kind === "conflict") {
        console.error("[automat] kommandot är redan avslutat", {
          command: id,
          stored: row.status,
          sent: r.status,
        });
      }
      if (t.kind !== "apply") {
        results.push({ id, status: row.status });
        continue;
      }
      const terminal = isTerminal(t.status);
      const result = boundedResult(r.result ?? null);
      await tx.execute(
        sql`update public.kiosk_device_commands
            set status = ${t.status},
                started_at = case when ${t.status === "running"} then coalesce(started_at, ${now.toISOString()}::timestamptz)
                                  else started_at end,
                done_at = case when ${terminal} then ${now.toISOString()}::timestamptz else done_at end,
                result = case when ${result !== null} then ${result === null ? null : JSON.stringify(result)}::jsonb
                              else result end,
                reason_code = ${r.reasonCode ?? null},
                detail = ${r.detail?.slice(0, 300) ?? null}
            where organization_id = ${a.orgId}::uuid and id = ${id}::uuid`,
      );
      results.push({ id, status: t.status });
    }
    return { results, unknown };
  });
}

// ---------------------------------------------------------------------------
// Webben: skapa och avbryt (ägare och admin)
// ---------------------------------------------------------------------------

export const PAYMENT_LATCH_MESSAGE =
  "Betalspärren släpps aldrig på distans. Avgör köpet i Att granska först; automaten släpper spärren när beslutet kommit fram.";

function isUniqueViolation(error: unknown): boolean {
  let e: unknown = error;
  for (let i = 0; i < 4 && e && typeof e === "object"; i += 1) {
    if ((e as { code?: unknown }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export interface CreateDeviceCommandResult {
  readonly id: string;
  readonly message: string;
  readonly replayed: boolean;
}

/** Skapar ett kommando (ett per klick: idempotensnyckeln). Ägare och admin. */
export async function createDeviceCommandFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<CreateDeviceCommandResult> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = createDeviceCommandInput.parse(raw);
  const key = `cmd:${keyOf(input.idempotencyKey)}`;
  const orgId = viewer.organization.id;
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  const c = input.command;
  const label = DEVICE_COMMAND_LABEL[c.kind];

  const [done] = await rowsOf<{ id: string }>(
    db,
    sql`select id::text as id from public.kiosk_device_commands
        where organization_id = ${orgId}::uuid and idempotency_key = ${key}`,
  );
  if (done) return { id: done.id, message: `${label}: redan skickat.`, replayed: true };

  const [device] = await rowsOf<{
    id: string;
    latch: { vend?: unknown; payment?: unknown } | null;
  }>(
    db,
    sql`select id::text as id, latch from public.kiosk_devices
        where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
          and revoked_at is null and confirmed_at is not null
        limit 1`,
  );
  if (!device) throw new KioskPanelError(KIOSK_NOT_PAIRED);
  const vendLatch =
    typeof device.latch?.vend === "string" && device.latch.vend ? device.latch.vend : null;
  const paymentLatch =
    typeof device.latch?.payment === "string" && device.latch.payment ? device.latch.payment : null;

  if (c.kind === "resume_after_fault" && paymentLatch)
    throw new KioskPanelError(PAYMENT_LATCH_MESSAGE);
  if (c.kind === "test_vend") {
    const [slot] = await rowsOf<{ id: string }>(
      db,
      sql`select id::text as id from public.kiosk_slots
          where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
            and slot_code = ${c.slot} and archived_at is null`,
    );
    if (!slot) throw new KioskPanelError(`Fack ${c.slot} finns inte i automaten.`);
  }
  const slotCode = c.kind === "test_vend" ? c.slot : null;

  await expireDeviceCommands(db, { orgId, machineId: machine.id }, now);
  const rate = COMMAND_RATE[c.kind];
  if (rate) {
    const [count] = await rowsOf<{ n: number }>(
      db,
      sql`select count(*)::int as n from public.kiosk_device_commands
          where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
            and kind = ${c.kind}
            ${slotCode ? sql`and slot_code = ${slotCode}` : sql``}
            and status <> 'cancelled'
            and created_at > ${new Date(now.getTime() - rate.windowMs).toISOString()}::timestamptz`,
    );
    if (Number(count?.n ?? 0) >= rate.max) {
      const minutes = Math.round(rate.windowMs / 60_000);
      throw new KioskPanelError(
        slotCode
          ? `Fack ${slotCode} testades nyss. Vänta ${minutes} minuter mellan testerna.`
          : `${label} högst ${rate.max} gånger per ${minutes === 60 ? "timme" : `${minutes} minuter`}. Vänta en stund.`,
      );
    }
  }

  const id = randomUUID();
  const uploadPath = isUploadKind(c.kind)
    ? `${orgId}/${machine.id}/${id}.${UPLOAD_SPEC[c.kind].ext}`
    : null;
  const args = commandArgs(c, { now: now.getTime(), vendLatch });
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`insert into public.kiosk_device_commands (id, organization_id, machine_id, device_id, kind,
              args, slot_code, expires_at, upload_path, idempotency_key, actor_id, created_at)
            values (${id}::uuid, ${orgId}::uuid, ${machine.id}::uuid, ${device.id}::uuid, ${c.kind},
              ${JSON.stringify(args)}::jsonb, ${slotCode},
              ${new Date(now.getTime() + COMMAND_EXPIRY_MS[c.kind]).toISOString()}::timestamptz,
              ${uploadPath}, ${key}, ${viewer.user.userId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      await logKioskAction(tx, {
        orgId,
        machineId: machine.id,
        actorId: viewer.user.userId,
        actorRole: role,
        kind: "device_command",
        request: { commandId: id, kind: c.kind, ...(slotCode ? { slot: slotCode } : {}) },
        idempotencyKey: key,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const [again] = await rowsOf<{ id: string }>(
        db,
        sql`select id::text as id from public.kiosk_device_commands
            where organization_id = ${orgId}::uuid and idempotency_key = ${key}`,
      );
      if (again) return { id: again.id, message: `${label}: redan skickat.`, replayed: true };
      throw new KioskPanelError(
        slotCode
          ? `Ett test av fack ${slotCode} väntar redan på automaten.`
          : `${label} väntar redan på automaten.`,
      );
    }
    throw error;
  }
  return {
    id,
    message: `${label}${slotCode ? ` ${slotCode}` : ""} skickat till ${machine.code}. Automaten hämtar det inom en halv minut om den är online.`,
    replayed: false,
  };
}

/** Avbryter ett kommando som inte har börjat (ägare och admin). */
export async function cancelDeviceCommandFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<{ message: string }> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = cancelInput(raw);
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  const orgId = viewer.organization.id;
  const rows = await rowsOf<{ kind: DeviceCommandKind }>(
    db,
    sql`update public.kiosk_device_commands
        set status = 'cancelled', cancelled_at = ${now.toISOString()}::timestamptz,
            done_at = ${now.toISOString()}::timestamptz
        where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
          and id = ${input.commandId}::uuid and status in ('queued', 'delivered', 'deferred')
        returning kind`,
  );
  if (rows.length === 0) {
    throw new KioskPanelError("Kommandot har redan börjat eller är klart och kan inte avbrytas.");
  }
  await logKioskAction(db, {
    orgId,
    machineId: machine.id,
    actorId: viewer.user.userId,
    actorRole: role,
    kind: "device_command_cancel",
    request: { commandId: input.commandId, kind: rows[0]!.kind },
    idempotencyKey: `cmd-cancel:${input.commandId}`,
  });
  return { message: `${DEVICE_COMMAND_LABEL[rows[0]!.kind]} avbrutet.` };
}

function cancelInput(raw: unknown): { machineId: string; commandId: string } {
  const r = raw as { machineId?: unknown; commandId?: unknown } | null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    !r ||
    typeof r.machineId !== "string" ||
    !uuid.test(r.machineId) ||
    typeof r.commandId !== "string" ||
    !uuid.test(r.commandId)
  ) {
    throw new KioskPanelError("Ladda om sidan och försök igen.");
  }
  return { machineId: r.machineId, commandId: r.commandId.toLowerCase() };
}

// ---------------------------------------------------------------------------
// Webben: läsa (ägare, admin och läsare; RLS)
// ---------------------------------------------------------------------------

export interface DeviceCommandView {
  readonly id: string;
  readonly kind: DeviceCommandKind;
  readonly label: string;
  readonly slot: string | null;
  readonly status: DeviceCommandStatus;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly doneAt: string | null;
  readonly reasonCode: string | null;
  readonly detail: string | null;
  readonly result: Record<string, unknown> | null;
  /** Loggen eller skärmbilden finns att visa (/automater/<kod>/styrning/fil/<id>). */
  readonly hasFile: boolean;
}

export async function loadDeviceCommands(
  tx: Tx,
  orgId: string,
  machineId: string,
  now: Date,
): Promise<DeviceCommandView[]> {
  const rows = await rowsOf<Record<string, unknown>>(
    tx,
    sql`select id::text as id, kind, slot_code, status, created_at, delivered_at, done_at, reason_code,
               detail, result, expires_at, upload_path
        from public.kiosk_device_commands
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
        order by created_at desc
        limit 25`,
  );
  return rows.map((r) => {
    let status = r.status as DeviceCommandStatus;
    if (
      (OPEN_STATUSES as readonly string[]).includes(status) &&
      ms(r.expires_at) <= now.getTime()
    ) {
      status = "expired";
    }
    const kind = r.kind as DeviceCommandKind;
    return {
      id: String(r.id),
      kind,
      label: DEVICE_COMMAND_LABEL[kind] ?? kind,
      slot: (r.slot_code as string | null) ?? null,
      status,
      createdAt: iso(r.created_at) ?? now.toISOString(),
      deliveredAt: iso(r.delivered_at),
      doneAt: iso(r.done_at),
      reasonCode: (r.reason_code as string | null) ?? null,
      detail: (r.detail as string | null) ?? null,
      result: (r.result as Record<string, unknown> | null) ?? null,
      hasFile: isUploadKind(kind) && status === "succeeded" && typeof r.upload_path === "string",
    };
  });
}

/** En skärmbild upp till så här stor skickas direkt; större filer via en signerad adress. */
export const INLINE_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** Den signerade hämtadressen gäller så här länge (s). */
const FILE_LINK_TTL_S = 60;

export type DeviceCommandFile =
  | {
      readonly kind: "inline";
      readonly bytes: Uint8Array;
      readonly type: string;
      readonly name: string;
    }
  | { readonly kind: "redirect"; readonly url: string; readonly name: string };

function isPng(b: Uint8Array): boolean {
  return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

function isZip(b: Uint8Array): boolean {
  return b[0] === 0x50 && b[1] === 0x4b;
}

/**
 * Filen från ett fjärrkommando, läst som användaren (RLS: ägare, admin och läsare). Innehållet
 * kontrolleras alltid (PNG eller ZIP) innan det lämnas ut. Loggarna (upp till 20 MB) och stora
 * skärmbilder går via en kortlivad signerad adress till lagringen (en funktion på Vercel kan inte
 * svara med så stora kroppar); en vanlig skärmbild skickas direkt (CSP tillåter bara 'self' för
 * bilder).
 */
export async function readDeviceCommandFileFor(
  viewer: Viewer,
  commandId: string,
  deps: { files?: PrivateFileStore; now?: Date } = {},
): Promise<DeviceCommandFile | null> {
  const row = await withUserDbFor(viewer.user, async (tx) => {
    const [r] = await rowsOf<{
      kind: DeviceCommandKind;
      status: string;
      upload_path: string | null;
      code: string;
    }>(
      tx,
      sql`select c.kind, c.status, c.upload_path, m.code
          from public.kiosk_device_commands c
          join public.machines m on m.organization_id = c.organization_id and m.id = c.machine_id
          where c.organization_id = ${viewer.organization.id}::uuid and c.id = ${commandId}::uuid`,
    );
    return r ?? null;
  });
  if (!row || !row.upload_path || !isUploadKind(row.kind) || row.status !== "succeeded")
    return null;
  const store = deps.files ?? kioskPrivateStore();
  const spec = UPLOAD_SPEC[row.kind];
  const name = `${row.code.replace(/[^A-Za-z0-9_-]/g, "_")}-${row.kind === "screenshot" ? "skarmbild" : "loggar"}-${commandId.slice(0, 8)}.${spec.ext}`;
  const link = async (): Promise<DeviceCommandFile> => {
    const { url } = await store.signedDownload(KIOSK_UPLOADS_BUCKET, row.upload_path!, {
      expiresInS: FILE_LINK_TTL_S,
      now: (deps.now ?? new Date()).getTime(),
      downloadName: name,
    });
    return { kind: "redirect", url, name };
  };
  if (row.kind === "upload_logs") {
    // Bara början läses: en ZIP börjar med "PK".
    const head = await store.prefix(KIOSK_UPLOADS_BUCKET, row.upload_path, 4);
    if (!head || !isZip(head)) return null;
    return link();
  }
  const bytes = await store.get(KIOSK_UPLOADS_BUCKET, row.upload_path);
  if (!bytes || !isPng(bytes)) return null;
  if (bytes.byteLength > INLINE_FILE_MAX_BYTES) return link();
  return { kind: "inline", bytes, type: spec.contentType, name };
}
