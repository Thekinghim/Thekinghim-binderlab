/**
 * Händelser från automaten (POST /api/automat/v1/events): spara och kvittera, sedan
 * projicera.
 *
 * 1. Spara och kvittera (en transaktion, lås per enhet): händelsens tid flyttas om enhetens
 *    klocka skiljer mer än 2 minuter (clock_shift_ms), varje händelse sparas en gång per seq
 *    (on conflict do nothing). Samma seq med ett annat event_id loggas (kiosk_actions
 *    'event_conflict') och kvitteras ändå, så att automatens kö aldrig fastnar. Samma event_id
 *    på en ny seq loggas likadant och seq fylls med en platshållare (fault, redan projicerad). last_seq flyttas
 *    till högsta seq i en obruten följd; svaret ackedSeq. Finns ett hål stannar ackedSeq under
 *    det och automaten skickar igen.
 * 2. Projicera (efter commit), en händelse i taget i seq-ordning, var och en i sin egen
 *    transaktion under samma lås: lyckas den sätts projected_at; misslyckas den sparas felet,
 *    projection_attempts räknas upp och de senare händelserna väntar (ordningen spelar roll för
 *    antalen). Cron försöker igen; efter 5 försök parkeras händelsen (syns i loggen) och de
 *    senare går vidare. En trasig händelse stoppar alltså aldrig kvittensen. Ägaren kan räkna in
 *    den kopplade enhetens parkerade händelser igen (./retry.ts).
 *
 * Räkning, påfyllning, svinn och stopp uppdaterar facken (kiosk_slots), och automatens första
 * planogram (boot) läses in om automaten inte har några fack. Räkning, påfyllning och svinn
 * blir sedan lagerhändelser (./stock.ts, steg 2: inventering per titel, uttag ur vårt lager,
 * svinn). Händelser som projicerades under steg 1 skrivs aldrig om i efterhand; automatens
 * första räkning efter steg 2 sätter saldot. Köp (steg 3, ./orders.ts) blir order från enhetens
 * orders_from; tidigare köp markeras "före försäljningsimport" och blir aldrig order i efterhand
 * (Nayax gjorde orderna). Köpets quantityAfter (fackens antal efter köpet) sparas alltid i
 * facken, i en egen savepoint före köpet (också när köpet parkeras). review_local speglar ett beslut från automaten. En spärrad enhets väntande
 * händelser parkeras utan att räknas in.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db, Tx } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";

import { projectOtaEvent, projectPriceChanged, projectProductChanged } from "./device-edits";
import { EVENT_SKEW_SHIFT_MS, MAX_EVENTS_PER_BATCH, MAX_PROJECTION_ATTEMPTS } from "./limits";
import { projectOrderEvent, projectReviewLocal } from "./orders";
import { ProjectionError } from "./projection-error";
import { refreshKioskFill, writeKioskStock } from "./stock";

type Row = Record<string, unknown>;
type Executor = Db | Tx;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export const EVENT_KINDS = [
  "order",
  "refill",
  "count",
  "waste",
  "slot_stop",
  "slot_start",
  "machine_stop",
  "machine_start",
  "fault",
  "review_local",
  "command_result",
  "boot",
  // docs/automat-api.md B.5 och B.7 (./device-edits.ts)
  "price_changed",
  "product_changed",
  "ota_downloaded",
  "ota_installing",
  "ota_installed",
  "ota_rolled_back",
  "ota_failed",
] as const;

export type EventKind = (typeof EVENT_KINDS)[number];

/** Största payload per händelse (byte JSON). Större sparas förkortad, så att kön inte fastnar. */
export const MAX_PAYLOAD_BYTES = 30_000;

export const eventSchema = z.object({
  seq: z.number().int().min(1, "seq börjar på 1.").max(Number.MAX_SAFE_INTEGER),
  eventId: z.string().uuid("eventId ska vara ett uuid."),
  kind: z.enum(EVENT_KINDS, { message: "Okänd typ av händelse." }),
  occurredAt: z.number().int().min(0).max(4_102_444_800_000),
  payload: z.record(z.string(), z.unknown()),
});

