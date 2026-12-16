/**
 * Lagret för en automat med Egen app (steg 2). Automaten är sanningen för antalet per fack;
 * här blir automatens typade händelser och de kvitterade kommandona lagerhändelser, samma
 * form som för Awish och Vndy:
 *
 * - Automatens titel räknas (stock_events 'count', source 'kiosk'): summan av titelns levande
 *   fack (kiosk_slots.quantity). Skrivs när summan skiljer sig från saldot eller titeln aldrig
 *   har inventerats i automaten. Ett fack med titeln men utan känt antal: ingen räkning (den
 *   skulle sänka saldot fel).
 * - Påfyllning ('refill' n): räkningen ovan, och n pack ur vårt lager (adjustment −n, source
 *   'kiosk') från kommandots lager eller automatens "Fylls på från" (private.refill_source_for),
 *   noteringen "Automat-påfyllning <kod> <plats>". En påfyllning i appen (register_refill) som
 *   gjorts inom två timmar före kvittas, så att samma pack inte dras två gånger; åt andra hållet
 *   kvittar register_refill (20270110000200).
 * - Svinn ('waste' n): stock_events 'waste' −n (source 'kiosk') och sedan räkningen.
 * - Inventering ('count'): bara räkningen.
 * - Köp blir aldrig lagerhändelser här (steg 3: orderna och t50_sale_event).
 *
 * En händelse i en stängd månad sparas nu (occurred_at = nu) med noteringen "Sen uppladdning,
 * hände <datum>"; svaret säger det så att projektionen kan spara det.
 *
 * Efter varje ändring skrivs stock_locations.awish_fill och awish_synced_at (pack, kapacitet,
 * fack och tomma fack per titel) så att Lager och Fyll på vet att saldot i automaten är läst.
 * Inga slot_nos (de är Vndys facknummer); fackkoderna står i slot_codes.
 *
 * Körs som databasens ägare (freshServiceDb) för just organisationen och automaten som
 * anroparen fått från enhetens rad eller ett kontrollerat kommando.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { kioskRefillNote, KIOSK_REFILL_NOTE_PREFIX } from "@/server/awish/refill-deduction";
import { machineLocation } from "@/server/vndy/stock";

type Row = Record<string, unknown>;
type Executor = Db | Tx;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export interface KioskStockInput {
  readonly orgId: string;
  readonly machineId: string;
  readonly slotId: string;
  readonly kind: "refill" | "count" | "waste";
  /** refill/waste: antal pack (> 0). count: ignoreras (facket har redan automatens antal). */
  readonly n: number;
  /** När det hände (automatens tid, redan rättad för klockan). */
  readonly at: Date;
  /** Medlemmen som skapade kommandot; null för något som gjordes i automaten. */
  readonly performedBy: string | null;
  /** Lagret packen tas ur (kommandot), annars automatens "Fylls på från". */
  readonly fromLocationId?: string | null;
  /** Svinnets orsak. */
  readonly reason?: string | null;
  /** Kvitta mot påfyllningar i appen (bara för det som gjordes i automaten). */
  readonly netAppRefills?: boolean;
}

export interface KioskStockResult {
  /** Första lagerhändelsen som skrevs (för kiosk_stock_commands.stock_event_id), eller null. */
  readonly eventId: string | null;
  /** Notering för projektionen ("Sen uppladdning …", "Facket har ingen titel."), eller null. */
  readonly note: string | null;
}

