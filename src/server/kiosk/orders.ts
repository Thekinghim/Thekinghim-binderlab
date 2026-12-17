/**
 * Steg 3: automatens köp blir order (projektionen av `order`- och `review_local`-händelser,
 * ./events.ts). docs/automat-api.md.
 *
 * - Bara köp från enhetens orders_from (ägaren: "Börja läsa försäljning från automaten"), räknat
 *   på köpets egen tid (finished_at), inte händelsens. Tidigare köp har Nayax räknat; de markeras
 *   "före försäljningsimport" och blir aldrig order, inte heller när automaten senare skickar
 *   ett beslut för dem.
 * - Varje köp sparas i kiosk_vend_attempts (ett per enhet och köp-id). En senare händelse för
 *   samma köp (t.ex. automatens beslut) uppdaterar utfallet.
 * - Testköp (simulatorn, TEST_*) blir aldrig order (./orders-model.ts).
 * - Varje sålt pack blir en order i datakällan "Egen app" (ordernummer "<köp-id>:<plats>",
 *   samma köp igen ändrar inget). Försäljningshändelsen (−1) skrivs av databasen (t50).
 * - Ett köp i en stängd månad sparas nu, med noteringen "Sen uppladdning, hände …".
 * - Ett beslut som fattades i automaten (REFUND_APPROVED/NO_REFUND, eller review_local) speglas
 *   med decision_origin 'device'; en godkänd återbetalning blir ett kundärende.
 */

import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { writeMachineSalePrices } from "@/server/purchasing/customer-target";

import {
  isFinal,
  isTestEntry,
  orderEntrySchema,
  referenceOf,
  suggestedRefundOre,
  unitsToOrder,
  type OrderEntry,
} from "./orders-model";
import { ProjectionError } from "./projection-error";
import { clampedAt } from "./stock";

type Row = Record<string, unknown>;
type Executor = Db | Tx;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export const KIOSK_PARSER_VERSION = "kiosk-v1";

/** Namnet på en order utan varunamn eller titel. */
export const KIOSK_UNKNOWN_PRODUCT = "Okänd vara (automaten)";

/** Noteringen för köp före orders_from (Nayax räknade dem). */
export const BEFORE_ORDERS_NOTE = "före försäljningsimport";

export interface OrderScope {
  readonly orgId: string;
  readonly deviceId: string;
  readonly machineId: string;
}

export interface OrderEventInput {
  readonly id: string;
  readonly occurredAt: Date;
  /** Hur mycket händelsens tid flyttades (automatens klocka gick fel). */
  readonly clockShiftMs: number;
  readonly payload: Record<string, unknown>;
}

type DeviceRow = {
  orders_from: Date | string | null;
  data_source_id: string;
  source_machine_id: string;
};

async function deviceOf(tx: Executor, scope: OrderScope): Promise<DeviceRow> {
  const [d] = await q<DeviceRow>(
    tx,
    sql`select orders_from, data_source_id::text as data_source_id,
               source_machine_id::text as source_machine_id
        from public.kiosk_devices
        where organization_id = ${scope.orgId}::uuid and id = ${scope.deviceId}::uuid`,
  );
  if (!d) throw new ProjectionError("Enheten finns inte.");
  return d;
}

const asDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

/** Läser köpen från automaten vid den här tiden? (orders_from satt och passerad) */
export function ordersOpenAt(ordersFrom: Date | string | null, at: Date): boolean {
  return ordersFrom !== null && at.getTime() >= asDate(ordersFrom).getTime();
}

/** Köpets tid (finished_at): när det sista packet lämnades ut, med klockans förskjutning. */
export function saleTimeOf(e: { timestampMs: number; startedMs: number }, shiftMs: number): Date {
  return new Date(Math.max(e.timestampMs, e.startedMs) + shiftMs);
}