export const eventsBatchSchema = z.object({
  sentAtMs: z.number().int().min(0),
  events: z.array(eventSchema).max(MAX_EVENTS_PER_BATCH, "Högst 200 händelser per anrop."),
});

export type KioskEventInput = z.infer<typeof eventSchema>;

export interface DeviceScope {
  readonly orgId: string;
  readonly deviceId: string;
  readonly machineId: string;
}

/** Låset per enhet (sparande och projektion). */
export function deviceLock(deviceId: string) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:kiosk:${deviceId}`}, 0))`;
}

/** Hur mycket händelsernas tid flyttas (ms): 0 om enhetens klocka stämmer inom 2 minuter. */
export function clockShiftMs(serverNowMs: number, sentAtMs: number): number {
  const diff = serverNowMs - sentAtMs;
  return Math.abs(diff) > EVENT_SKEW_SHIFT_MS ? diff : 0;
}

/** Högsta seq i en obruten följd från `from` (seq måste vara sorterade). */
export function contiguousSeq(from: number, seqs: readonly number[]): number {
  let last = from;
  for (const s of seqs) {
    if (s <= last) continue;
    if (s !== last + 1) break;
    last = s;
  }
  return last;
}

function payloadOf(p: Record<string, unknown>): Record<string, unknown> {
  const text = JSON.stringify(p);
  if (Buffer.byteLength(text, "utf8") <= MAX_PAYLOAD_BYTES) return p;
  return { truncated: true, bytes: Buffer.byteLength(text, "utf8") };
}