const isoDay = (d: Date | string): string =>
  (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** Tiden att spara: nu om dagen ligger i en stängd månad (och noteringen om det). */
async function clampedAt(
  tx: Executor,
  orgId: string,
  at: Date,
  now: Date,
): Promise<{ at: Date; late: string | null }> {
  const [row] = await q<{ closed: boolean; day: string | Date }>(
    tx,
    sql`select private.is_closed_day(o.id, (${at.toISOString()}::timestamptz at time zone o.timezone)::date) as closed,
               (${at.toISOString()}::timestamptz at time zone o.timezone)::date as day
        from public.organizations o where o.id = ${orgId}::uuid`,
  );
  if (!row?.closed) return { at, late: null };
  return { at: now, late: `Sen uppladdning, hände ${isoDay(row.day)}` };
}

/** Titelns antal i automaten: summan av de levande facken, eller null om något antal saknas. */
async function titleUnits(
  tx: Executor,
  orgId: string,
  machineId: string,
  titleId: string,
): Promise<number | null> {
  const [row] = await q<{ units: number | null; unknown: number }>(
    tx,
    sql`select coalesce(sum(quantity), 0)::int as units,
               count(*) filter (where quantity is null)::int as unknown
        from public.kiosk_slots
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          and title_id = ${titleId}::uuid and archived_at is null`,
  );
  if (!row || Number(row.unknown) > 0) return null;
  return Number(row.units);
}

async function performer(tx: Executor, orgId: string, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [m] = await q<{ ok: number }>(
    tx,
    sql`select 1 as ok from public.memberships
        where organization_id = ${orgId}::uuid and user_id = ${userId}::uuid`,
  );
  // Den som skapade kommandot har lämnat organisationen: händelsen sparas utan utförare.
  return m ? userId : null;
}

/** Påfyllningar i appen (register_refill) för titeln som ännu inte kvittats mot automaten. */
async function unclaimedAppRefills(
  tx: Executor,
  orgId: string,
  locationId: string,
  titleId: string,
  machineCode: string,
  at: Date,
): Promise<number> {
  const prefix = `${KIOSK_REFILL_NOTE_PREFIX}${machineCode}`;
  const [row] = await q<{ app: number; claimed: number }>(
    tx,
    sql`select
          coalesce((select sum(e.quantity) from public.stock_events e
                    where e.organization_id = ${orgId}::uuid and e.location_id = ${locationId}::uuid
                      and e.title_id = ${titleId}::uuid and e.kind = 'refill' and e.source is null
                      and e.occurred_at between ${at.toISOString()}::timestamptz - interval '2 hours'
                                            and ${at.toISOString()}::timestamptz + interval '30 minutes'), 0)::int as app,
          coalesce((select sum(-e.quantity) from public.stock_events e
                    join public.stock_locations w on w.organization_id = e.organization_id and w.id = e.location_id
                    where e.organization_id = ${orgId}::uuid and w.kind = 'warehouse'
                      and e.title_id = ${titleId}::uuid and e.kind = 'adjustment' and e.source = 'kiosk'
                      and (e.note = ${prefix} or left(e.note, ${prefix.length + 1}) = ${`${prefix} `})
                      and e.occurred_at between ${at.toISOString()}::timestamptz - interval '2 hours 30 minutes'
                                            and ${at.toISOString()}::timestamptz + interval '30 minutes'), 0)::int as claimed`,
  );
  return Math.max(0, Number(row?.app ?? 0) - Number(row?.claimed ?? 0));
}

/**
 * Skriver lagerhändelserna för en typad ändring i ett fack (facket har redan automatens antal).
 * Kör i anroparens transaktion.
 */
export async function writeKioskStock(
  tx: Executor,
  input: KioskStockInput,
  now: Date = new Date(),
): Promise<KioskStockResult> {
  const [slot] = await q<{ title_id: string | null; code: string; place: string }>(
    tx,
    sql`select s.title_id::text as title_id, m.code,
               coalesce((
                 select st.name from public.machine_placements p
                 join public.stores st on st.organization_id = p.organization_id and st.id = p.store_id
                 where p.organization_id = m.organization_id and p.machine_id = m.id
                   and p.valid_from <= (now() at time zone o.timezone)::date
                   and (p.valid_to is null or p.valid_to >= (now() at time zone o.timezone)::date)
                 order by p.valid_from desc limit 1
               ), m.name) as place
        from public.kiosk_slots s
        join public.machines m on m.organization_id = s.organization_id and m.id = s.machine_id
        join public.organizations o on o.id = s.organization_id
        where s.organization_id = ${input.orgId}::uuid and s.id = ${input.slotId}::uuid
          and s.machine_id = ${input.machineId}::uuid`,
  );
  if (!slot) return { eventId: null, note: "Facket finns inte." };
  if (!slot.title_id) {
    await refreshKioskFill(tx, input.orgId, input.machineId, now);
    return { eventId: null, note: "Facket har ingen titel: inget saldo ändrat." };
  }
  const titleId = slot.title_id;
  const { at, late } = await clampedAt(tx, input.orgId, input.at, now);
  const locationId = await machineLocation(tx as Tx, input.orgId, input.machineId);
  // Samma lås som register_refill och synkarna (titelns alla egna lager).
  await tx.execute(sql`select private.lock_own_stock(${input.orgId}::uuid, ${titleId}::uuid)`);
  const by = await performer(tx, input.orgId, input.performedBy);
  let firstEvent: string | null = null;
  const remember = (rows: { id: string }[]) => {
    if (!firstEvent && rows[0]) firstEvent = rows[0].id;
  };

  if (input.kind === "waste" && input.n > 0) {
    remember(
      await q<{ id: string }>(
        tx,
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source, note)
            values (${input.orgId}::uuid, ${locationId}::uuid, ${titleId}::uuid, 'waste', ${-input.n},
                    ${at.toISOString()}::timestamptz, ${by}::uuid, 'kiosk',
                    ${[input.reason?.trim() || "Svinn i automaten", late].filter(Boolean).join(" · ").slice(0, 500)})
            returning id::text as id`,
      ),
    );
  }

  // Titelns räkning (automaten är sanningen).
  const units = await titleUnits(tx, input.orgId, input.machineId, titleId);
  let countNote: string | null = null;
  if (units === null) {
    countNote = "Ett fack med titeln saknar antal: ingen inventering.";
  } else {
    const [level] = await q<{ quantity: number; counted: boolean }>(
      tx,
      sql`select quantity, (last_counted_at is not null) as counted from public.stock_levels
          where organization_id = ${input.orgId}::uuid and location_id = ${locationId}::uuid
            and title_id = ${titleId}::uuid`,
    );
    if (!level || !level.counted || Number(level.quantity) !== units) {
      remember(
        await q<{ id: string }>(
          tx,
          sql`insert into public.stock_events
                (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source, note)
              values (${input.orgId}::uuid, ${locationId}::uuid, ${titleId}::uuid, 'count', ${units},
                      ${at.toISOString()}::timestamptz, ${by}::uuid, 'kiosk', ${late})
              returning id::text as id`,
        ),
      );
    }
  }

  if (input.kind === "refill" && input.n > 0) {
    const source =
      input.fromLocationId ??
      (
        await q<{ id: string | null }>(
          tx,
          sql`select private.refill_source_for(${input.orgId}::uuid, ${input.machineId}::uuid)::text as id`,
        )
      )[0]?.id ??
      null;
    const netted = input.netAppRefills
      ? Math.min(input.n, await unclaimedAppRefills(tx, input.orgId, locationId, titleId, slot.code, at))
      : 0;
    const take = input.n - netted;
    if (source && take > 0) {
      const rows = await q<{ id: string }>(
        tx,
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source, note)
            select ${input.orgId}::uuid, l.id, ${titleId}::uuid, 'adjustment', ${-take},
                   ${at.toISOString()}::timestamptz, ${by}::uuid, 'kiosk',
                   ${[kioskRefillNote(slot.code, slot.place), late].filter(Boolean).join(" · ").slice(0, 500)}
            from public.stock_locations l
            where l.organization_id = ${input.orgId}::uuid and l.id = ${source}::uuid
              and l.kind = 'warehouse'
            returning id::text as id`,
      );
      remember(rows);
    }
  }

  await refreshKioskFill(tx, input.orgId, input.machineId, now);
  return { eventId: firstEvent, note: [late, countNote].filter(Boolean).join(" · ") || null };
}