/** En import per enhet och dag (alla köpen den dagen hör till den). */
async function ensureImport(
  tx: Executor,
  scope: OrderScope,
  sourceId: string,
  now: Date,
): Promise<string> {
  const day = now.toISOString().slice(0, 10);
  const sha = createHash("sha256").update(`kiosk:${scope.deviceId}:${day}`).digest("hex");
  const path = `${scope.orgId}/${sourceId}/kiosk-${sha}`;
  const [found] = await q<{ id: string }>(
    tx,
    sql`select id::text as id from public.imports
        where organization_id = ${scope.orgId}::uuid and data_source_id = ${sourceId}::uuid
          and file_sha256 = ${sha}
        limit 1`,
  );
  if (found) return found.id;
  const [created] = await q<{ id: string }>(
    tx,
    sql`insert into public.imports (
          organization_id, data_source_id, trigger, file_name, file_sha256, storage_path,
          parser_version, mapping, status, started_at, finished_at, created_by
        ) values (
          ${scope.orgId}::uuid, ${sourceId}::uuid, 'webhook', ${`Egen app · ${day}`}, ${sha},
          ${path}, ${KIOSK_PARSER_VERSION}, '{}'::jsonb, 'succeeded', clock_timestamp(),
          clock_timestamp(), null
        )
        returning id::text as id`,
  );
  if (!created) throw new Error("Importen kunde inte skapas.");
  return created.id;
}

interface SlotTitle {
  title_id: string | null;
  title_name: string | null;
}

async function slotTitle(tx: Executor, scope: OrderScope, code: string): Promise<SlotTitle | null> {
  const [row] = await q<{ title_id: string | null; title_name: string | null }>(
    tx,
    sql`select s.title_id::text as title_id, t.name as title_name
        from public.kiosk_slots s
        left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
        where s.organization_id = ${scope.orgId}::uuid and s.machine_id = ${scope.machineId}::uuid
          and s.slot_code = ${code} and s.archived_at is null`,
  );
  return row ?? null;
}

type AttemptRow = {
  id: string;
  decision: string | null;
  is_test: boolean;
  finished_at: Date | string;
};

/** Sparar köpet (eller uppdaterar utfallet). */
async function upsertAttempt(
  tx: Executor,
  scope: OrderScope,
  e: OrderEntry,
  shiftMs: number,
  eventId: string,
): Promise<AttemptRow> {
  const startedAt = new Date(e.startedMs + shiftMs);
  const finishedAt = saleTimeOf(e, shiftMs);
  const items = (e.items ?? []).map((i) => ({
    code: i.code,
    name: i.name,
    priceOre: i.priceOre,
    result: i.result,
  }));
  const [row] = await q<AttemptRow>(
    tx,
    sql`insert into public.kiosk_vend_attempts (organization_id, machine_id, device_id, order_ref,
          reference, started_at, finished_at, result, mode, paid_ore, delivered_ore, refund_ore,
          items, fault, nayax_transaction_id, event_id)
        values (${scope.orgId}::uuid, ${scope.machineId}::uuid, ${scope.deviceId}::uuid, ${e.id},
          ${referenceOf(e.id)}, ${startedAt.toISOString()}::timestamptz,
          ${finishedAt.toISOString()}::timestamptz, ${e.result}, ${e.mode}, ${e.paidOre ?? null},
          ${e.deliveredOre ?? null}, ${e.refundOre ?? null}, ${JSON.stringify(items)}::jsonb,
          ${e.fault?.slice(0, 300) ?? null}, ${e.nayaxTransactionId ?? null}, ${eventId}::uuid)
        on conflict (organization_id, device_id, order_ref) do update
          set result = excluded.result,
              finished_at = greatest(kiosk_vend_attempts.finished_at, excluded.finished_at),
              paid_ore = coalesce(excluded.paid_ore, kiosk_vend_attempts.paid_ore),
              delivered_ore = coalesce(excluded.delivered_ore, kiosk_vend_attempts.delivered_ore),
              refund_ore = coalesce(excluded.refund_ore, kiosk_vend_attempts.refund_ore),
              items = case when jsonb_array_length(excluded.items) > 0 then excluded.items
                           else kiosk_vend_attempts.items end,
              fault = coalesce(excluded.fault, kiosk_vend_attempts.fault),
              nayax_transaction_id = coalesce(kiosk_vend_attempts.nayax_transaction_id,
                                              excluded.nayax_transaction_id),
              event_id = excluded.event_id
        returning id::text as id, decision, is_test, finished_at`,
  );
  if (!row) throw new Error("Köpet kunde inte sparas.");
  return row;
}