/** Steg 1: spara och kvittera. Svarar ackedSeq. */
export async function storeKioskEvents(
  db: Db,
  scope: DeviceScope,
  batch: { sentAtMs: number; events: readonly KioskEventInput[] },
  now: Date = new Date(),
): Promise<{ ackedSeq: number; inserted: number; conflicts: number }> {
  const shift = clockShiftMs(now.getTime(), batch.sentAtMs);
  return db.transaction(async (tx) => {
    await tx.execute(deviceLock(scope.deviceId));
    const rows = batch.events.map((e) => ({
      seq: e.seq,
      event_id: e.eventId.toLowerCase(),
      kind: e.kind,
      occurred_at: new Date(e.occurredAt + shift).toISOString(),
      payload: payloadOf(e.payload),
    }));
    let inserted: { seq: string | number }[] = [];
    if (rows.length > 0) {
      inserted = await q<{ seq: string | number }>(
        tx,
        sql`insert into public.kiosk_events (organization_id, device_id, machine_id, seq, event_id,
              kind, occurred_at, payload, clock_shift_ms)
            select ${scope.orgId}::uuid, ${scope.deviceId}::uuid, ${scope.machineId}::uuid,
                   r.seq, r.event_id, r.kind, r.occurred_at, r.payload, ${shift}
            from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
              as r(seq bigint, event_id uuid, kind text, occurred_at timestamptz, payload jsonb)
            on conflict do nothing
            returning seq`,
      );
    }
    const insertedSeqs = new Set(inserted.map((r) => Number(r.seq)));
    // Samma seq men ett annat event_id (eller samma event_id på en annan seq): loggas, kvitteras.
    let conflicts = 0;
    const skipped = rows.filter((r) => !insertedSeqs.has(r.seq));
    if (skipped.length > 0) {
      const existing = await q<{ seq: string | number; event_id: string }>(
        tx,
        sql`select seq, event_id::text as event_id from public.kiosk_events
            where organization_id = ${scope.orgId}::uuid and device_id = ${scope.deviceId}::uuid
              and seq in (select jsonb_array_elements_text(${JSON.stringify(skipped.map((r) => r.seq))}::jsonb)::bigint)`,
      );
      const bySeq = new Map(existing.map((e) => [Number(e.seq), e.event_id]));
      for (const r of skipped) {
        const stored = bySeq.get(r.seq);
        if (stored === r.event_id) continue;
        conflicts += 1;
        console.error(
          stored
            ? "[automat] händelse med samma seq men annat id"
            : "[automat] händelse med samma id på en annan seq",
          {
            device: scope.deviceId,
            seq: r.seq,
          },
        );
        await tx.execute(
          sql`insert into public.kiosk_actions (organization_id, machine_id, kind, request,
                idempotency_key, status, error)
              values (${scope.orgId}::uuid, ${scope.machineId}::uuid, 'event_conflict',
                ${JSON.stringify({ deviceId: scope.deviceId, seq: r.seq, eventId: r.event_id, storedEventId: stored ?? null })}::jsonb,
                ${`event_conflict:${scope.deviceId}:${r.seq}:${r.event_id}`}, 'failed',
                ${stored ? "Samma seq med ett annat event_id." : "Samma event_id på en annan seq."})
              on conflict (organization_id, idempotency_key) do nothing`,
        );
        if (!stored) {
          // Samma event_id på en annan seq: ingen rad har den här seq. En platshållare (fault,
          // redan projicerad) fyller hålet, annars skulle ackedSeq aldrig passera den och
          // automaten skicka om samma händelse för alltid.
          await tx.execute(
            sql`insert into public.kiosk_events (organization_id, device_id, machine_id, seq, event_id,
                  kind, occurred_at, payload, clock_shift_ms, projected_at, projection_error)
                values (${scope.orgId}::uuid, ${scope.deviceId}::uuid, ${scope.machineId}::uuid,
                  ${r.seq}, gen_random_uuid(), 'fault', ${r.occurred_at}::timestamptz,
                  ${JSON.stringify({ duplicateOf: r.event_id, kind: r.kind })}::jsonb, ${shift},
                  now(), 'Samma event_id som en tidigare händelse: hoppas över.')
                on conflict do nothing`,
          );
        }
      }
    }
    const [device] = await q<{ last_seq: string | number }>(
      tx,
      sql`select last_seq from public.kiosk_devices
          where organization_id = ${scope.orgId}::uuid and id = ${scope.deviceId}::uuid`,
    );
    const lastSeq = Number(device?.last_seq ?? 0);
    const after = await q<{ seq: string | number }>(
      tx,
      sql`select seq from public.kiosk_events
          where organization_id = ${scope.orgId}::uuid and device_id = ${scope.deviceId}::uuid
            and seq > ${lastSeq}
          order by seq
          limit 100000`,
    );
    const acked = contiguousSeq(
      lastSeq,
      after.map((r) => Number(r.seq)),
    );
    if (acked !== lastSeq) {
      await tx.execute(
        sql`update public.kiosk_devices set last_seq = ${acked}
            where organization_id = ${scope.orgId}::uuid and id = ${scope.deviceId}::uuid`,
      );
    }
    return { ackedSeq: acked, inserted: insertedSeqs.size, conflicts };
  });
}

// ---------------------------------------------------------------------------
// Projektionen
// ---------------------------------------------------------------------------

export { ProjectionError };

const slotCode = z.string().regex(/^[A-Z][0-9]{1,2}$/, "Ogiltigt fack.");
const units = z.number().int().min(0).max(999);

