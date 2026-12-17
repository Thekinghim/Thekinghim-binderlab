/**
 * "Att granska" (Att göra): köp i automaten som bara delvis eller osäkert lämnades ut
 * (NEEDS_REVIEW). Ägare och admin godkänner en återbetalning eller säger nej. Ett beslut ändras
 * aldrig (BL147).
 *
 * - Godkänd återbetalning: ett kundärende (incidents, kind 'refund', löst, återbetalt i dag)
 *   per beslut. Orderna ändras aldrig och test_purchase_at används aldrig (det betyder
 *   "Testköp" och går inte i en stängd månad). Själva återbetalningen görs i Nayax.
 * - Facken i köpet behöver räknas (count_status 'behover_raknas', 'granskning').
 * - Beslutet går till automaten i nästa version av inställningarna (decisions[], reason
 *   'decision'); automaten skriver sin rad och kvitterar (decision_acked_at).
 *
 * Även "Börja läsa försäljning från automaten" (orders_from, en gång per enhet) finns här.
 *
 * Läsningen sker som användaren (RLS: ägare, admin, läsare läser köpen); beslutet med
 * systemrollen, alltid för organisationen som redan kontrollerats.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/db/client";
import { formatKronor } from "@/lib/format";
import { getRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { typedMatches } from "@/server/machine-control/common";

import { attemptForDecision, createRefundIncident, markReviewSlots } from "./orders";
import { suggestedRefundOre } from "./orders-model";
import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  keyOf,
  kioskMachineFor,
  liveDeviceOf,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { publishKioskConfig } from "./publish";

type Row = Record<string, unknown>;

export const KIOSK_REVIEW_DONE = "Köpet är redan granskat.";

export interface KioskReviewItem {
  readonly code: string;
  /** Namnet som automaten skrev i köpet. */
  readonly name: string;
  /** Binderlabs titel i facket (visas före automatens namn), eller null. */
  readonly title: string | null;
  readonly priceOre: number;
  /** DELIVERED, UNCERTAIN, NOT_DELIVERED, NOT_ATTEMPTED … */
  readonly result: string;
}

export interface KioskReviewRow {
  readonly id: string;
  readonly machineId: string;
  readonly machineCode: string;
  readonly machineName: string;
  readonly reference: string;
  readonly finishedAt: string;
  readonly paidOre: number | null;
  readonly deliveredOre: number | null;
  /** Förslaget att återbetala (refundOre, annars det som inte säkert lämnades ut). */
  readonly refundOre: number;
  readonly items: readonly KioskReviewItem[];
  readonly fault: string | null;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Ägare eller admin (läst ur databasen); andra roller ser inga köp att granska. */
async function isOperator(viewer: Viewer): Promise<boolean> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  return role === "owner" || role === "admin";
}