/**
 * Lager och Fyll på: automatens fack per titel i stock_locations.awish_fill (samma form som
 * Awish: title_id, units, capacity, channels, empty) och awish_synced_at. Kapaciteten är
 * summan över titelns fack, 0 (okänd) om något fack saknar kapacitet.
 */
export async function refreshKioskFill(
  tx: Executor,
  orgId: string,
  machineId: string,
  at: Date,
): Promise<void> {
  const rows = await q<{
    title_id: string;
    units: number;
    capacity: number;
    channels: number;
    empty: number;
    slot_codes: string[];
    empty_slot_codes: string[];
  }>(
    tx,
    sql`select title_id::text as title_id,
               coalesce(sum(quantity), 0)::int as units,
               case when bool_and(capacity is not null) then coalesce(sum(capacity), 0) else 0 end::int as capacity,
               count(*)::int as channels,
               count(*) filter (where quantity = 0)::int as empty,
               array_agg(slot_code order by slot_code) as slot_codes,
               coalesce(array_agg(slot_code order by slot_code) filter (where quantity = 0), '{}') as empty_slot_codes
        from public.kiosk_slots
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          and archived_at is null and title_id is not null
        group by title_id
        order by title_id
        limit 500`,
  );
  const locationId = await machineLocation(tx as Tx, orgId, machineId);
  const fill = rows.map((r) => ({
    title_id: r.title_id,
    units: Number(r.units),
    capacity: Number(r.capacity),
    channels: Number(r.channels),
    empty: Number(r.empty),
    slot_codes: r.slot_codes,
    empty_slot_codes: r.empty_slot_codes,
  }));
  await tx.execute(
    sql`update public.stock_locations
        set awish_synced_at = ${at.toISOString()}::timestamptz, awish_fill = ${JSON.stringify(fill)}::jsonb
        where organization_id = ${orgId}::uuid and id = ${locationId}::uuid`,
  );
}