export interface OrderProjection {
  readonly note: string | null;
  readonly ordersCreated: number;
}

/**
 * En `order`-händelse → köpet och dess order. Svarar en notering för projection_error (köp
 * före orders_from, ett sent köp i en stängd månad), eller null.
 */
export async function projectOrderEvent(
  tx: Executor,
  scope: OrderScope,
  ev: OrderEventInput,
  now: Date = new Date(),
): Promise<OrderProjection> {
  const device = await deviceOf(tx, scope);
  const parsed = orderEntrySchema.safeParse(ev.payload);
  if (!parsed.success) {
    // En trasig rad från tiden före orders_from räknades av Nayax: ingen anledning att parkera den.
    if (!ordersOpenAt(device.orders_from, ev.occurredAt)) {
      return { note: BEFORE_ORDERS_NOTE, ordersCreated: 0 };
    }
    throw new ProjectionError(parsed.error.issues[0]?.message ?? "Ogiltigt köp.");
  }
  const entry = parsed.data;
  // Köpets egen tid avgör, inte händelsens: automaten skriver ett beslut (REFUND_APPROVED,
  // NO_REFUND) som en ny rad för samma köp med samma timestampMs, och den kan komma långt efter
  // orders_from för ett köp som Nayax redan gjort order av. Samma tid som orderns ordered_at
  // och som Nayax-fönstret jämför paid_at med.
  if (!ordersOpenAt(device.orders_from, saleTimeOf(entry, ev.clockShiftMs))) {
    return { note: BEFORE_ORDERS_NOTE, ordersCreated: 0 };
  }
  if (!isFinal(entry.result)) {
    return { note: "Köpet var inte klart: räknas inte.", ordersCreated: 0 };
  }
  const attempt = await upsertAttempt(tx, scope, entry, ev.clockShiftMs, ev.id);
  if (attempt.is_test || isTestEntry(entry)) {
    return { note: "Testköp: blir ingen order.", ordersCreated: 0 };
  }

  const units = unitsToOrder(entry);
  let note: string | null = null;
  let created = 0;
  if (units.length > 0) {
    const finishedAt = asDate(attempt.finished_at);
    const clamp = await clampedAt(tx, scope.orgId, finishedAt, now);
    note = clamp.late;
    const importId = await ensureImport(tx, scope, device.data_source_id, now);
    const titles = new Map<string, SlotTitle | null>();
    const prices = new Map<string, number>();
    for (const u of units) {
      if (!titles.has(u.slotCode)) titles.set(u.slotCode, await slotTitle(tx, scope, u.slotCode));
      const t = titles.get(u.slotCode) ?? null;
      const titleId = t?.title_id ?? null;
      const rawTitle = (u.name.trim() || t?.title_name || KIOSK_UNKNOWN_PRODUCT).slice(0, 200);
      const [order] = await q<{ id: string }>(
        tx,
        sql`insert into public.orders
              (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
               amount_ore, payment_method, source_machine_id, machine_id, import_id, source_hash)
            values (${scope.orgId}::uuid, ${device.data_source_id}::uuid, ${u.externalId},
                    ${rawTitle}, ${titleId}::uuid, ${clamp.at.toISOString()}::timestamptz,
                    ${u.amountOre}, 'Kort', ${device.source_machine_id}::uuid,
                    ${scope.machineId}::uuid, ${importId}::uuid, md5(${`kiosk:${u.externalId}`}))
            on conflict (organization_id, data_source_id, external_id) do nothing
            returning id::text as id`,
      );
      if (titleId && u.priceOre > 0) prices.set(titleId, u.priceOre);
      if (!order) continue;
      created += 1;
      await tx.execute(
        sql`insert into public.kiosk_order_slots (organization_id, order_id, vend_attempt_id,
              slot_code, item_index)
            values (${scope.orgId}::uuid, ${order.id}::uuid, ${attempt.id}::uuid, ${u.slotCode},
                    ${u.index})
            on conflict do nothing`,
      );
    }
    if (created > 0) {
      await tx.execute(
        sql`update public.kiosk_vend_attempts
            set orders = orders + ${created}, import_id = coalesce(import_id, ${importId}::uuid)
            where organization_id = ${scope.orgId}::uuid and id = ${attempt.id}::uuid`,
      );
      await tx.execute(
        sql`update public.imports
            set rows_total = rows_total + ${units.length}, rows_new = rows_new + ${created},
                finished_at = clock_timestamp()
            where organization_id = ${scope.orgId}::uuid and id = ${importId}::uuid`,
      );
    }
    if (prices.size > 0) await saveSalePrices(tx, scope, prices, clamp.at);
    if (entry.nayaxTransactionId) await linkNayax(tx, scope, attempt.id, entry.nayaxTransactionId);
  }

  // Beslutet fattades i automaten (dess REFUND_APPROVED/NO_REFUND-rad).
  if (
    (entry.result === "REFUND_APPROVED" || entry.result === "NO_REFUND") &&
    attempt.decision === null
  ) {
    const decidedAt =
      entry.decidedMs !== null && entry.decidedMs !== undefined
        ? new Date(entry.decidedMs + ev.clockShiftMs)
        : ev.occurredAt;
    await mirrorDeviceDecision(tx, scope, attempt.id, entry.result, decidedAt, null, now);
  }
  return { note, ordersCreated: created };
}