const countPayload = z.object({ slot: slotCode, quantity: units });
const deltaPayload = z.object({
  slot: slotCode,
  n: units,
  quantityAfter: units.nullable().optional(),
  reason: z.string().max(200).nullable().optional(),
});
const stopPayload = z.object({
  slot: slotCode.optional(),
  reason: z.string().max(200).nullable().optional(),
});
const bootSlot = z.object({
  code: slotCode,
  motorAddr: z.number().int().min(0).max(255),
  motorSlot: z.number().int().min(0).max(255),
  name: z.string().max(80).nullable().optional(),
  priceOre: z.number().int().min(0).max(9_999_900).nullable().optional(),
  capacity: z.number().int().min(1).max(999).nullable().optional(),
  category: z.enum(["booster", "box", "graded"]).nullable().optional(),
  hidden: z.boolean().optional(),
  isPopular: z.boolean().optional(),
  isNew: z.boolean().optional(),
});
const bootPayload = z.object({ planogram: z.array(bootSlot).max(200).optional() });
/** Köp: fackens antal efter köpet (orderna: ./orders.ts). */
const orderPayload = z.object({
  quantityAfter: z.record(z.string(), units).optional(),
});

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown): T {
  const r = schema.safeParse(payload);
  if (!r.success) throw new ProjectionError(r.error.issues[0]?.message ?? "Ogiltig händelse.");
  return r.data;
}

interface StoredEvent {
  readonly id: string;
  readonly seq: number;
  readonly kind: EventKind;
  readonly occurredAt: Date;
  /** Hur mycket occurredAt flyttades (automatens klocka). */
  readonly clockShiftMs: number;
  /** När servern tog emot händelsen. */
  readonly receivedAt?: Date;
  readonly payload: Record<string, unknown>;
}

async function slotIdOf(tx: Executor, scope: DeviceScope, code: string): Promise<string> {
  const [row] = await q<{ id: string }>(
    tx,
    sql`select id::text as id from public.kiosk_slots
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
          and slot_code = ${code} and archived_at is null`,
  );
  if (!row) throw new ProjectionError(`Okänt fack ${code}.`);
  return row.id;
}

/** Fackets sparade antal (null: okänt). */
async function slotQuantity(
  tx: Executor,
  scope: DeviceScope,
  slotId: string,
): Promise<number | null> {
  const [row] = await q<{ quantity: number | null }>(
    tx,
    sql`select quantity from public.kiosk_slots
        where organization_id = ${scope.orgId}::uuid and id = ${slotId}::uuid`,
  );
  return row?.quantity === null || row?.quantity === undefined ? null : Number(row.quantity);
}

/**
 * Automatens antal i facket (bara om händelsen inte är äldre än det sparade antalet). Ett
 * uttryck som blir null (en ändring av ett okänt antal) lämnar antalet okänt.
 */
async function setQuantity(
  tx: Executor,
  scope: DeviceScope,
  slotId: string,
  quantity: ReturnType<typeof sql>,
  at: Date,
  status: ReturnType<typeof sql>,
  reason: ReturnType<typeof sql>,
): Promise<void> {
  await tx.execute(
    sql`update public.kiosk_slots
        set quantity = case when (${quantity}) is null then null
                            else least(999, greatest(0, ${quantity})) end,
            quantity_at = ${at.toISOString()}::timestamptz,
            count_status = ${status}, count_reason = ${reason}
        where organization_id = ${scope.orgId}::uuid and id = ${slotId}::uuid
          and (quantity_at is null or quantity_at <= ${at.toISOString()}::timestamptz)`,
  );
}

