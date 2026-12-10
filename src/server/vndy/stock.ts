/**
 * Saldot i en Vndy-automat (facken från Vndy), som Awishs saldo (src/server/awish/stock.ts)
 * men enklare, eftersom Vndy har riktiga köp för varje pack som lämnas ut:
 *
 * - Facken sparas i vndy_lanes (vara, antal, pris) vid varje läsning.
 * - Varan → titel via vndy_products (./import.ts). Fack med en vara utan titel räknas inte.
 * - Per titel skrivs en inventering (stock_events kind 'count', source 'vndy') när Vndys antal
 *   skiljer sig från saldot, eller när titeln aldrig har inventerats i automaten.
 * - Påfyllning enligt Vndy, som för Awish (../awish/refill-deduction.ts): är Vndy högre än
 *   saldot (någon fyllde på i Vndy utan att registrera det i appen) blir det en inventering,
 *   och ökningen dras ur automatens "Fylls på från" (annars standardlagret) med noteringen
 *   "Vndy-påfyllning …". Inte vid automatens första läsning eller titelns första saldo.
 *   En påfyllning som registrerats i appen hålls kvar (nedan) tills Vndy visar den, så att
 *   samma pack aldrig dras två gånger.
 * - Inga "saknade köp" från saldot: köpen kommer från Vndy (./import.ts läses före facken), så
 *   en minskning förklaras av köpen. Det som återstår blir en vanlig inventering.
 * - Ändrat i appen men inte framme i Vndy (påfyllning, inventering, svinn eller ångra efter
 *   planen i senaste lyckade sändningen, de senaste 24 timmarna): titeln inventeras inte, så att påfyllningen
 *   inte försvinner innan den fyllts i hos Vndy (eller sändningen gått fram, ./push.ts).
 *   Gick en sändning fram efter att läsningen började skrivs inget alls (läsningen är äldre
 *   än sändningen).
 * - Ett svar utan fack (för en automat som hade fack förra gången) går inte att lita på:
 *   inget skrivs (som för Awish). Ett fack utan antal räknas inte: titeln i facket inventeras
 *   inte, och ingen titel räknas ner till 0.
 * - En titel med saldo i automaten som inget fack har inventeras till 0, men bara när varje
 *   fack med pack har en titel (annars kan packen stå i ett fack utan titel).
 * - stock_locations.awish_synced_at och awish_fill (pack per titel, fack och tomma fack)
 *   sätts som för Awish, så att Lager och Fyll på vet att saldot i automaten är läst.
 *   Kapaciteten kommer från Binderlabs inställning per fack (vndy_lane_settings, Vndy vet den
 *   inte): summan över titelns fack, och 0 (okänd) om något av facken saknar kapacitet
 *   (./lane-settings.ts). Priset per titel går till machine_sale_prices (målandelen).
 * - Historik per fack (./lane-history.ts): varje läsning jämförs med förra innan facken
 *   skrivs över, och ändringarna sparas i vndy_lane_events.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { commonSalePrice } from "@/domain";
import { refillDeductions, vndyRefillNote } from "@/server/awish/refill-deduction";
import { writeMachineSalePrices } from "@/server/purchasing/customer-target";

import type { VndySlot } from "./client";
import { ensureVndyProducts, lockVndySource, productsInSlots, type VndySourceRef } from "./import";
import { previousLanes, recordLaneHistory, type VndyPushInProgress } from "./lane-history";
import { vndyTitleCapacity } from "./lane-model";
import { laneCapacities } from "./lane-settings";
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
  /** Pack som drogs ur vårt lager (påfyllning enligt Vndy). */
  readonly warehouseOut: number;
  /** Fack utan antal i svaret (räknas inte). */
  readonly unknownSlots: number;
  /** Läsningen var äldre än en sändning till Vndy, eller tom: inget skrevs. */
  readonly stale: boolean;
}

/**
 * Facken i vndy_lanes (ersätter förra läsningen för automaten). Ändringarna mot förra
 * läsningen sparas i historiken (./lane-history.ts). `push`: skrivningarna i en pågående
 * sändning (./push.ts), som då räknas som Binderlabs.
 */