/**
 * Nayax-köpet med samma transaktions-id som redan hoppades över ('kiosk') pekar på automatens
 * första order för köpet (avstämningen mot Nayax).
 */
async function linkNayax(
  tx: Executor,
  scope: OrderScope,
  attemptId: string,
  transactionId: string,
): Promise<void> {
  await tx.execute(
    sql`update public.nayax_transactions n
        set order_id = (
          select k.order_id from public.kiosk_order_slots k
          where k.organization_id = ${scope.orgId}::uuid and k.vend_attempt_id = ${attemptId}::uuid
          order by k.item_index limit 1)
        where n.organization_id = ${scope.orgId}::uuid and n.transaction_id = ${transactionId}
          and n.machine_id = ${scope.machineId}::uuid and n.status = 'kiosk' and n.order_id is null`,
  );
}

/** Priset per titel i automaten (machine_sale_prices) enligt köpen. */
async function saveSalePrices(
  tx: Executor,
  scope: OrderScope,
  prices: ReadonlyMap<string, number>,
  at: Date,
): Promise<void> {
  const live = await q<{ title_id: string }>(
    tx,
    sql`select distinct title_id::text as title_id from public.kiosk_slots
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
          and archived_at is null and title_id is not null`,
  );
  const titleIds = new Set([...live.map((r) => r.title_id), ...prices.keys()]);
  await writeMachineSalePrices(tx as Tx, {
    organizationId: scope.orgId,
    machineId: scope.machineId,
    prices,
    titleIds,
    at,
  });
}

// ---------------------------------------------------------------------------
// Beslutet (webben och automaten)
// ---------------------------------------------------------------------------

export interface AttemptForDecision {
  readonly id: string;
  readonly orgId: string;
  readonly machineId: string;
  readonly reference: string;
  readonly finishedAt: Date;
  readonly paidOre: number | null;
  readonly deliveredOre: number | null;
  readonly refundOre: number | null;
  readonly items: readonly { code: string; name: string; priceOre: number; result: string }[];
}

/** Köpet med det beslutet behöver (låst för uppdatering). */
export async function attemptForDecision(
  tx: Executor,
  orgId: string,
  attemptId: string,
): Promise<
  | (AttemptForDecision & {
      decision: string | null;
      result: string;
      isTest: boolean;
      deviceId: string;
    })
  | null
> {
  const [r] = await q<Row>(
    tx,
    sql`select id::text as id, machine_id::text as machine_id, device_id::text as device_id,
               reference, finished_at, paid_ore, delivered_ore, refund_ore, items, decision,
               result, is_test
        from public.kiosk_vend_attempts
        where organization_id = ${orgId}::uuid and id = ${attemptId}::uuid
        for update`,
  );
  if (!r) return null;
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return {
    id: String(r.id),
    orgId,
    machineId: String(r.machine_id),
    deviceId: String(r.device_id),
    reference: String(r.reference),
    finishedAt: asDate(r.finished_at as Date | string),
    paidOre: num(r.paid_ore),
    deliveredOre: num(r.delivered_ore),
    refundOre: num(r.refund_ore),
    items: Array.isArray(r.items)
      ? (r.items as Row[]).map((i) => ({
          code: String(i.code ?? ""),
          name: String(i.name ?? ""),
          priceOre: Number(i.priceOre ?? 0),
          result: String(i.result ?? ""),
        }))
      : [],
    decision: (r.decision as string | null) ?? null,
    result: String(r.result),
    isTest: r.is_test === true,
  };
}