/** Automatens första planogram, om automaten inte har några fack (inte ens arkiverade). */
async function importBootPlanogram(
  tx: Executor,
  scope: DeviceScope,
  planogram: z.infer<typeof bootSlot>[],
): Promise<void> {
  if (planogram.length === 0) return;
  const [has] = await q<{ n: number }>(
    tx,
    sql`select count(*)::int as n from public.kiosk_slots
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid`,
  );
  if ((has?.n ?? 0) > 0) return;
  const codes = new Set<string>();
  const motors = new Set<string>();
  for (const s of planogram) {
    if (codes.has(s.code)) throw new ProjectionError(`Facket ${s.code} finns två gånger.`);
    const motor = `${s.motorAddr}:${s.motorSlot}`;
    if (motors.has(motor)) throw new ProjectionError(`Motorn ${motor} finns två gånger.`);
    codes.add(s.code);
    motors.add(motor);
  }
  const rows = planogram.map((s) => ({
    slot_code: s.code,
    motor_addr: s.motorAddr,
    motor_slot: s.motorSlot,
    display_name: s.name?.trim() || null,
    capacity: s.capacity ?? null,
    category: s.category ?? null,
    hidden: s.hidden ?? false,
    is_popular: s.isPopular ?? false,
    is_new: s.isNew ?? false,
    price_ore: s.priceOre ?? null,
  }));
  await tx.execute(
    sql`with r as (
          select * from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
            as r(slot_code text, motor_addr int, motor_slot int, display_name text, capacity int,
                 category text, hidden boolean, is_popular boolean, is_new boolean, price_ore bigint)
        ), ins as (
          insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr,
            motor_slot, display_name, capacity, category, hidden, is_popular, is_new)
          select ${scope.orgId}::uuid, ${scope.machineId}::uuid, r.slot_code, r.motor_addr,
                 r.motor_slot, r.display_name, r.capacity, r.category, r.hidden, r.is_popular,
                 r.is_new
          from r
          returning id, slot_code
        )
        insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore)
        select ${scope.orgId}::uuid, ${scope.machineId}::uuid, ins.id, r.price_ore
        from ins join r on r.slot_code = ins.slot_code
        where r.price_ore is not null`,
  );
}

/**
 * En händelse → facken och (räkning, påfyllning, svinn) lagret. Svarar en notering för
 * projection_error (t.ex. en sen uppladdning till en stängd månad), eller null. Kastar
 * ProjectionError (eller ett databasfel).
 */
