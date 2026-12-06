/**
 * Saldot i en Vndy-automat (facken från Vndy), som Awishs saldo (src/server/awish/stock.ts)
 * men enklare, eftersom Vndy har riktiga köp för varje pack som lämnas ut:
 *
 * - Facken sparas i vndy_lanes (vara, antal, pris) vid varje läsning.
 * - Varan → titel via vndy_products (./import.ts). Fack med en vara utan titel räknas inte.
 * - Per titel skrivs en inventering (stock_events kind 'count', source 'vndy') när Vndys antal
 *   skiljer sig från saldot, eller när titeln aldrig har inventerats i automaten.
 * - Ingen påhittad påfyllning: är Vndy högre än saldot (någon fyllde på utan att registrera
 *   det i appen) blir det bara en inventering. Inget dras ur vårt lager (till skillnad från
 *   Awish-påfyllningen). Ökningen räknas i sammanfattningen.
 * - Inga "saknade köp" från saldot: köpen kommer från Vndy (./import.ts läses före facken), så
 *   en minskning förklaras av köpen. Det som återstår blir en vanlig inventering.
 * - Ändrat i appen men inte framme i Vndy (påfyllning, inventering, svinn efter senaste
 *   lyckade sändningen, de senaste 24 timmarna): titeln inventeras inte, så att påfyllningen
 *   inte försvinner innan sändningen gått fram (./push.ts försöker igen). Gick en sändning
 *   fram efter att läsningen började skrivs inget alls (läsningen är äldre än sändningen).
 * - En titel med saldo i automaten som inget fack har inventeras till 0, men bara när varje
 *   fack med pack har en titel (annars kan packen stå i ett fack utan titel).
 * - stock_locations.awish_synced_at och awish_fill (pack per titel, fack och tomma fack;
 *   kapaciteten är okänd i Vndy, 0) sätts som för Awish, så att Lager och Fyll på vet att
 *   saldot i automaten är läst. Priset per titel går till machine_sale_prices (målandelen).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { commonSalePrice } from "@/domain";
import { writeMachineSalePrices } from "@/server/purchasing/customer-target";

import type { VndySlot } from "./client";
import { ensureVndyProducts, lockVndySource, productsInSlots, type VndySourceRef } from "./import";
import { query } from "./source";

/** Hur länge en ändring i appen hålls kvar mot Vndys antal medan sändningen väntar. */
export const VNDY_HOLD_MS = 24 * 3_600_000;

export interface VndyStockResult {
  /** Nya inventeringar. */
  readonly counts: number;
  /** Titlar som inte inventerades: ändrade i appen, inte framme i Vndy än. */
  readonly heldBack: number;
  /** Fack med pack vars vara saknar titel. */
  readonly unmappedSlots: number;
  /** Pack som Vndy visade utöver saldot (påfyllt utan registrering i appen). */
  readonly increases: number;
  /** Läsningen var äldre än en sändning till Vndy: inget skrevs. */
  readonly stale: boolean;
}

/** Facken i vndy_lanes (ersätter förra läsningen för automaten). */
export async function saveVndyLanes(
  tx: Tx,
  input: {
    org: string;
    sourceId: string;
    sourceMachineId: string;
    slots: readonly VndySlot[];
    at: Date;
  },
): Promise<void> {
  const { org, sourceId, sourceMachineId } = input;
  const payload = input.slots.map((s) => ({
    slot_no: s.slotNo,
    product_id: s.productId,
    name: s.name,
    quantity: s.quantity,
    price_ore: s.priceOre,
    hidden: s.hidden,
    available: s.available,
  }));
  await tx.execute(
    sql`delete from public.vndy_lanes
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
          and slot_no not in (select (e->>'slot_no')::int
                              from jsonb_array_elements(${JSON.stringify(payload)}::jsonb) e)`,
  );
  if (payload.length === 0) return;
  await tx.execute(
    sql`insert into public.vndy_lanes
          (organization_id, data_source_id, source_machine_id, slot_no, product_id, name,
           quantity, price_ore, hidden, available, read_at)
        select ${org}::uuid, ${sourceId}::uuid, ${sourceMachineId}::uuid, r.slot_no, r.product_id,
               r.name, r.quantity, r.price_ore, r.hidden, r.available, ${input.at.toISOString()}::timestamptz
        from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
          as r(slot_no int, product_id text, name text, quantity int, price_ore bigint,
               hidden boolean, available boolean)
        on conflict (organization_id, source_machine_id, slot_no) do update
          set product_id = excluded.product_id, name = excluded.name,
              quantity = excluded.quantity, price_ore = excluded.price_ore,
              hidden = excluded.hidden, available = excluded.available,
              read_at = excluded.read_at, data_source_id = excluded.data_source_id`,
  );
}