/**
 * Kundärendet för en godkänd återbetalning: ett per beslut, löst, återbetalt i dag (dagen är
 * öppen, så ett köp i en stängd månad går att granska). Ordern är det första återbetalda packets
 * (de valda packen, utan val de som inte levererades; annars köpets första), titeln bara om
 * alla återbetalda pack har samma titel.
 */
export async function createRefundIncident(
  tx: Executor,
  a: AttemptForDecision,
  input: {
    amountOre: number;
    actorId: string | null;
    note: string | null;
    origin: "web" | "device";
    /** Packen (platsen i köpet) som återbetalas; utan val de som inte levererades. */
    items?: readonly number[];
  },
): Promise<string> {
  const orders = await q<{
    order_id: string;
    item_index: number;
    slot_code: string;
    title_id: string | null;
  }>(
    tx,
    sql`select k.order_id::text as order_id, k.item_index, k.slot_code, o.title_id::text as title_id
        from public.kiosk_order_slots k
        join public.orders o on o.organization_id = k.organization_id and o.id = k.order_id
        where k.organization_id = ${a.orgId}::uuid and k.vend_attempt_id = ${a.id}::uuid
        order by k.item_index`,
  );
  const chosen = input.items !== undefined ? new Set(input.items) : null;
  const refunded = a.items
    .map((item, index) => ({ ...item, index }))
    .filter((i) => (chosen ? chosen.has(i.index) : i.result !== "DELIVERED"));
  const refundedIdx = new Set(refunded.map((i) => i.index));
  const firstOrder =
    orders.find((o) => refundedIdx.has(Number(o.item_index)))?.order_id ??
    orders[0]?.order_id ??
    null;
  const codes = new Set(refunded.map((i) => i.code));
  if (codes.size === 0 && a.items.length === 0 && orders[0]) codes.add(orders[0].slot_code);
  const titleIds = new Set<string>();
  for (const code of codes) {
    const fromOrder = orders.find((o) => o.slot_code === code)?.title_id ?? null;
    if (fromOrder) {
      titleIds.add(fromOrder);
      continue;
    }
    const [slot] = await q<{ title_id: string | null }>(
      tx,
      sql`select title_id::text as title_id from public.kiosk_slots
          where organization_id = ${a.orgId}::uuid and machine_id = ${a.machineId}::uuid
            and slot_code = ${code} and archived_at is null`,
    );
    titleIds.add(slot?.title_id ?? "");
  }
  const titleId = titleIds.size === 1 && !titleIds.has("") ? [...titleIds][0]! : null;
  const description = `Köp ${a.reference} i automaten (Egen app): ${
    a.items.length > 0
      ? `${a.items.filter((i) => i.result === "DELIVERED").length} av ${a.items.length} levererade`
      : "osäker utlämning"
  }.${input.note ? ` ${input.note}` : ""}`.slice(0, 2000);
  const action =
    input.origin === "web"
      ? "Återbetalning godkänd i Binderlab. Själva återbetalningen görs i Nayax."
      : "Återbetalning godkänd i automaten. Själva återbetalningen görs i Nayax.";
  const [row] = await q<{ id: string }>(
    tx,
    sql`insert into public.incidents (organization_id, machine_id, kind, started_at, ended_at,
          status, description, action_taken, order_id, title_id, refunded_ore, refunded_on,
          created_by)
        select ${a.orgId}::uuid, ${a.machineId}::uuid, 'refund',
               least(${a.finishedAt.toISOString()}::timestamptz, now()), now(), 'resolved',
               ${description}, ${action}, ${firstOrder}::uuid, ${titleId}::uuid,
               ${input.amountOre}, (now() at time zone o.timezone)::date, ${input.actorId}::uuid
        from public.organizations o where o.id = ${a.orgId}::uuid
        returning id::text as id`,
  );
  if (!row) throw new Error("Kundärendet kunde inte skapas.");
  return row.id;
}