export async function saveVndyLanes(
  tx: Tx,
  input: {
    org: string;
    sourceId: string;
    sourceMachineId: string;
    slots: readonly VndySlot[];
    at: Date;
    push?: VndyPushInProgress;
    /** Falskt: köpen sedan förra läsningen kan saknas (historiken sparar inga hopp i antalet). */
    salesComplete?: boolean;
  },
): Promise<void> {
  const { org, sourceId, sourceMachineId } = input;
  // Ett tomt svar ersätter inte förra läsningen (inte att lita på, se applyVndyStock).
  if (input.slots.length === 0) return;
  const before = await previousLanes(tx, org, sourceMachineId);
  const keep = input.slots.map((s) => s.slotNo);
  // Ett fack utan antal behåller förra läsningens rad.
  const payload = input.slots
    .filter((s) => s.quantityKnown)
    .map((s) => ({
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
          and slot_no not in (select (e #>> '{}')::int
                              from jsonb_array_elements(${JSON.stringify(keep)}::jsonb) e)`,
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
  await recordLaneHistory(tx, {
    org,
    sourceId,
    sourceMachineId,
    before: before.lanes,
    beforeReadAt: before.readAt,
    after: input.slots.map((s) => ({
      slotNo: s.slotNo,
      productId: s.productId,
      name: s.name,
      quantity: s.quantity,
      priceOre: s.priceOre,
      hidden: s.hidden,
      available: s.available,
      quantityKnown: s.quantityKnown,
    })),
    at: input.at,
    push: input.push,
    salesComplete: input.salesComplete,
  });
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

/** En titels ändringar i appen som Vndy inte har fått. */
export interface VndyUnsentChange {
  /** Summan av ändringarna (påfyllning +, svinn och ångra −), utom inventeringar. */
  readonly delta: number;
  /** Minst en inventering: saldot (det räknade antalet) gäller som det är. */
  readonly counted: boolean;
}

/**
 * Ändringar i appen som Vndy inte har fått, per titel: en påfyllning, inventering, svinn,
 * ångra eller flytt (inte från Vndy, inte ett köp) efter titelns senaste inventering från
 * Vndy och efter planen i automatens senaste lyckade sändning till Vndy, de senaste
 * VNDY_HOLD_MS. "Efter planen": ett högre stock_events.seq än vndy_pushes.planned_seq (planen
 * låser lagerplatsen, så inget kan sparas där medan den läses; ./push.ts). Äldre rader utan
 * planned_seq: sparad efter sändningen (created_at).
 */
export async function unsentVndyChanges(
  tx: Tx | Db,
  input: { org: string; machineId: string; locationId: string; at: Date },
): Promise<Map<string, VndyUnsentChange>> {
  const rows = await query<{ title_id: string; delta: number; counted: boolean }>(
    tx,
    sql`with last_ok as (
          select max(p.planned_seq) as seq,
                 max(p.created_at) filter (where p.planned_seq is null) as at
          from public.vndy_pushes p
          where p.organization_id = ${input.org}::uuid and p.machine_id = ${input.machineId}::uuid
            and p.status in ('ok', 'nothing')
        )
        select e.title_id::text as title_id,
               coalesce(sum(e.quantity) filter (where e.kind <> 'count'), 0)::int as delta,
               bool_or(e.kind = 'count') as counted
        from public.stock_events e
        where e.organization_id = ${input.org}::uuid and e.location_id = ${input.locationId}::uuid
          and e.source is null and e.kind <> 'sale'
          and e.created_at > ${input.at.toISOString()}::timestamptz - make_interval(secs => ${VNDY_HOLD_MS / 1000})
          and e.seq > coalesce((select seq from last_ok), -1)
          and e.created_at > coalesce((select at from last_ok), '-infinity'::timestamptz)
          and not exists (
            select 1 from public.stock_events c
            where c.organization_id = e.organization_id and c.location_id = e.location_id
              and c.title_id = e.title_id and c.kind = 'count' and c.source = 'vndy'
              and (c.occurred_at, c.seq) > (e.occurred_at, e.seq)
          )
        group by e.title_id`,
  );
  return new Map(
    rows.map((r) => [r.title_id, { delta: Number(r.delta), counted: r.counted === true }]),
  );
}

/** Titlarna i unsentVndyChanges: ändrade i appen, inte framme i Vndy än. */
export async function unsentVndyTitles(
  tx: Tx | Db,
  input: { org: string; machineId: string; locationId: string; at: Date },
): Promise<Set<string>> {
  return new Set((await unsentVndyChanges(tx, input)).keys());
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
    /** Falskt: läsningen av köpen blev inte klar (historiken sparar inga hopp i antalet). */
    salesComplete?: boolean;
  },
): Promise<VndyStockResult> {
  const org = input.source.organization_id;
  const sourceId = input.source.id;
  const empty: VndyStockResult = {
    counts: 0,
    heldBack: 0,
    unmappedSlots: 0,
    increases: 0,
    warehouseOut: 0,
    unknownSlots: 0,
    stale: false,
  };
  return db.transaction(async (tx) => {
    await lockVndySource(tx, sourceId);
    if (input.slots.length === 0) {
      // Tomt svar: hade automaten fack förra gången är svaret inte att lita på (som Awish).
      // Inget skrivs, inget räknas ner till 0; nästa läsning tar det.
      const [had] = await query<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.vndy_lanes
            where organization_id = ${org}::uuid
              and source_machine_id = ${input.sourceMachineId}::uuid`,
      );
      if (Number(had?.n ?? 0) > 0 || input.machineId) return { ...empty, stale: true };
    }
    // En sändning till automaten pågår (lånet i private.vndy_push_locks) eller sparades efter
    // att läsningen började: läsningen kan visa en del av sändningen innan den finns i
    // vndy_pushes. Facken (och historiken) lämnas då som de var; sändningen läser själv facken
    // och nästa läsning jämför med dem, så ändringen blir Binderlabs och inte 'utanfor'.
    const [busy] = input.machineId
      ? await query<{ busy: boolean }>(
          tx,
          sql`select exists (
                   select 1 from private.vndy_push_locks k
                   where k.organization_id = ${org}::uuid
                     and k.machine_id = ${input.machineId}::uuid
                     and k.locked_until > clock_timestamp())
                 or exists (
                   select 1 from public.vndy_pushes p
                   where p.organization_id = ${org}::uuid
                     and p.machine_id = ${input.machineId}::uuid
                     and p.lanes <> '[]'::jsonb
                     and p.created_at > ${(input.readStartedAt ?? input.at).toISOString()}::timestamptz)
                 as busy`,
        )
      : [];
    if (!busy?.busy) {
      await saveVndyLanes(tx, {
        org,
        sourceId,
        sourceMachineId: input.sourceMachineId,
        slots: input.slots,
        at: input.at,
        salesComplete: input.salesComplete,
      });
    }
    const titles = await ensureVndyProducts(tx, org, sourceId, productsInSlots(input.slots));
    const unmappedSlots = input.slots.filter(
      (s) => s.quantityKnown && s.quantity > 0 && (!s.productId || !titles.get(s.productId)),
    ).length;
    const unknown = input.slots.filter((s) => !s.quantityKnown);
    // Titlar i ett fack utan antal: inventeras inte (antalet är okänt).
    const unknownTitles = new Set(
      unknown.flatMap((s) => {
        const t = s.productId ? titles.get(s.productId) : null;
        return t ? [t] : [];
      }),
    );
    if (!input.machineId) return { ...empty, unmappedSlots, unknownSlots: unknown.length };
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
    if (Number(newer?.n ?? 0) > 0) {
      return { ...empty, unmappedSlots, unknownSlots: unknown.length, stale: true };
    }

    const locationId = await machineLocation(tx, org, machineId);
    const [loc] = await query<{ synced: unknown; code: string; place: string }>(
      tx,
      sql`select sl.awish_synced_at as synced, m.code,
                 coalesce((
                   select st.name from public.machine_placements p
                   join public.stores st on st.organization_id = p.organization_id and st.id = p.store_id
                   where p.organization_id = m.organization_id and p.machine_id = m.id
                     and p.valid_from <= (${input.at.toISOString()}::timestamptz at time zone o.timezone)::date
                     and (p.valid_to is null
                          or p.valid_to >= (${input.at.toISOString()}::timestamptz at time zone o.timezone)::date)
                   order by p.valid_from desc limit 1
                 ), m.name) as place
          from public.stock_locations sl
          join public.machines m on m.organization_id = sl.organization_id and m.id = sl.machine_id
          join public.organizations o on o.id = sl.organization_id
          where sl.organization_id = ${org}::uuid and sl.id = ${locationId}::uuid`,
    );
    const syncedBefore = loc?.synced !== null && loc?.synced !== undefined;
    const wanted = new Map<
      string,
      { units: number; lanes: number; empty: number; slotNos: number[]; emptySlotNos: number[] }
    >();
    const prices = new Map<string, number[]>();
    for (const s of input.slots) {
      const titleId = s.productId ? titles.get(s.productId) : null;
      if (!titleId || !s.quantityKnown) continue;
      const w = wanted.get(titleId) ?? {
        units: 0,
        lanes: 0,
        empty: 0,
        slotNos: [],
        emptySlotNos: [],
      };
      w.units += s.quantity;
      w.lanes += 1;
      // Facknumren följer med till bilden av automaten (glasfronten ritar titeln i just de facken).
      w.slotNos.push(s.slotNo);
      if (s.quantity === 0) {
        w.empty += 1;
        w.emptySlotNos.push(s.slotNo);
      }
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
    // Titlarna som inventeras nu (Vndys antal, inte kvarhållna, antalet känt).
    const countedNow = new Map<string, number>();
    for (const [titleId, w] of wanted) {
      if (unknownTitles.has(titleId)) continue;
      const l = level.get(titleId);
      const counted = l !== undefined && l.last_counted_at !== null;
      if (counted && Number(l.quantity) === w.units) {
        // Vndy visar nu det som ändrades i appen (antalet ifyllt i Vndy): en inventering med
        // samma antal avslutar kvarhållningen, så att nästa ändring i Vndy räknas direkt.
        if (held.has(titleId)) counts.push({ title_id: titleId, quantity: w.units });
        continue;
      }
      if (held.has(titleId)) {
        heldBack += 1;
        continue;
      }
      if (counted && w.units > Number(l.quantity)) increases += w.units - Number(l.quantity);
      counts.push({ title_id: titleId, quantity: w.units });
      countedNow.set(titleId, w.units);
    }
    // Saldo för en titel som inget fack har: den finns inte i automaten (bara när varje fack
    // med pack har en titel och varje fack har ett antal).
    if (unmappedSlots === 0 && unknown.length === 0) {
      for (const l of levels) {
        if (wanted.has(l.title_id) || held.has(l.title_id)) continue;
        if (Number(l.quantity) !== 0 || l.last_counted_at === null) {
          counts.push({ title_id: l.title_id, quantity: 0 });
        }
      }
    }
    // Påfyllning enligt Vndy: ökningen dras ur vårt lager (samma regel som Awish). Bara titlar
    // som inventeras nu (en kvarhållen påfyllning från appen har redan dragits).
    const deductions = refillDeductions({
      syncedBefore,
      levels: new Map(
        levels.map((l) => [
          l.title_id,
          { quantity: Number(l.quantity), counted: l.last_counted_at !== null },
        ]),
      ),
      awish: countedNow,
    });
    const central =
      deductions.length > 0
        ? ((
            await query<{ id: string | null }>(
              tx,
              sql`select private.refill_source_for(${org}::uuid, ${machineId}::uuid)::text as id`,
            )
          )[0]?.id ?? null)
        : null;
    if (central) {
      // Samma lås som register_refill, i titelordning.
      for (const d of deductions) {
        await tx.execute(sql`select private.lock_own_stock(${org}::uuid, ${d.titleId}::uuid)`);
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
    let warehouseOut = 0;
    if (central && deductions.length > 0) {
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source, note)
            select ${org}::uuid, ${central}::uuid, r.title_id, 'adjustment', -r.quantity,
                   ${input.at.toISOString()}::timestamptz, null, 'vndy',
                   ${vndyRefillNote(loc?.code ?? "", loc?.place ?? "")}
            from jsonb_to_recordset(${JSON.stringify(deductions.map((d) => ({ title_id: d.titleId, quantity: d.quantity })))}::jsonb)
              as r(title_id uuid, quantity integer)`,
      );
      warehouseOut = deductions.reduce((sum, d) => sum + d.quantity, 0);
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

    // Lager och Fyll på: saldot i automaten är läst (samma kolumner som Awish). Kapaciteten
    // från Binderlabs inställning per fack.
    const capacities = await laneCapacities(tx, org, machineId);
    const unknownSlotsByTitle = new Map<string, number[]>();
    for (const u of unknown) {
      const t = u.productId ? titles.get(u.productId) : null;
      if (t) unknownSlotsByTitle.set(t, [...(unknownSlotsByTitle.get(t) ?? []), u.slotNo]);
    }
    const capacitySlots = (titleId: string, known: readonly number[]): number[] =>
      [...new Set([...known, ...(unknownSlotsByTitle.get(titleId) ?? [])])].sort((a, b) => a - b);
    await tx.execute(
      sql`update public.stock_locations
          set awish_synced_at = ${input.at.toISOString()}::timestamptz,
              awish_fill = ${JSON.stringify(
                [...wanted]
                  .map(([titleId, w]) => ({
                    title_id: titleId,
                    units: w.units,
                    // Kapaciteten räknas över alla titelns fack, även fack utan antal i
                    // svaret; annars jämförs ett helt saldo med en halv kapacitet.
                    capacity: vndyTitleCapacity(capacitySlots(titleId, w.slotNos), capacities),
                    channels: w.lanes,
                    empty: w.empty,
                    slot_nos: [...w.slotNos].sort((a, b) => a - b),
                    empty_slot_nos: [...w.emptySlotNos].sort((a, b) => a - b),
                    capacity_slot_nos: capacitySlots(titleId, w.slotNos),
                  }))
                  .slice(0, 500),
              )}::jsonb
          where organization_id = ${org}::uuid and id = ${locationId}::uuid`,
    );
    return {
      counts: counts.length,
      heldBack,
      unmappedSlots,
      increases,
      warehouseOut,
      unknownSlots: unknown.length,
      stale: false,
    };
  });
}