export async function projectEvent(
  tx: Executor,
  scope: DeviceScope,
  e: StoredEvent,
  now: Date = new Date(),
): Promise<string | null> {
  switch (e.kind) {
    case "count": {
      const p = parsePayload(countPayload, e.payload);
      const slotId = await slotIdOf(tx, scope, p.slot);
      const before = await slotQuantity(tx, scope, slotId);
      await setQuantity(
        tx,
        scope,
        slotId,
        sql`${p.quantity}::int`,
        e.occurredAt,
        sql`'raknat'`,
        sql`'manuell'`,
      );
      const r = await writeKioskStock(
        tx,
        {
          orgId: scope.orgId,
          machineId: scope.machineId,
          slotId,
          kind: "count",
          n: 0,
          at: e.occurredAt,
          performedBy: null,
          slotBefore: before,
        },
        now,
      );
      return r.note;
    }
    case "refill":
    case "waste": {
      const p = parsePayload(deltaPayload, e.payload);
      const slotId = await slotIdOf(tx, scope, p.slot);
      const before = await slotQuantity(tx, scope, slotId);
      // Utan quantityAfter: ändringen av det sparade antalet; ett okänt antal förblir okänt
      // (annars skulle facket få antalet n och titelns summa sänka saldot fel).
      const quantity =
        p.quantityAfter !== null && p.quantityAfter !== undefined
          ? sql`${p.quantityAfter}::int`
          : e.kind === "refill"
            ? sql`quantity + ${p.n}::int`
            : sql`quantity - ${p.n}::int`;
      await setQuantity(
        tx,
        scope,
        slotId,
        quantity,
        e.occurredAt,
        sql`coalesce(count_status, 'uppskattat')`,
        sql`count_reason`,
      );
      const r = await writeKioskStock(
        tx,
        {
          orgId: scope.orgId,
          machineId: scope.machineId,
          slotId,
          kind: e.kind,
          n: p.n,
          at: e.occurredAt,
          performedBy: null,
          reason: p.reason ?? null,
          netAppRefills: e.kind === "refill",
          slotBefore: before,
        },
        now,
      );
      if (r.netted > 0 && r.titleId) {
        // Kvittningen sparas, så att samma påfyllning i appen inte kvittas en gång till.
        await tx.execute(
          sql`update public.kiosk_events
              set stock_title_id = ${r.titleId}::uuid, app_refill_netted = ${r.netted}
              where organization_id = ${scope.orgId}::uuid and id = ${e.id}::uuid`,
        );
      }
      return r.note;
    }
    case "slot_stop":
    case "slot_start": {
      const p = parsePayload(stopPayload, e.payload);
      if (!p.slot) throw new ProjectionError("Facket saknas.");
      const slotId = await slotIdOf(tx, scope, p.slot);
      await tx.execute(
        e.kind === "slot_stop"
          ? sql`update public.kiosk_slots
                set stopped_at = coalesce(stopped_at, ${e.occurredAt.toISOString()}::timestamptz),
                    stopped_reason = coalesce(${p.reason ?? null}, stopped_reason, 'Stoppat på automaten')
                where organization_id = ${scope.orgId}::uuid and id = ${slotId}::uuid`
          : sql`update public.kiosk_slots set stopped_at = null, stopped_reason = null
                where organization_id = ${scope.orgId}::uuid and id = ${slotId}::uuid`,
      );
      return null;
    }
    case "machine_stop":
    case "machine_start": {
      const p = parsePayload(stopPayload, e.payload);
      const stop = e.kind === "machine_stop";
      await tx.execute(
        sql`insert into public.kiosk_machine_controls (organization_id, machine_id, stopped_at, stopped_reason)
            values (${scope.orgId}::uuid, ${scope.machineId}::uuid,
              ${stop ? e.occurredAt.toISOString() : null}::timestamptz,
              ${stop ? (p.reason ?? "Stoppad på automaten") : null})
            on conflict (organization_id, machine_id) do update
              set stopped_at = case when ${stop} then coalesce(kiosk_machine_controls.stopped_at, excluded.stopped_at) else null end,
                  stopped_reason = case when ${stop} then coalesce(${p.reason ?? null}, kiosk_machine_controls.stopped_reason, excluded.stopped_reason) else null end`,
      );
      return null;
    }
    case "boot": {
      const p = parsePayload(bootPayload, e.payload);
      await importBootPlanogram(tx, scope, p.planogram ?? []);
      return null;
    }
    case "order":
      // Fackens antal efter köpet (quantityAfter) är redan sparat i en egen savepoint
      // (applyOrderQuantities), så att de finns kvar även när köpet inte går att räkna in.
      return (await projectOrderEvent(tx, scope, e, now)).note;
    case "review_local":
      return projectReviewLocal(tx, scope, e, now);
    case "price_changed":
      return projectPriceChanged(tx, scope, e);
    case "product_changed":
      return projectProductChanged(tx, scope, e);
    case "ota_downloaded":
    case "ota_installing":
    case "ota_installed":
    case "ota_rolled_back":
    case "ota_failed":
      return projectOtaEvent(tx, scope, e);
    default:
      // fault, command_result: sparade som rådata.
      return null;
  }
}

/**
 * Fackens antal efter köpet (quantityAfter) sparas alltid, så att kommandonas jämförelse och
 * titelns summa utgår från automatens antal och inte från antalet före köpen. Körs i en egen
 * savepoint före köpets projektion: misslyckas köpet (parkeras, försöks igen) finns antalen
 * kvar. Att köra den igen är ofarligt (quantity_at skriver aldrig över ett nyare antal).
 */
async function applyOrderQuantities(
  tx: Executor,
  scope: DeviceScope,
  e: StoredEvent,
  now: Date,
): Promise<void> {
  const p = orderPayload.safeParse(e.payload);
  const after = p.success ? (p.data.quantityAfter ?? {}) : {};
  let changed = 0;
  for (const [code, n] of Object.entries(after).slice(0, 200)) {
    if (!/^[A-Z][0-9]{1,2}$/.test(code)) continue;
    const [slot] = await q<{ id: string }>(
      tx,
      sql`select id::text as id from public.kiosk_slots
          where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
            and slot_code = ${code} and archived_at is null`,
    );
    if (!slot) continue;
    await setQuantity(
      tx,
      scope,
      slot.id,
      sql`${n}::int`,
      e.occurredAt,
      sql`coalesce(count_status, 'uppskattat')`,
      sql`count_reason`,
    );
    changed += 1;
  }
  if (changed > 0) await refreshKioskFill(tx, scope.orgId, scope.machineId, now);
}