/** Automatens lagerplats (skapas om den saknas). */
export async function machineLocation(tx: Tx, org: string, machineId: string): Promise<string> {
  const [found] = await query<{ id: string }>(
    tx,
    sql`select id::text as id from public.stock_locations
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
        for update`,
  );
  if (found) return found.id;
  const [created] = await query<{ id: string }>(
    tx,
    sql`insert into public.stock_locations (organization_id, kind, machine_id, name)
        select m.organization_id, 'machine', m.id, m.code || ' ' || m.name
        from public.machines m
        where m.organization_id = ${org}::uuid and m.id = ${machineId}::uuid
        on conflict (organization_id, machine_id) do update set name = stock_locations.name
        returning id::text as id`,
  );
  if (!created) throw new Error("Automatens lagerplats saknas.");
  return created.id;
}

/**
 * Titlar som ändrats i appen men som Vndy inte har fått: en påfyllning, inventering, svinn
 * eller flytt (inte från Vndy, inte ett köp) efter titelns senaste inventering från Vndy och
 * efter automatens senaste lyckade sändning till Vndy, de senaste VNDY_HOLD_MS.
 */
export async function unsentVndyTitles(
  tx: Tx | Db,
  input: { org: string; machineId: string; locationId: string; at: Date },
): Promise<Set<string>> {
  const rows = await query<{ title_id: string }>(
    tx,
    sql`with last_ok as (
          select max(p.created_at) as at from public.vndy_pushes p
          where p.organization_id = ${input.org}::uuid and p.machine_id = ${input.machineId}::uuid
            and p.status in ('ok', 'nothing')
        )
        select distinct e.title_id::text as title_id
        from public.stock_events e
        where e.organization_id = ${input.org}::uuid and e.location_id = ${input.locationId}::uuid
          and e.source is null and e.kind <> 'sale'
          and e.created_at > ${input.at.toISOString()}::timestamptz - make_interval(secs => ${VNDY_HOLD_MS / 1000})
          and e.created_at > coalesce((select at from last_ok), '-infinity'::timestamptz)
          and not exists (
            select 1 from public.stock_events c
            where c.organization_id = e.organization_id and c.location_id = e.location_id
              and c.title_id = e.title_id and c.kind = 'count' and c.source = 'vndy'
              and (c.occurred_at, c.seq) > (e.occurred_at, e.seq)
          )`,
  );
  return new Set(rows.map((r) => r.title_id));
}

/**
 * Sparar facken och (för en kopplad automat) saldot. En transaktion, låst per datakälla.
 * `readStartedAt`: när läsningen hos Vndy började (en sändning efter det gör läsningen gammal).
 */