/** Facken i köpet behöver räknas (granskningen). */
export async function markReviewSlots(tx: Executor, a: AttemptForDecision): Promise<void> {
  const codes = [...new Set(a.items.map((i) => i.code))];
  if (codes.length === 0) {
    const [k] = await q<{ slot_code: string }>(
      tx,
      sql`select slot_code from public.kiosk_order_slots
          where organization_id = ${a.orgId}::uuid and vend_attempt_id = ${a.id}::uuid limit 1`,
    );
    if (k) codes.push(k.slot_code);
  }
  if (codes.length === 0) return;
  await tx.execute(
    sql`update public.kiosk_slots
        set count_status = 'behover_raknas', count_reason = 'granskning'
        where organization_id = ${a.orgId}::uuid and machine_id = ${a.machineId}::uuid
          and archived_at is null
          and slot_code in (select jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb))`,
  );
}

/** Speglar ett beslut som fattades i automaten (decision_origin 'device'). */
async function mirrorDeviceDecision(
  tx: Executor,
  scope: OrderScope,
  attemptId: string,
  decision: "REFUND_APPROVED" | "NO_REFUND",
  decidedAt: Date,
  note: string | null,
  now: Date,
): Promise<boolean> {
  const a = await attemptForDecision(tx, scope.orgId, attemptId);
  if (!a || a.decision !== null || a.isTest) return false;
  let incidentId: string | null = null;
  let amount: number | null = null;
  if (decision === "REFUND_APPROVED") {
    amount = suggestedRefundOre(a);
    incidentId = await createRefundIncident(tx, a, {
      amountOre: amount,
      actorId: null,
      note,
      origin: "device",
    });
  }
  await tx.execute(
    sql`update public.kiosk_vend_attempts
        set decision = ${decision}, decided_at = ${decidedAt.toISOString()}::timestamptz,
            decision_origin = 'device', decision_note = ${note},
            decision_refund_ore = ${amount}, incident_id = ${incidentId}::uuid,
            -- Automaten har redan beslutet.
            decision_acked_at = ${now.toISOString()}::timestamptz
        where organization_id = ${scope.orgId}::uuid and id = ${attemptId}::uuid`,
  );
  await markReviewSlots(tx, a);
  return true;
}

const REVIEW_DECISIONS = new Set(["REFUND_APPROVED", "NO_REFUND"]);

/**
 * `review_local`: ägaren granskade köpet i automatens servicemeny ({orderRef, decision,
 * decidedAt?, note?}). Speglas om Binderlab inte redan har ett beslut.
 */
export async function projectReviewLocal(
  tx: Executor,
  scope: OrderScope,
  ev: OrderEventInput,
  now: Date = new Date(),
): Promise<string | null> {
  const p = ev.payload;
  const orderRef = typeof p.orderRef === "string" ? p.orderRef.slice(0, 80) : "";
  const decision = typeof p.decision === "string" ? p.decision : "";
  if (!orderRef || !REVIEW_DECISIONS.has(decision)) {
    throw new ProjectionError("Granskningen saknar köp eller beslut.");
  }
  const [row] = await q<{ id: string; decision: string | null }>(
    tx,
    sql`select id::text as id, decision from public.kiosk_vend_attempts
        where organization_id = ${scope.orgId}::uuid and device_id = ${scope.deviceId}::uuid
          and order_ref = ${orderRef}`,
  );
  if (!row) return "Köpet finns inte i Binderlab (före försäljningsimport).";
  if (row.decision !== null) return "Köpet var redan granskat i Binderlab.";
  const decidedMs =
    typeof p.decidedAt === "number" && Number.isFinite(p.decidedAt) ? p.decidedAt : null;
  const decidedAt = decidedMs !== null ? new Date(decidedMs + ev.clockShiftMs) : ev.occurredAt;
  const note = typeof p.note === "string" && p.note.trim() ? p.note.trim().slice(0, 300) : null;
  await mirrorDeviceDecision(
    tx,
    scope,
    row.id,
    decision as "REFUND_APPROVED" | "NO_REFUND",
    decidedAt,
    note,
    now,
  );
  return null;
}