function messageOf(error: unknown): string {
  if (error instanceof ProjectionError) return error.message.slice(0, 300);
  const safe = safeErrorForLog(error);
  return `${safe.code ? `${safe.code}: ` : ""}${safe.message}`.slice(0, 300);
}

/** Varför enhetens händelser inte får räknas in, eller null. */
async function projectionBlocked(tx: Executor, scope: DeviceScope): Promise<string | null> {
  const [d] = await q<{
    revoked: boolean;
    org_blocked: boolean;
    machine_archived: boolean;
    other_machine: boolean;
  }>(
    tx,
    sql`select d.revoked_at is not null as revoked,
               (o.archived_at is not null or o.is_demo) as org_blocked,
               m.archived_at is not null as machine_archived,
               d.machine_id <> ${scope.machineId}::uuid as other_machine
        from public.kiosk_devices d
        join public.organizations o on o.id = d.organization_id
        join public.machines m on m.organization_id = d.organization_id and m.id = d.machine_id
        where d.organization_id = ${scope.orgId}::uuid and d.id = ${scope.deviceId}::uuid`,
  );
  if (!d) return "Enheten finns inte.";
  if (d.revoked) return "Enheten är spärrad: händelsen räknas inte in.";
  if (d.other_machine) return "Enheten hör till en annan automat.";
  if (d.org_blocked) return "Organisationen kan inte ta emot händelser från automaten.";
  if (d.machine_archived) return "Automaten är arkiverad: händelsen räknas inte in.";
  return null;
}

/**
 * Steg 2: projicera enhetens väntande händelser (högst `limit`), i seq-ordning och bara upp
 * till last_seq (den obrutna följden). En förgiftad händelse (ProjectionError) parkeras och
 * följande räknas in; vid ett annat fel stannar den (nästa anrop eller cron fortsätter).
 */