export async function applyVndyStock(
  db: Db,
  input: {
    source: VndySourceRef;
    sourceMachineId: string;
    machineId: string | null;
    slots: readonly VndySlot[];
    at: Date;
    readStartedAt?: Date;
    /** Hålla kvar ändringar i appen som inte nått Vndy (sändningen är påslagen). */
    holdUnsent?: boolean;
  },
): Promise<VndyStockResult> {
  const org = input.source.organization_id;
  const sourceId = input.source.id;
  const empty: VndyStockResult = {
    counts: 0,
    heldBack: 0,
    unmappedSlots: 0,
    increases: 0,
    stale: false,
  };
  return db.transaction(async (tx) => {
    await lockVndySource(tx, sourceId);
    await saveVndyLanes(tx, {
      org,
      sourceId,
      sourceMachineId: input.sourceMachineId,
      slots: input.slots,
      at: input.at,
    });
    const titles = await ensureVndyProducts(tx, org, sourceId, productsInSlots(input.slots));
    const unmappedSlots = input.slots.filter(
      (s) => s.quantity > 0 && (!s.productId || !titles.get(s.productId)),
    ).length;
    if (!input.machineId) return { ...empty, unmappedSlots };
    const machineId = input.machineId;
    const readStartedAt = input.readStartedAt ?? input.at;

    // En sändning till Vndy gick fram efter att läsningen började: läsningen kan visa antalen
    // före sändningen. Inget skrivs; nästa läsning tar det.
    const [newer] = await query<{ n: number }>(
      tx,
      sql`select count(*)::int as n from public.vndy_pushes
          where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
            and status = 'ok' and created_at > ${readStartedAt.toISOString()}::timestamptz`,
    );
    if (Number(newer?.n ?? 0) > 0) return { ...empty, unmappedSlots, stale: true };

    const locationId = await machineLocation(tx, org, machineId);
    const wanted = new Map<string, { units: number; lanes: number; empty: number }>();
    const prices = new Map<string, number[]>();
    for (const s of input.slots) {
      const titleId = s.productId ? titles.get(s.productId) : null;
      if (!titleId) continue;
      const w = wanted.get(titleId) ?? { units: 0, lanes: 0, empty: 0 };
      w.units += s.quantity;
      w.lanes += 1;
      if (s.quantity === 0) w.empty += 1;
      wanted.set(titleId, w);
      if (s.priceOre && s.priceOre > 0) {
        prices.set(titleId, [...(prices.get(titleId) ?? []), s.priceOre]);
      }
    }

    const levels = await query<{ title_id: string; quantity: number; last_counted_at: unknown }>(
      tx,
      sql`select title_id::text as title_id, quantity, last_counted_at from public.stock_levels
          where organization_id = ${org}::uuid and location_id = ${locationId}::uuid`,
    );
    const level = new Map(levels.map((l) => [l.title_id, l]));
    const held =
      input.holdUnsent === false
        ? new Set<string>()
        : await unsentVndyTitles(tx, { org, machineId, locationId, at: input.at });

    const counts: { title_id: string; quantity: number }[] = [];
    let heldBack = 0;
    let increases = 0;
    for (const [titleId, w] of wanted) {
      const l = level.get(titleId);
      const counted = l !== undefined && l.last_counted_at !== null;
      if (counted && Number(l.quantity) === w.units) continue;
      if (held.has(titleId)) {
        heldBack += 1;
        continue;
      }
      if (counted && w.units > Number(l.quantity)) increases += w.units - Number(l.quantity);
      counts.push({ title_id: titleId, quantity: w.units });
    }
    // Saldo för en titel som inget fack har: den finns inte i automaten (bara när varje fack
    // med pack har en titel).
    if (unmappedSlots === 0) {
      for (const l of levels) {
        if (wanted.has(l.title_id) || held.has(l.title_id)) continue;
        if (Number(l.quantity) !== 0 || l.last_counted_at === null) {
          counts.push({ title_id: l.title_id, quantity: 0 });
        }
      }
    }
    if (counts.length > 0) {
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source)
            select ${org}::uuid, ${locationId}::uuid, r.title_id, 'count', r.quantity,
                   ${input.at.toISOString()}::timestamptz, null, 'vndy'
            from jsonb_to_recordset(${JSON.stringify(counts)}::jsonb)
              as r(title_id uuid, quantity integer)`,
      );
    }

    // Målandelen: priset per titel i automaten.
    const salePrices = new Map<string, number>();
    for (const [titleId, list] of prices) {
      const common = commonSalePrice(list);
      if (common) salePrices.set(titleId, common.priceOre);
    }
    await writeMachineSalePrices(tx, {
      organizationId: org,
      machineId,
      prices: salePrices,
      titleIds: new Set(wanted.keys()),
      at: input.at,
    });

    // Lager och Fyll på: saldot i automaten är läst (samma kolumner som Awish).
    await tx.execute(
      sql`update public.stock_locations
          set awish_synced_at = ${input.at.toISOString()}::timestamptz,
              awish_fill = ${JSON.stringify(
                [...wanted]
                  .map(([titleId, w]) => ({
                    title_id: titleId,
                    units: w.units,
                    capacity: 0,
                    channels: w.lanes,
                    empty: w.empty,
                  }))
                  .slice(0, 500),
              )}::jsonb
          where organization_id = ${org}::uuid and id = ${locationId}::uuid`,
    );
    return { counts: counts.length, heldBack, unmappedSlots, increases, stale: false };
  });
}
