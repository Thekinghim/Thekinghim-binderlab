/**
 * Antal från webben till automaten: påfyllning, inventering eller svinn i ett fack
 * (kiosk_stock_commands), aldrig härlett. Kommandot följer med nästa version av
 * inställningarna; automaten utför det (med jämförelse mot antalet webben såg) och kvitterar,
 * och först då blir det en lagerhändelse (./device-api.ts handleAck, ./stock.ts).
 *
 * Ägare, admin och påfyllare (Styrning och Fyll på → Fack). Påfyllaren får aldrig kronor:
 * svaret har bara versionsnumret och kommandots id. Kommandot och publiceringen skrivs med
 * systemrollen (påfyllaren har ingen rätt till pristabellen som publiceringen läser), alltid
 * för organisationen och automaten som kontrollerats här.
 *
 * Från Lager (register_refill har redan skrivit lagerhändelsen) skapas kommandon med
 * createLagerCommands (origin 'lager'), bara när titeln ligger i exakt ett fack.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { safeErrorForLog } from "@/server/errors";

import {
  commandLine,
  COMMAND_TTL_MS,
  lagerCommandSlot,
  stockCommandSchema,
} from "./commands-model";
import {
  KIOSK_COMMAND_FORBIDDEN,
  KIOSK_COMMAND_ROLES,
  KIOSK_NOT_PAIRED,
  KioskPanelError,
  kioskMachineFor,
  liveDeviceOf,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { publishKioskConfig } from "./publish";

export interface StockCommandResult {
  readonly commandId: string;
  readonly revision: number;
  readonly replayed: boolean;
  readonly message: string;
}

/** Skapar kommandot och publicerar en ny version (reason 'command'). */
export async function createStockCommandFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<StockCommandResult> {
  const role = await requireKioskRole(viewer, KIOSK_COMMAND_ROLES, KIOSK_COMMAND_FORBIDDEN);
  const input = stockCommandSchema.parse(raw);
  const orgId = viewer.organization.id;
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();

  // Facket läses som användaren (påfyllaren får läsa facken, inga kronor).
  const slot = await withUserDbFor(viewer.user, async (tx) => {
    const [row] = await rowsOf<{ id: string; code: string; title_id: string | null; quantity: number | null }>(
      tx,
      sql`select id::text as id, slot_code as code, title_id::text as title_id, quantity
          from public.kiosk_slots
          where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
            and id = ${input.slotId}::uuid and archived_at is null`,
    );
    return row ?? null;
  });
  if (!slot) throw new KioskPanelError("Facket finns inte i automaten.");
  if (input.fromLocationId) {
    const ok = await withUserDbFor(viewer.user, async (tx) => {
      const rows = await rowsOf<{ id: string }>(
        tx,
        sql`select id::text as id from public.stock_locations
            where organization_id = ${orgId}::uuid and id = ${input.fromLocationId}::uuid
              and kind = 'warehouse' and archived_at is null`,
      );
      return rows.length > 0;
    });
    if (!ok) throw new KioskPanelError("Lagret finns inte.");
  }

  const replay = await rowsOf<{ id: string; config_revision: number | null }>(
    db,
    sql`select id::text as id, config_revision from public.kiosk_stock_commands
        where organization_id = ${orgId}::uuid and idempotency_key = ${input.idempotencyKey}`,
  );
  if (replay[0]) {
    return {
      commandId: replay[0].id,
      revision: Number(replay[0].config_revision ?? 0),
      replayed: true,
      message: "Redan skickat till automaten.",
    };
  }

  const device = await liveDeviceOf(db, orgId, machine.id);
  if (!device?.confirmed) throw new KioskPanelError(KIOSK_NOT_PAIRED);

  const [created] = await rowsOf<{ id: string }>(
    db,
    sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind, quantity,
          expected_quantity, origin, expires_at, from_location_id, note, idempotency_key, actor_id,
          created_by)
        values (${orgId}::uuid, ${machine.id}::uuid, ${slot.id}::uuid, ${input.kind}, ${input.quantity},
          ${input.kind === "count" ? (input.expectedQuantity ?? slot.quantity ?? null) : input.expectedQuantity}::int,
          ${input.origin}, ${new Date(now.getTime() + COMMAND_TTL_MS).toISOString()}::timestamptz,
          ${input.kind === "refill" ? (input.fromLocationId ?? null) : null}::uuid,
          ${input.note?.trim() || null}, ${input.idempotencyKey}, ${viewer.user.userId}::uuid,
          ${viewer.user.userId}::uuid)
        on conflict (organization_id, idempotency_key) do nothing
        returning id::text as id`,
  );
  if (!created) {
    return { commandId: "", revision: 0, replayed: true, message: "Redan skickat till automaten." };
  }
  const { revision } = await publishKioskConfig(
    db,
    { orgId, machineId: machine.id, reason: "command", actorId: viewer.user.userId },
    now,
  );
  await logKioskAction(db, {
    orgId,
    machineId: machine.id,
    actorId: viewer.user.userId,
    actorRole: role,
    kind: "stock_command",
    request: {
      commandId: created.id,
      slot: slot.code,
      kind: input.kind,
      quantity: input.quantity,
      expectedQuantity: input.expectedQuantity ?? null,
      origin: input.origin,
    },
    idempotencyKey: `cmd:${input.idempotencyKey}`,
    revision,
  });
  return {
    commandId: created.id,
    revision,
    replayed: false,
    message: `${commandLine(input.kind, input.quantity, slot.code)} skickat. Lagret ändras när automaten har bekräftat.`,
  };
}

/** Vad Lager-flödet gjorde för en automat med Egen app. */
export interface LagerCommandOutcome {
  readonly machineId: string;
  /** Kommandon som skapades (ett per registrering och fack). */
  readonly created: number;
  /** Registreringar där titeln låg i flera fack eller saknade antal: inget kommando. */
  readonly skipped: number;
}

/**
 * Efter en påfyllning, inventering eller svinn i Lager, Fyll på eller Att göra för en automat
 * med Egen app: lagerhändelserna i appen (källa null, inte köp) som inget kommando har tagit
 * hand om blir kommandon till automaten (origin 'lager', stock_event_id ifyllt, så att
 * kvittensen inte skriver en händelse till). Bara de senaste 30 minuterna, bara när titeln
 * ligger i exakt ett levande fack. Systemroll, organisationen från den inloggade. Kastar aldrig.
 */
export async function createLagerCommands(
  db: Db,
  input: { orgId: string; machineIds: readonly string[]; actorId: string | null; now?: Date },
): Promise<LagerCommandOutcome[]> {
  const out: LagerCommandOutcome[] = [];
  const now = input.now ?? new Date();
  for (const machineId of [...new Set(input.machineIds)]) {
    try {
      const device = await liveDeviceOf(db, input.orgId, machineId);
      if (!device?.confirmed) continue;
      const slots = await rowsOf<{ id: string; title_id: string | null; quantity: number | null }>(
        db,
        sql`select id::text as id, title_id::text as title_id, quantity from public.kiosk_slots
            where organization_id = ${input.orgId}::uuid and machine_id = ${machineId}::uuid
              and archived_at is null`,
      );
      const events = await rowsOf<{ id: string; title_id: string; kind: string; quantity: number; performed_by: string | null }>(
        db,
        sql`select e.id::text as id, e.title_id::text as title_id, e.kind::text as kind, e.quantity,
                   e.performed_by::text as performed_by
            from public.stock_events e
            join public.stock_locations l on l.organization_id = e.organization_id and l.id = e.location_id
            where e.organization_id = ${input.orgId}::uuid and l.machine_id = ${machineId}::uuid
              and e.source is null and e.kind in ('refill', 'count', 'waste')
              and e.created_at > ${now.toISOString()}::timestamptz - interval '30 minutes'
              and not exists (
                select 1 from public.kiosk_stock_commands c
                where c.organization_id = e.organization_id and c.stock_event_id = e.id)
            order by e.seq`,
      );
      let created = 0;
      let skipped = 0;
      // Antalet i facket som nästa kommando jämförs med (efter de tidigare i samma omgång).
      const expected = new Map(slots.map((s) => [s.id, s.quantity]));
      for (const e of events) {
        const slot = lagerCommandSlot(
          slots.map((s) => ({ id: s.id, titleId: s.title_id, quantity: expected.get(s.id) ?? null })),
          e.title_id,
        );
        if (!slot) {
          skipped += 1;
          continue;
        }
        const kind = e.kind as "refill" | "count" | "waste";
        const n = kind === "waste" ? -Number(e.quantity) : Number(e.quantity);
        if (kind !== "count" && n <= 0) continue;
        const exp = slot.quantity!;
        const rows = await rowsOf<{ id: string }>(
          db,
          sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
                quantity, expected_quantity, origin, expires_at, stock_event_id, idempotency_key,
                actor_id, created_by)
              values (${input.orgId}::uuid, ${machineId}::uuid, ${slot.id}::uuid, ${kind}, ${Math.min(999, n)},
                ${exp}, 'lager', ${new Date(now.getTime() + COMMAND_TTL_MS).toISOString()}::timestamptz,
                ${e.id}::uuid, ${`lager-${e.id}`}, ${e.performed_by ?? input.actorId}::uuid,
                ${e.performed_by ?? input.actorId}::uuid)
              on conflict (organization_id, idempotency_key) do nothing
              returning id::text as id`,
        );
        if (rows.length === 0) continue;
        created += 1;
        expected.set(
          slot.id,
          kind === "count" ? n : Math.max(0, Math.min(999, kind === "refill" ? exp + n : exp - n)),
        );
      }
      if (created > 0) {
        await publishKioskConfig(
          db,
          { orgId: input.orgId, machineId, reason: "command", actorId: input.actorId },
          now,
        );
      }
      out.push({ machineId, created, skipped });
    } catch (error) {
      console.error("[automat] kommandon från Lager", safeErrorForLog(error));
    }
  }
  return out;
}
