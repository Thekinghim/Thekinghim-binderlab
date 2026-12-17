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
import {
  AWISH_REFILL_NOTE_PREFIX,
  KIOSK_REFILL_NOTE_PREFIX,
} from "@/server/awish/refill-deduction";
import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { safeErrorForLog } from "@/server/errors";

import {
  appRefillOffsets,
  commandExpectedQuantity,
  commandLine,
  COMMAND_TTL_MS,
  lagerCommandSlot,
  type RefillLedgerRow,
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
import { undoNettedAppRefill } from "./stock";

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
    const [row] = await rowsOf<{
      id: string;
      code: string;
      title_id: string | null;
      quantity: number | null;
    }>(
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
          ${commandExpectedQuantity(input.kind, input.expectedQuantity)}::int,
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
      expectedQuantity: commandExpectedQuantity(input.kind, input.expectedQuantity),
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

/**
 * Kvittningen register_refill gjorde för titlarnas påfyllningar i appen (det senaste dygnet):
 * pack per påfyllning (stock_events.id) som redan fanns i automaten.
 */
async function refillOffsets(
  db: Db,
  orgId: string,
  machineId: string,
  titleIds: readonly string[],
  now: Date,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const titles = [...new Set(titleIds)];
  if (titles.length === 0) return out;
  const [machine] = await rowsOf<{ code: string }>(
    db,
    sql`select code from public.machines where organization_id = ${orgId}::uuid and id = ${machineId}::uuid`,
  );
  if (!machine) return out;
  const kprefix = `${KIOSK_REFILL_NOTE_PREFIX}${machine.code}`;
  const aprefix = `${AWISH_REFILL_NOTE_PREFIX}${machine.code}`;
  for (const titleId of titles) {
    const rows = await rowsOf<{
      id: string;
      seq: string | number;
      at: Date | string;
      qty: number;
      app: boolean;
    }>(
      db,
      sql`select e.id::text as id, e.seq, e.occurred_at as at, -e.quantity as qty, false as app
          from public.stock_events e
          join public.stock_locations w on w.organization_id = e.organization_id and w.id = e.location_id
          where e.organization_id = ${orgId}::uuid and w.kind = 'warehouse' and w.archived_at is null
            and e.title_id = ${titleId}::uuid and e.kind = 'adjustment' and e.quantity < 0
            and ((e.source = 'kiosk' and (e.note = ${kprefix} or left(e.note, ${kprefix.length + 1}) = ${`${kprefix} `}))
                 or (e.source = 'awish' and (e.note = ${aprefix} or left(e.note, ${aprefix.length + 1}) = ${`${aprefix} `})))
            and e.created_at >= ${now.toISOString()}::timestamptz - interval '1 day 30 minutes'
          union all
          select e.id::text as id, e.seq, e.occurred_at as at, e.quantity as qty, true as app
          from public.stock_events e
          join public.stock_locations l on l.organization_id = e.organization_id and l.id = e.location_id
          where e.organization_id = ${orgId}::uuid and l.kind = 'machine' and l.machine_id = ${machineId}::uuid
            and e.title_id = ${titleId}::uuid and e.kind = 'refill' and e.source is null
            and e.created_at >= ${now.toISOString()}::timestamptz - interval '1 day 30 minutes'`,
    );
    const ledger: RefillLedgerRow[] = rows.map((r) => ({
      seq: Number(r.seq),
      atMs: (r.at instanceof Date ? r.at : new Date(String(r.at))).getTime(),
      quantity: Number(r.qty),
      kind: r.app ? "app" : "withdrawal",
      id: r.app ? r.id : undefined,
    }));
    for (const [id, n] of appRefillOffsets(ledger)) out.set(id, n);
  }
  return out;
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
 * ligger i exakt ett levande fack. En påfyllning som register_refill kvittade mot ett uttag som
 * automaten redan visat (samma påfyllning, gjord i automatens servicemeny) finns redan i
 * automaten: den delen blir inget kommando. Systemroll, organisationen från den inloggade.
 * Kastar aldrig.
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
      const events = await rowsOf<{
        id: string;
        title_id: string;
        kind: string;
        quantity: number;
        performed_by: string | null;
      }>(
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
      const offsets = await refillOffsets(
        db,
        input.orgId,
        machineId,
        events.filter((e) => e.kind === "refill").map((e) => e.title_id),
        now,
      );
      let created = 0;
      let skipped = 0;
      // Antalet i facket som nästa kommando jämförs med (efter de tidigare i samma omgång).
      const expected = new Map(slots.map((s) => [s.id, s.quantity]));
      for (const e of events) {
        const slot = lagerCommandSlot(
          slots.map((s) => ({
            id: s.id,
            titleId: s.title_id,
            quantity: expected.get(s.id) ?? null,
          })),
          e.title_id,
        );
        if (!slot) {
          skipped += 1;
          continue;
        }
        const kind = e.kind as "refill" | "count" | "waste";
        const netted = kind === "refill" ? Math.min(Number(e.quantity), offsets.get(e.id) ?? 0) : 0;
        const n =
          kind === "waste"
            ? -Number(e.quantity)
            : kind === "refill"
              ? Number(e.quantity) - netted
              : Number(e.quantity);
        if (kind !== "count" && n <= 0 && netted === 0) continue;
        const exp = slot.quantity!;
        const inserted = await db.transaction(async (tx) => {
          // Hela påfyllningen fanns redan i automaten: ett avgjort kommando utan version
          // (märker händelsen som hanterad, skickas aldrig).
          const rows = await rowsOf<{ id: string }>(
            tx,
            sql`insert into public.kiosk_stock_commands (organization_id, machine_id, slot_id, kind,
                  quantity, expected_quantity, origin, expires_at, stock_event_id, idempotency_key,
                  actor_id, created_by, status, note)
                values (${input.orgId}::uuid, ${machineId}::uuid, ${slot.id}::uuid, ${kind},
                  ${Math.min(999, kind === "refill" && n <= 0 ? netted : n)},
                  ${commandExpectedQuantity(kind, exp)}::int, 'lager',
                  ${new Date(now.getTime() + COMMAND_TTL_MS).toISOString()}::timestamptz,
                  ${e.id}::uuid, ${`lager-${e.id}`}, ${e.performed_by ?? input.actorId}::uuid,
                  ${e.performed_by ?? input.actorId}::uuid,
                  ${n > 0 || kind !== "refill" ? "pending" : "cancelled"},
                  ${netted > 0 ? `${netted} pack fanns redan i automaten` : null})
                on conflict (organization_id, idempotency_key) do nothing
                returning id::text as id`,
          );
          if (rows.length === 0) return false;
          if (netted > 0) {
            await undoNettedAppRefill(tx, {
              orgId: input.orgId,
              machineId,
              titleId: e.title_id,
              netted,
              now,
            });
          }
          return n > 0 || kind !== "refill";
        });
        if (!inserted) continue;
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