/** Antalet köp att granska (ägare och admin; 0 för andra roller). */
export async function loadKioskReviewCountFor(viewer: Viewer): Promise<number> {
  if (!(await isOperator(viewer))) return 0;
  const [row] = await withUserDbFor(viewer.user, (tx) =>
    rowsOf<{ n: number }>(
      tx,
      sql`select count(*)::int as n
          from public.kiosk_vend_attempts a
          join public.machines m on m.organization_id = a.organization_id and m.id = a.machine_id
           and m.archived_at is null
          where a.organization_id = ${viewer.organization.id}::uuid
            and a.result = 'NEEDS_REVIEW' and a.decision is null and not a.is_test`,
    ),
  );
  const n = Number(row?.n ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Som loadKioskReviewCountFor, men ett fel ger 0 (raden får inte fälla sidan). */
export async function loadKioskReviewCountSafe(viewer: Viewer): Promise<number> {
  try {
    return await loadKioskReviewCountFor(viewer);
  } catch (error) {
    console.error("[automat] köp att granska kunde inte räknas:", error);
    return 0;
  }
}

/**
 * Senaste kontakten från någon kopplad Egen app i organisationen (Att göras "Uppdaterad"),
 * eller null (ingen app, eller en roll som inte läser enheterna). Ett fel ger null.
 */
export async function loadKioskLastContactSafe(viewer: Viewer): Promise<string | null> {
  try {
    const [row] = await withUserDbFor(viewer.user, (tx) =>
      rowsOf<{ at: unknown }>(
        tx,
        sql`select max(last_seen_at) as at from public.kiosk_devices
            where organization_id = ${viewer.organization.id}::uuid and revoked_at is null`,
      ),
    );
    if (!row?.at) return null;
    const d = row.at instanceof Date ? row.at : new Date(String(row.at));
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  } catch (error) {
    console.error("[automat] senaste kontakten kunde inte läsas:", error);
    return null;
  }
}

/** Köpen att granska, äldst först (ägare och admin; tomt för andra roller). */
export async function loadKioskReviewRowsFor(
  viewer: Viewer,
  limit = 50,
): Promise<KioskReviewRow[]> {
  if (!(await isOperator(viewer))) return [];
  const rows = await withUserDbFor(viewer.user, (tx) =>
    rowsOf<Row>(
      tx,
      sql`select a.id::text as id, a.machine_id::text as machine_id, m.code, m.name, a.reference,
                 a.finished_at, a.paid_ore, a.delivered_ore, a.refund_ore, a.items, a.fault
          from public.kiosk_vend_attempts a
          join public.machines m on m.organization_id = a.organization_id and m.id = a.machine_id
           and m.archived_at is null
          where a.organization_id = ${viewer.organization.id}::uuid
            and a.result = 'NEEDS_REVIEW' and a.decision is null and not a.is_test
          order by a.finished_at, a.id
          limit ${Math.max(1, Math.min(200, limit))}`,
    ),
  );
  // Binderlabs titel per automat och fack (automatens namn i köpet är bara en reserv).
  const titles = new Map<string, string>();
  const machineIds = [...new Set(rows.map((r) => String(r.machine_id)))];
  if (machineIds.length > 0) {
    const list = await withUserDbFor(viewer.user, (tx) =>
      rowsOf<{ machine_id: string; slot_code: string; name: string }>(
        tx,
        sql`select s.machine_id::text as machine_id, s.slot_code, t.name
            from public.kiosk_slots s
            join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
            where s.organization_id = ${viewer.organization.id}::uuid
              and s.machine_id = any(${`{${machineIds.join(",")}}`}::uuid[])`,
      ),
    );
    for (const t of list) titles.set(`${t.machine_id}:${t.slot_code}`, t.name);
  }
  return rows.map((r) => {
    const items: KioskReviewItem[] = Array.isArray(r.items)
      ? (r.items as Row[]).map((i) => ({
          code: String(i.code ?? ""),
          name: String(i.name ?? ""),
          title: titles.get(`${String(r.machine_id)}:${String(i.code ?? "")}`) ?? null,
          priceOre: Number(i.priceOre ?? 0),
          result: String(i.result ?? ""),
        }))
      : [];
    const paidOre = num(r.paid_ore);
    const deliveredOre = num(r.delivered_ore);
    return {
      id: String(r.id),
      machineId: String(r.machine_id),
      machineCode: String(r.code),
      machineName: String(r.name),
      reference: String(r.reference),
      finishedAt: (r.finished_at instanceof Date
        ? r.finished_at
        : new Date(String(r.finished_at))
      ).toISOString(),
      paidOre,
      deliveredOre,
      refundOre: suggestedRefundOre({ refundOre: num(r.refund_ore), paidOre, deliveredOre, items }),
      items,
      fault: (r.fault as string | null) ?? null,
    };
  });
}

/** Som loadKioskReviewRowsFor, men ett fel ger en tom lista. */
export async function loadKioskReviewRowsSafe(viewer: Viewer): Promise<KioskReviewRow[]> {
  try {
    return await loadKioskReviewRowsFor(viewer);
  } catch (error) {
    console.error("[automat] köp att granska kunde inte läsas:", error);
    return [];
  }
}

export const decideSchema = z.object({
  attemptId: z.string().uuid("Köpet finns inte."),
  decision: z.enum(["REFUND_APPROVED", "NO_REFUND"], { message: "Välj ett beslut." }),
  /** Packen som ska återbetalas (platsen i köpet). Bara för en godkänd återbetalning. */
  refundItems: z.array(z.number().int().min(0).max(999)).max(50).optional(),
  note: z.string().trim().max(300, "Högst 300 tecken.").optional(),
  idempotencyKey: z.string(),
});

export interface DecideResult {
  readonly message: string;
  readonly replayed: boolean;
}

/** Beloppet att återbetala: de valda packens pris, aldrig mer än det betalda. */
export function refundAmount(
  a: {
    readonly paidOre: number | null;
    readonly deliveredOre: number | null;
    readonly refundOre: number | null;
    readonly items: readonly { priceOre: number; result: string }[];
  },
  chosen: readonly number[] | undefined,
): number {
  if (a.items.length === 0 || chosen === undefined) return suggestedRefundOre(a);
  const picked = [...new Set(chosen)].filter((i) => i >= 0 && i < a.items.length);
  const sum = picked.reduce((s, i) => s + (a.items[i]?.priceOre ?? 0), 0);
  return a.paidOre !== null ? Math.min(sum, a.paidOre) : sum;
}

/** Granska ett köp: godkänn en återbetalning eller säg nej. */
export async function decideKioskReviewFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<DecideResult> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = decideSchema.parse(raw);
  const key = `review:${keyOf(input.idempotencyKey)}`;
  const orgId = viewer.organization.id;
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  const [done] = await rowsOf<{ id: string }>(
    db,
    sql`select id::text as id from public.kiosk_actions
        where organization_id = ${orgId}::uuid and idempotency_key = ${key}`,
  );
  if (done) return { message: "Redan sparat.", replayed: true };

  const [pre] = await rowsOf<{ machine_id: string }>(
    db,
    sql`select machine_id::text as machine_id from public.kiosk_vend_attempts
        where organization_id = ${orgId}::uuid and id = ${input.attemptId}::uuid`,
  );
  if (!pre) throw new KioskPanelError("Köpet finns inte.");
  // Automaten måste vara organisationens och inte arkiverad (läst som användaren).
  const machine = await kioskMachineFor(viewer, pre.machine_id);

  const result = await db.transaction(async (tx) => {
    const a = await attemptForDecision(tx, orgId, input.attemptId);
    if (!a || a.machineId !== machine.id) throw new KioskPanelError("Köpet finns inte.");
    if (a.isTest) throw new KioskPanelError("Ett testköp granskas inte.");
    if (a.decision !== null) throw new KioskPanelError(KIOSK_REVIEW_DONE);
    if (a.result !== "NEEDS_REVIEW") throw new KioskPanelError("Köpet behöver ingen granskning.");
    const note = input.note?.trim() ? input.note.trim() : null;
    let incidentId: string | null = null;
    let amount: number | null = null;
    if (input.decision === "REFUND_APPROVED") {
      amount = refundAmount(a, input.refundItems);
      if (amount <= 0) throw new KioskPanelError("Välj minst ett pack att återbetala.");
      incidentId = await createRefundIncident(tx, a, {
        amountOre: amount,
        actorId: viewer.user.userId,
        note,
        origin: "web",
        // Packen som ägaren kryssade i (ordern och titeln i kundärendet följer dem).
        items: input.refundItems,
      });
    }
    await tx.execute(
      sql`update public.kiosk_vend_attempts
          set decision = ${input.decision}, decided_at = ${now.toISOString()}::timestamptz,
              decided_by = ${viewer.user.userId}::uuid, decision_origin = 'web',
              decision_note = ${note}, decision_refund_ore = ${amount},
              incident_id = ${incidentId}::uuid
          where organization_id = ${orgId}::uuid and id = ${a.id}::uuid and decision is null`,
    );
    await markReviewSlots(tx, a);
    const device = await liveDeviceOf(tx, orgId, a.machineId);
    let revision: number | null = null;
    if (device && device.id === a.deviceId && device.confirmed) {
      revision = (
        await publishKioskConfig(
          tx,
          { orgId, machineId: a.machineId, reason: "decision", actorId: viewer.user.userId },
          now,
        )
      ).revision;
    }
    await logKioskAction(tx, {
      orgId,
      machineId: a.machineId,
      actorId: viewer.user.userId,
      actorRole: role,
      kind: "review_decision",
      request: {
        attemptId: a.id,
        reference: a.reference,
        decision: input.decision,
        refundOre: amount,
        note,
      },
      idempotencyKey: key,
      revision,
    });
    return { machine, reference: a.reference, amount, revision };
  });

  const kr = result.amount !== null ? formatKronor(result.amount / 100) : null;
  const toDevice = result.revision !== null ? " Beslutet skickas till automaten." : "";
  return {
    message:
      input.decision === "REFUND_APPROVED"
        ? `Återbetalning på ${kr} godkänd för köp ${result.reference} (${result.machine.code}). Gör återbetalningen i Nayax.${toDevice}`
        : `Ingen återbetalning för köp ${result.reference} (${result.machine.code}).${toDevice}`,
    replayed: false,
  };
}

// ---------------------------------------------------------------------------
// Börja läsa försäljning från automaten (orders_from)
// ---------------------------------------------------------------------------

export const startOrdersSchema = z.object({
  machineId: z.string().uuid(),
  typed: z.string().max(40),
});

/**
 * Från nu blir automatens köp order, och Nayax-köp i automaten blir det inte (samma tid för
 * båda). En gång per enhet; samma tid igen om den redan är satt. Ägare och admin, aldrig demo.
 */
export async function startKioskOrdersFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<{ message: string; ordersFrom: string }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = startOrdersSchema.parse(raw);
  const machine = await kioskMachineFor(viewer, input.machineId);
  if (!typedMatches(input.typed, machine.code)) {
    throw new KioskPanelError(`Skriv ${machine.code} för att bekräfta.`);
  }
  const device = await liveDeviceOf(serviceDbOf(deps), viewer.organization.id, machine.id);
  if (!device || !device.confirmed) {
    throw new KioskPanelError(
      "Automaten har ingen bekräftad Egen app. Koppla den under Datakällor.",
    );
  }
  const [row] = await withUserDbFor(viewer.user, (tx) =>
    rowsOf<{ at: Date | string }>(
      tx,
      sql`select public.kiosk_start_orders(${viewer.organization.id}::uuid, ${device.id}::uuid) as at`,
    ),
  );
  if (!row) throw new KioskPanelError("Det gick inte just nu. Försök igen.");
  const at = row.at instanceof Date ? row.at : new Date(String(row.at));
  return {
    message: `Försäljningen i ${machine.code} läses nu från automaten. Nayax-köp i ${machine.code} räknas inte längre som order.`,
    ordersFrom: at.toISOString(),
  };
}