export async function projectDeviceEvents(
  db: Db,
  scope: DeviceScope,
  opts: { limit?: number; now?: () => Date } = {},
): Promise<{
  projected: number;
  /** Händelser som inte gick att räkna in (förgiftade parkeras direkt). */
  parked: { seq: number; error: string }[];
  failed: { seq: number; error: string } | null;
}> {
  const limit = opts.limit ?? 500;
  const parked: { seq: number; error: string }[] = [];
  const now = opts.now ?? (() => new Date());
  let projected = 0;
  for (let i = 0; i < limit; i += 1) {
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(deviceLock(scope.deviceId));
      // En spärrad enhet (eller en arkiverad automat/organisation, eller demo) räknas aldrig in,
      // inte ens det den skickade före spärren: dess väntande händelser parkeras med en notering.
      const blocked = await projectionBlocked(tx, scope);
      if (blocked) {
        const rows = await q<{ seq: string | number }>(
          tx,
          sql`update public.kiosk_events
              set projection_error = ${blocked}, projection_attempts = ${MAX_PROJECTION_ATTEMPTS}
              where organization_id = ${scope.orgId}::uuid and device_id = ${scope.deviceId}::uuid
                and projected_at is null and projection_attempts < ${MAX_PROJECTION_ATTEMPTS}
              returning seq`,
        );
        for (const r of rows) parked.push({ seq: Number(r.seq), error: blocked });
        return { done: true as const };
      }
      const [row] = await q<Row>(
        tx,
        sql`select e.id::text as id, e.seq, e.kind, e.occurred_at, e.received_at, e.payload, e.clock_shift_ms
            from public.kiosk_events e
            join public.kiosk_devices d on d.organization_id = e.organization_id and d.id = e.device_id
            where e.organization_id = ${scope.orgId}::uuid and e.device_id = ${scope.deviceId}::uuid
              and e.projected_at is null and e.projection_attempts < ${MAX_PROJECTION_ATTEMPTS}
              and e.seq <= d.last_seq
            order by e.seq
            limit 1`,
      );
      if (!row) return { done: true as const };
      const event: StoredEvent = {
        id: String(row.id),
        seq: Number(row.seq),
        kind: row.kind as EventKind,
        occurredAt:
          row.occurred_at instanceof Date ? row.occurred_at : new Date(String(row.occurred_at)),
        clockShiftMs: Number(row.clock_shift_ms ?? 0),
        receivedAt:
          row.received_at instanceof Date
            ? row.received_at
            : row.received_at
              ? new Date(String(row.received_at))
              : undefined,
        payload: (row.payload ?? {}) as Record<string, unknown>,
      };
      if (event.kind === "order") {
        try {
          await tx.transaction((sp) => applyOrderQuantities(sp, scope, event, now()));
        } catch (error) {
          // Antalen är en bonus till köpet; nästa räkning eller köp rättar dem.
          console.error("[automat] fackens antal efter köpet", safeErrorForLog(error));
        }
      }
      try {
        const note = await tx.transaction((sp) => projectEvent(sp, scope, event, now()));
        await tx.execute(
          sql`update public.kiosk_events
              set projected_at = ${now().toISOString()}::timestamptz, projection_error = ${note}
              where organization_id = ${scope.orgId}::uuid and id = ${event.id}::uuid`,
        );
        return { done: false as const, ok: true as const };
      } catch (error) {
        const message = messageOf(error);
        // En förgiftad händelse (okänt fack, fel innehåll) blir aldrig rätt: parkeras direkt så
        // att senare händelser räknas in. Andra fel (databasen) prövas igen, högst fem gånger.
        const poisoned = error instanceof ProjectionError;
        await tx.execute(
          sql`update public.kiosk_events
              set projection_error = ${message},
                  projection_attempts = ${
                    poisoned ? sql`${MAX_PROJECTION_ATTEMPTS}` : sql`projection_attempts + 1`
                  }
              where organization_id = ${scope.orgId}::uuid and id = ${event.id}::uuid`,
        );
        return {
          done: false as const,
          ok: false as const,
          poisoned,
          seq: event.seq,
          error: message,
        };
      }
    });
    if (outcome.done) break;
    if (!outcome.ok) {
      parked.push({ seq: outcome.seq, error: outcome.error });
      if (outcome.poisoned) continue;
      return { projected, parked, failed: { seq: outcome.seq, error: outcome.error } };
    }
    projected += 1;
  }
  return { projected, parked, failed: null };
}

/**
 * Cron (kiosk-project): enheter med händelser som väntar på projektion (inte parkerade).
 * Ett fel för en enhet stoppar inte de andra. Spärrade enheter (och arkiverade automater)
 * tas med: projectDeviceEvents parkerar deras händelser utan att räkna in dem.
 */
export async function projectPendingKioskEvents(
  db: Db,
  opts: { deadlineAt?: number } = {},
): Promise<{ devices: number; projected: number; failed: number }> {
  const devices = await q<{ org_id: string; device_id: string; machine_id: string }>(
    db,
    sql`select distinct e.organization_id::text as org_id, e.device_id::text as device_id,
               d.machine_id::text as machine_id
        from public.kiosk_events e
        join public.kiosk_devices d on d.organization_id = e.organization_id and d.id = e.device_id
        where e.projected_at is null and e.projection_attempts < ${MAX_PROJECTION_ATTEMPTS}
          and e.seq <= d.last_seq
        limit 200`,
  );
  let projected = 0;
  let failed = 0;
  for (const d of devices) {
    if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) break;
    try {
      const r = await projectDeviceEvents(db, {
        orgId: d.org_id,
        deviceId: d.device_id,
        machineId: d.machine_id,
      });
      projected += r.projected;
      if (r.failed) failed += 1;
    } catch (error) {
      failed += 1;
      console.error("[automat] projektionen", safeErrorForLog(error));
    }
  }
  return { devices: devices.length, projected, failed };
}
