/**
 * Saldot i automaterna från Awish (Products). Körs av synken (sync.ts) efter orderna.
 *
 * För varje automat som är kopplad i källan (source_machines.machine_id) läses facken:
 * kanal ("A3"), vara (good.name), antal nu (current_inventory) och kapacitet
 * (inventory). Awish är facit för vad som finns i automaten:
 *
 * - Facken grupperas per vara (samma namnregel som orderimporten: NFKC, blanktecken
 *   ihopslagna, gemener). Varan kopplas till titeln via title_aliases, precis som en
 *   order; en okänd vara får en ny titel och ett alias (som i importen).
 * - Per titel skrivs en inventering (stock_events kind 'count', source 'awish') när
 *   Awish antal skiljer sig från saldot, eller när titeln aldrig har inventerats på
 *   platsen. Samma antal ger ingen ny händelse.
 * - En titel med saldo på platsen som Awish inte listar inventeras till 0.
 * - Sortimentet (machine_slots) följer Awish: antal fack per titel från i dag, när det
 *   skiljer sig från det som gäller. En titel som Awish inte listar men som har sålts i
 *   automaten och saknar sortimentsperiod får en avslutad period (i går), så att Lager,
 *   Drift och Att göra räknar den som utgången och inte som tom. Fackfördelningen från
 *   en genomförd sortimentsändring (Marknad) skrivs inte över samma dag eller tidigare.
 * - Påfyllning: visar en automat som redan har lästs fler pack av en titel än saldot
 *   (och titeln har ett räknat saldo där) dras ökningen ur automatens "Fylls på från"
 *   (stock_locations.refill_source_id, annars standardlagret) i samma transaktion, som en 'adjustment' med source 'awish' och noteringen
 *   "Awish-påfyllning <kod> <butik>" (./refill-deduction). Aldrig vid första läsningen,
 *   aldrig vid minskning, och en påfyllning som redan registrerats i appen ger 0.
 *   Saldot i vårt lager får bli negativt (Vårt lager visar då "Räkna om").
 * - Väntar automaten på Awish (en sändning efter en påfyllning i appen gick inte fram, se
 *   unsentRefillTitles) sänks inte saldot för de påfyllda titlarna: Awish visar det gamla
 *   antalet tills sändningen går fram, och påfyllningen ska inte försvinna under tiden.
 *   Köp under väntan dras ändå: de kommer in som order och blir försäljningshändelser (−1)
 *   efter påfyllningen, så saldot som skickas vid nästa försök är påfyllt minus sålt.
 * - Produktbyte (./product-swap, byggplanen V2 3.3): ett fack som bytt titel sedan förra
 *   läsningen (stock_locations.awish_channels, även fack med kapacitet 0; äldre läsningar:
 *   machine_slot_capacity.channels) är ett byte. Före inventeringarna flyttas den
 *   gamla titelns pack tillbaka till "Fylls på från" (transfer_out/transfer_in med noteringen
 *   "Produktbyte A3: A → B") och en ny titels pack dras därifrån, och bytet loggas i
 *   product_swaps. Då stämmer räkningen av den gamla titeln med väntat saldo (inget svinn).
 *   Aldrig vid första läsningen och aldrig när automaten väntar på en sändning.
 * - Saknade köp (./stock-gap, docs/berakningar.md): är Awish lägre än det väntade saldot efter
 *   orderna (och orderna lästes färdigt i körningen, `detectGaps`) skapas en preliminär
 *   order per saknat pack i datakällan "Saknade köp (från saldot)", före inventeringarna.
 *   Orderns försäljningshändelse förklarar minskningen, så ingen inventering skrivs för
 *   titeln. Aldrig för en demo, vid första läsningen, vid byten eller väntande sändningar.
 * - stock_locations.awish_synced_at sätts, så att Lager vet att saldot är känt.
 * - Kapaciteten per titel (fyllnadsgraden) skrivs till machine_slot_capacity
 *   (./slot-capacity).
 *
 * En automat med vår egen app (bekräftad i kiosk_devices) läses aldrig här: appen är sanningen.
 *
 * En tom lista från Awish ändrar inget (automaten kan vara nere). Fel för en automat
 * stoppar inte de andra.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { comparableText } from "@/import/adapter";
import { commonSalePrice } from "@/domain";
import { writeSlotCapacities } from "@/server/awish/slot-capacity";
import { writeMachineSalePrices } from "@/server/purchasing/customer-target";

import { AWISH_MIN_CALL_MS, AwishApiError, type AwishApi, type AwishProduct } from "./grpc-client";
import {
  breakerOpen,
  clearWebIdsVerified,
  markWebIdsVerified,
  openBreaker,
  recordPathResult,
  webIdsVerifiedAt,
} from "./health";
import { classifySwaps, swapNote, type ProductSwap } from "./product-swap";
import {
  detectStockGaps,
  lostChannelTitles,
  nonSaleVendSince,
  STOCK_GAP_SOURCE_NAME,
  stockGapExternalId,
  type AwishVend,
  type StockGap,
} from "./stock-gap";
import { awishRefillNote, refillDeductions } from "./refill-deduction";
import { clearAwishUndos, pendingAwishUndos } from "@/server/varde/log";
import { webStockFallback, type StockFallback } from "./stock-web-fallback";
import {
  AWISH_CATCH_UP_DAYS,
  claimUntitledNayaxOrders,
  nayaxCoversMachine,
  overwrittenSalesUnseenByAwish,
  salesUnseenByAwish,
} from "@/server/nayax/reconcile";

type Row = Record<string, unknown>;

async function query<T extends Row>(tx: Tx | Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

/**
 * Saldot läses högst så här ofta i cron (Synka nu läser alltid). Samma takt som cron
 * (pg_cron var femte minut, 20261112000000_awish_synk_var_femte_minut.sql): varje
 * schemalagd körning läser facken.
 */
export const STOCK_SYNC_INTERVAL_MS = 5 * 60_000;
/**
 * Marginalen för cron-tickens ojämna takt (stockDue i sync.ts): saldot räknas som
 * förfallet när det gått STOCK_SYNC_INTERVAL_MS minus marginalen. Halva intervallet:
 * stockSyncedAt sätts när facken är lästa, upp till en minut (maxDuration) efter att
 * körningen startade, och nästa tick kan starta några sekunder tidigt eller sent. Med
 * en fast minut (4 min av 5) kunde en långsam körning följd av en snabb hamna under
 * gränsen och hoppa över varannan tick. Två schemalagda körningar ligger alltid minst
 * ett intervall isär, så halva intervallet ger heller aldrig dubbla läsningar.
 */
export const STOCK_DUE_MARGIN_MS = STOCK_SYNC_INTERVAL_MS / 2;
/** Så här mycket tid ska vara kvar för att nästa automat ska påbörjas. */
const STOCK_MIN_LEFT_MS = AWISH_MIN_CALL_MS + 2_000;

/** Facken för en vara i en automat. */
export interface AwishSlotGroup {
  /** Namnet som Awish skriver det (första facket). */
  readonly name: string;
  /** Jämförbar nyckel: samma regel som title_aliases.alias_normalized. */
  readonly key: string;
  readonly units: number;
  readonly capacity: number;
  /** Fack (rader från Awish) för varan, och hur många av dem som är tomma (0 pack). */
  readonly slotCount: number;
  readonly emptySlots: number;
  /** Kanalernas namn, sorterade ("A1", "A2", "B10"). */
  readonly channels: string[];
}

/** Nyckeln för en vara: NFKC, blanktecken ihopslagna, trimmad, gemener (som aliasen). */
export function goodKey(name: string): string {
  return comparableText(name).toLowerCase();
}

/**
 * Facken grupperade per vara. Fack utan vara hoppas över. Ren funktion.
 */
export function groupProducts(products: readonly AwishProduct[]): AwishSlotGroup[] {
  const groups = new Map<
    string,
    {
      name: string;
      units: number;
      capacity: number;
      slotCount: number;
      emptySlots: number;
      channels: string[];
    }
  >();
  for (const p of products) {
    const name = comparableText(p.goodName);
    if (name === "") continue;
    const key = name.toLowerCase();
    const g = groups.get(key) ?? {
      name: name.slice(0, 200),
      units: 0,
      capacity: 0,
      slotCount: 0,
      emptySlots: 0,
      channels: [],
    };
    g.units += p.currentInventory;
    g.capacity += p.capacity;
    g.slotCount += 1;
    if (p.currentInventory <= 0) g.emptySlots += 1;
    if (p.channel !== "") g.channels.push(p.channel);
    groups.set(key, g);
  }
  return [...groups.entries()]
    .map(([key, g]) => ({
      ...g,
      key,
      channels: [...new Set(g.channels)].sort((a, b) =>
        a.localeCompare(b, "sv", { numeric: true, sensitivity: "base" }),
      ),
    }))
    .sort((a, b) => a.key.localeCompare(b.key, "sv"));
}

/** Resultatet av en saldosynk (alla automater i källan). */
export interface AwishStockSummary {
  /** Kopplade automater i källan. */
  readonly machines: number;
  /** Automater vars fack lästes och sparades. */
  readonly read: number;
  /** Nya inventeringar (titlar vars antal ändrades). */
  readonly counts: number;
  /** Pack som drogs ur vårt lager för påfyllningar som Awish visade. */
  readonly warehouseOut?: number;
  /** Preliminära order för köp som Awish saknar (./stock-gap). */
  readonly missingSales?: number;
  /** Nya titlar från okända varor. */
  readonly titlesCreated: number;
  /** Automater som inte gick att läsa eller spara. */
  readonly failed: number;
  /** Automater som inte hanns med (tidsgränsen). */
  readonly deferred: number;
  /** Automater vars fack lästes via webbpanelen (reservvägen) i stället för Open API. */
  readonly viaWeb?: number;
  /** Första felet i körningen (art och Awishs kod), för felsökning. Inga hemligheter. */
  readonly error?: string;
  readonly at: string;
}

export interface MachineStockResult {
  readonly counts: number;
  /** Pack som drogs ur vårt lager (påfyllningar enligt Awish). */
  readonly warehouseOut: number;
  readonly titlesCreated: number;
  readonly slotsChanged: boolean;
  readonly skipped: "empty" | null;
  /**
   * Titlar vars saldo INTE sänktes till Awish antal: påfyllda i appen, men sändningen till
   * Awish gick inte fram (automaten väntar, se unsentRefillTitles).
   */
  readonly heldBack?: number;
  /** Produktbyten som registrerades (./product-swap). */
  readonly swaps?: number;
  /** Titlar vars pris i automaten ändrades (machine_sale_prices, målandelen). */
  readonly pricesChanged?: number;
  /** Preliminära order för köp som Awish saknar (./stock-gap). */
  readonly missingSales?: number;
}

/**
 * Titlar som fyllts på (eller räknats) i appen men som Awish inte har fått än: automatens
 * senaste sändning gick inte fram (automation_log: senaste raden är 'awish_push_failed') och
 * titeln har en påfyllning eller inventering i appen på platsen efter den senaste
 * inventeringen från Awish. För dem får läsningen
 * inte sänka saldot: Awish visar det gamla antalet tills sändningen går fram ("Försök igen"
 * i Fyll på). Tom mängd när automaten inte väntar.
 */
export async function unsentRefillTitles(
  tx: Tx | Db,
  organizationId: string,
  machineId: string,
  locationId: string,
): Promise<Set<string>> {
  const rows = await query<{ title_id: string }>(
    tx,
    sql`
      with last as (
        select a.kind
        from public.automation_log a
        where a.organization_id = ${organizationId}::uuid
          and a.machine_id = ${machineId}::uuid
          and a.kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared')
        order by a.occurred_at desc, a.created_at desc, a.id desc
        limit 1
      )
      select distinct e.title_id::text as title_id
      from public.stock_events e
      where (select kind from last) = 'awish_push_failed'
        and e.organization_id = ${organizationId}::uuid
        and e.location_id = ${locationId}::uuid
        -- Påfyllning, eller inventering i appen (Lager, Fyll på "Räkna om"): räknat fler än
        -- Awish visar ska också fram innan läsningen får sänka saldot.
        and (e.kind = 'refill' or (e.kind = 'count' and e.source is distinct from 'awish'))
        and not exists (
          select 1 from public.stock_events c
          where c.organization_id = e.organization_id and c.location_id = e.location_id
            and c.title_id = e.title_id and c.kind = 'count' and c.source = 'awish'
            and (c.occurred_at, c.seq) > (e.occurred_at, e.seq)
        )`,
  );
  return new Set(rows.map((r) => r.title_id));
}

/**
 * Ångringar som väntar på Awish (automation_log 'awish_undo'), avstämda mot läsningen nu.
 *
 * `held`: titel → ångrade pack som Awish fortfarande visar (de räknas bort från påfyllningen
 * och från inventeringen), högst skillnaden mellan Awish och saldot. Ångringen sparas inte om
 * till ett lägre antal: en mindre skillnad kan vara ett köp som Awish visar men vars order
 * inte har lästs än, och när ordern kommer är skillnaden hel igen.
 *
 * Visar Awish inte fler pack än saldot slutar ångringen vänta, men bara när orderna är lästa
 * i samma körning (`ordersComplete`, synken) eller ångringen är äldre än
 * UNDO_SETTLE_WITHOUT_ORDERS_MS (orderna har inte gått att läsa på länge). Annars (Uppdatera
 * i Fyll på) kan det vara köp vars order inte har kommit in: titeln får då ingen inventering
 * (`skip`) och nästa synk avgör.
 */
export const UNDO_SETTLE_WITHOUT_ORDERS_MS = 60 * 60_000;

export async function settleAwishUndos(
  tx: Tx | Db,
  input: {
    org: string;
    machineId: string;
    syncedBefore: boolean;
    ordersComplete: boolean;
    /** När facken lästes. */
    at: Date;
    wanted: ReadonlyMap<string, { units: number }>;
    level: ReadonlyMap<string, { quantity: number; last_counted_at: unknown }>;
  },
): Promise<{ held: Map<string, number>; skip: Set<string> }> {
  const held = new Map<string, number>();
  const skip = new Set<string>();
  if (!input.syncedBefore) return { held, skip };
  const pending = await pendingAwishUndos(tx, input.org, input.machineId);
  if (pending.size === 0) return { held, skip };
  const cleared: string[] = [];
  for (const [titleId, { units: undone, lastAt }] of pending) {
    const w = input.wanted.get(titleId);
    const l = input.level.get(titleId);
    const extra =
      w && l && l.last_counted_at !== null ? w.units - Math.max(0, Number(l.quantity)) : 0;
    if (extra <= 0) {
      const old = input.at.getTime() - lastAt.getTime() > UNDO_SETTLE_WITHOUT_ORDERS_MS;
      if (input.ordersComplete || old) cleared.push(titleId);
      else skip.add(titleId);
      continue;
    }
    held.set(titleId, Math.min(extra, undone));
  }
  if (cleared.length > 0) await clearAwishUndos(tx, input.org, input.machineId, cleared);
  return { held, skip };
}

/** Titlar för varornas namn via alias (samma fråga som importen), okända skapas. */
async function resolveTitles(
  tx: Tx,
  organizationId: string,
  groups: readonly AwishSlotGroup[],
): Promise<{ byKey: Map<string, string>; created: number; createdIds: Set<string> }> {
  const lookup = async (names: readonly string[]) => {
    const found = await query<{ raw: string; title_id: string | null }>(
      tx,
      sql`
        with recursive input as (
          select r.raw,
                 lower(btrim(regexp_replace(normalize(r.raw, NFKC), '\\s+', ' ', 'g'))) as normalized
          from jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) as r(raw)
        ),
        hit as (
          select i.raw, a.title_id, 0 as depth
          from input i
          join public.title_aliases a
            on a.organization_id = ${organizationId}::uuid and a.alias_normalized = i.normalized
        ),
        chain as (
          select raw, title_id, depth from hit
          union all
          select c.raw, t.merged_into_id, c.depth + 1
          from chain c
          join public.titles t on t.organization_id = ${organizationId}::uuid and t.id = c.title_id
          where t.merged_into_id is not null and c.depth < 20
        ),
        resolved as (
          select distinct on (raw) raw, title_id from chain order by raw, depth desc
        )
        select i.raw, r.title_id
        from input i left join resolved r on r.raw = i.raw
      `,
    );
    return new Map(found.map((r) => [r.raw, r.title_id]));
  };

  const names = groups.map((g) => g.name);
  let hits = await lookup(names);
  let created = 0;
  const createdIds = new Set<string>();
  const missing = groups.filter((g) => !hits.get(g.name));
  for (const g of missing) {
    const inserted = await query<{ id: string }>(
      tx,
      sql`insert into public.titles (organization_id, name)
          values (${organizationId}::uuid, ${g.name})
          on conflict do nothing
          returning id`,
    );
    let titleId = inserted[0]?.id;
    if (titleId) {
      created += 1;
      createdIds.add(titleId);
    }
    if (!titleId) {
      const existing = await query<{ id: string }>(
        tx,
        sql`select t.id from public.titles t
            where t.organization_id = ${organizationId}::uuid
              and lower(t.name) = lower(${g.name}) and t.archived_at is null
            limit 1`,
      );
      titleId = existing[0]?.id;
    }
    if (!titleId) throw new Error(`Kunde inte skapa titeln "${g.name}".`);
    await tx.execute(
      sql`insert into public.title_aliases (organization_id, title_id, alias)
          values (${organizationId}::uuid, ${titleId}::uuid, ${g.name})
          on conflict do nothing`,
    );
  }
  if (missing.length > 0) hits = await lookup(names);
  const byKey = new Map<string, string>();
  for (const g of groups) {
    const id = hits.get(g.name);
    if (!id) throw new Error(`Aliaset för "${g.name}" saknas.`);
    byKey.set(g.key, id);
  }
  return { byKey, created, createdIds };
}

/**
 * Sparar en automats fack från Awish (en transaktion). `at` är tidpunkten då facken
 * lästes; inventeringarna får den tiden.
 */
export async function applyMachineStock(
  db: Db,
  input: {
    organizationId: string;
    dataSourceId: string;
    machineId: string;
    products: readonly AwishProduct[];
    at: Date;
    /**
     * När läsningen av facken började (före anropet till Awish). En sändning till Awish som
     * loggades senare kan saknas i läsningen (changedInAppSince). Standard: `at`.
     */
    readStartedAt?: Date;
    /**
     * Räkna saknade köp (./stock-gap): bara när orderna lästes färdigt i samma körning
     * (sync.ts). Uppdatera i Fyll på läser inga order och räknar inget.
     */
    detectGaps?: boolean;
  },
): Promise<MachineStockResult> {
  const org = input.organizationId;
  const groups = groupProducts(input.products);
  if (groups.length === 0) {
    return { counts: 0, warehouseOut: 0, titlesCreated: 0, slotsChanged: false, skipped: "empty" };
  }
  const at = input.at.toISOString();
  return db.transaction(async (tx) => {
    // Samma lås som importen av källans order: titlar och alias skapas i samma ordning.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:import:${input.dataSourceId}`}, 0))`,
    );
    const [machine] = await query<{
      today: string;
      yesterday: string;
      label: string;
      code: string;
      place: string;
    }>(
      tx,
      sql`select ((${at}::timestamptz at time zone o.timezone)::date)::text as today,
                 ((${at}::timestamptz at time zone o.timezone)::date - 1)::text as yesterday,
                 m.code || ' ' || m.name as label,
                 m.code,
                 coalesce((
                   select st.name from public.machine_placements p
                   join public.stores st on st.organization_id = p.organization_id and st.id = p.store_id
                   where p.organization_id = m.organization_id and p.machine_id = m.id
                     and p.valid_from <= (${at}::timestamptz at time zone o.timezone)::date
                     and (p.valid_to is null
                          or p.valid_to >= (${at}::timestamptz at time zone o.timezone)::date)
                   order by p.valid_from desc limit 1
                 ), m.name) as place
          from public.machines m
          join public.organizations o on o.id = m.organization_id
          where m.organization_id = ${org}::uuid and m.id = ${input.machineId}::uuid`,
    );
    if (!machine) throw new Error("Automaten finns inte.");

    let [location] = await query<{ id: string; synced: unknown }>(
      tx,
      sql`select id, awish_synced_at as synced from public.stock_locations
          where organization_id = ${org}::uuid and machine_id = ${input.machineId}::uuid
          for update`,
    );
    if (!location) {
      [location] = await query<{ id: string; synced: unknown }>(
        tx,
        sql`insert into public.stock_locations (organization_id, kind, machine_id, name)
            values (${org}::uuid, 'machine', ${input.machineId}::uuid, ${machine.label})
            on conflict (organization_id, machine_id) do update set name = stock_locations.name
            returning id, awish_synced_at as synced`,
      );
    }
    if (!location) throw new Error("Automatens lagerplats saknas.");

    const { byKey, created, createdIds } = await resolveTitles(tx, org, groups);
    // Två varunamn kan peka på samma titel (sammanslagna titlar): summera.
    const wanted = new Map<string, { units: number; slots: number; channels: string[] }>();
    // Fyll på: pack, kapacitet och tomma fack per titel (stock_locations.awish_fill).
    const fill = new Map<
      string,
      { units: number; capacity: number; channels: number; empty: number }
    >();
    for (const g of groups) {
      const titleId = byKey.get(g.key)!;
      const cur = wanted.get(titleId) ?? { units: 0, slots: 0, channels: [] };
      cur.units += g.units;
      cur.slots += Math.max(1, g.channels.length);
      cur.channels.push(...g.channels);
      wanted.set(titleId, cur);
      const f = fill.get(titleId) ?? { units: 0, capacity: 0, channels: 0, empty: 0 };
      f.units += g.units;
      f.capacity += g.capacity;
      f.channels += g.slotCount;
      f.empty += g.emptySlots;
      fill.set(titleId, f);
    }

    // Målandelen och saknade köp: priset per titel i automaten (varans pris i Awish).
    const pricesByTitle = new Map<string, number[]>();
    for (const p of input.products) {
      if (!p.goodName || !p.goodPriceOre) continue;
      const titleId = byKey.get(goodKey(p.goodName));
      if (!titleId) continue;
      const list = pricesByTitle.get(titleId) ?? [];
      list.push(p.goodPriceOre);
      pricesByTitle.set(titleId, list);
    }
    const salePrices = new Map<string, number>();
    for (const [titleId, list] of pricesByTitle) {
      const common = commonSalePrice(list);
      if (common) salePrices.set(titleId, common.priceOre);
    }

    const levels = await query<{ title_id: string; quantity: number; last_counted_at: unknown }>(
      tx,
      sql`select title_id, quantity, last_counted_at from public.stock_levels
          where organization_id = ${org}::uuid and location_id = ${location.id}::uuid`,
    );
    const level = new Map(levels.map((l) => [l.title_id, l]));
    // Påfyllt i appen men inte framme i Awish (sändningen misslyckades): sänk inte saldot.
    const unsent = await unsentRefillTitles(tx, org, input.machineId, location.id);
    let heldBack = 0;
    // Ångrat efter Klar, men Awish visar fortfarande packen (en sändning höjer bara ett fack):
    // inget nytt uttag ur vårt lager och ingen inventering upp till Awishs antal för de
    // ångrade packen. Visar Awish inte längre packen (rättat i Awish, eller sändningen gick
    // aldrig fram) slutar ångringen vänta.
    const { held: undoHeld, skip: undoSkip } = await settleAwishUndos(tx, {
      org,
      machineId: input.machineId,
      syncedBefore: location.synced !== null && location.synced !== undefined,
      ordersComplete: input.detectGaps === true,
      at: input.at,
      wanted,
      level,
    });

    // Produktbyte: fack som bytt titel sedan förra läsningen (./product-swap).
    const syncedBefore = location.synced !== null && location.synced !== undefined;
    const channelsNow = input.products.flatMap((p) => {
      const name = comparableText(p.goodName);
      const titleId = name !== "" ? byKey.get(name.toLowerCase()) : undefined;
      return titleId && p.channel.trim() !== "" ? [{ channel: p.channel, titleId }] : [];
    });
    const prevChannels = syncedBefore
      ? await previousChannels(tx, org, input.machineId, location.id)
      : new Map<string, string[]>();
    const classified = syncedBefore
      ? classifySwaps({
          previous: prevChannels,
          current: channelsNow,
          unitsNow: new Map([...wanted].map(([titleId, w]) => [titleId, w.units])),
          levels: new Map(
            levels.map((l) => [
              l.title_id,
              { quantity: Number(l.quantity), counted: l.last_counted_at !== null },
            ]),
          ),
          syncedBefore,
          unsent,
          newTitles: createdIds,
        })
      : { swaps: [], deferred: [], renamed: [] };
    const swaps = classified.swaps;
    // Påfyllning enligt Awish: ökningen dras ur vårt lager (./refill-deduction). Köp från Nayax
    // som Awish saldo inte har visat (stillastående fack) har sänkt saldot: den delen av
    // skillnaden är ingen påfyllning (docs/nayax.md).
    const unseen = syncedBefore
      ? await salesUnseenByAwish(tx, { org, locationId: location.id, at: new Date(at) })
      : new Map<string, number>();
    const deductions = refillDeductions({
      syncedBefore,
      levels: new Map(
        levels.map((l) => [
          l.title_id,
          { quantity: Number(l.quantity), counted: l.last_counted_at !== null },
        ]),
      ),
      awish: new Map(
        [...wanted].map(([titleId, w]) => [titleId, w.units - (unseen.get(titleId) ?? 0)]),
      ),
      undone: undoHeld,
    });
    const moving = swaps.filter((w) => w.returned > 0 || w.taken > 0);
    // Automatens "Fylls på från" (ett aktivt eget lager), annars standardlagret.
    const central =
      deductions.length > 0 || swaps.length > 0
        ? ((
            await query<{ id: string | null }>(
              tx,
              sql`select private.refill_source_for(${org}::uuid, ${input.machineId}::uuid)::text as id`,
            )
          )[0]?.id ?? null)
        : null;
    if (central && (deductions.length > 0 || moving.length > 0)) {
      // Samma lås som register_refill och flytt: ett samtidigt uttag i appen köas. Låsen
      // tas i titelordning så att två automater som synkas samtidigt inte låser varandra.
      const lockOrder = [
        ...new Set([
          ...deductions.map((d) => d.titleId),
          ...moving.flatMap((w) => [w.fromTitleId, w.toTitleId]),
        ]),
      ].sort();
      for (const titleId of lockOrder) {
        await tx.execute(sql`select private.lock_own_stock(${org}::uuid, ${titleId}::uuid)`);
      }
    }
    let swapsWritten = 0;
    if (swaps.length > 0) {
      swapsWritten = await writeSwaps(tx, {
        org,
        machineId: input.machineId,
        locationId: location.id,
        sourceId: central,
        at,
        swaps,
      });
    }

    // Saknade köp (./stock-gap): en preliminär order per pack, före inventeringarna. Orderns
    // försäljningshändelse (−1) sänker saldot till Awish antal, så ingen inventering skrivs
    // för titeln och ingen påfyllning kan räknas (Awish är aldrig högre än saldot här).
    let missingSales = 0;
    if (input.detectGaps && syncedBefore) {
      const gaps = await findGaps(tx, {
        org,
        machineId: input.machineId,
        syncedBefore,
        wanted,
        fill,
        levels,
        salePrices,
        excluded: new Set([
          ...unsent,
          ...undoHeld.keys(),
          ...undoSkip,
          ...createdIds,
          ...swaps.flatMap((w) => [w.fromTitleId, w.toTitleId]),
          ...classified.renamed.flatMap((r) => [r.fromTitleId, r.toTitleId]),
          // Ett borttaget fack är ingen försäljning (titeln kan finnas kvar i ett annat fack).
          ...lostChannelTitles(prevChannels, channelsNow),
          // Saldot ändrat i appen sedan förra läsningen: Awish kanske inte visar det än
          // (utom när en sändning till Awish gick fram efteråt, se changedInAppSince).
          ...(await changedInAppSince(tx, {
            org,
            machineId: input.machineId,
            locationId: location.id,
            synced: location.synced,
            at,
            readStartedAt: (input.readStartedAt ?? input.at).toISOString(),
            levels: level,
            fill,
          })),
        ]),
        machineWaiting: classified.deferred.length > 0,
      });
      if (gaps.length > 0) {
        // Nayax (docs/nayax.md): köp från Nayax utan titel i samma automat och fönster med
        // samma belopp förklarar minskningen (de får titeln). Hämtar Lynx API automatens köp
        // just nu skapas inga preliminära order alls: köpen kommer från Nayax, och det som
        // återstår blir en vanlig inventering.
        const gapFrom =
          location.synced instanceof Date
            ? location.synced
            : new Date(String(location.synced ?? ""));
        let claimed = 0;
        const remaining: StockGap[] = [];
        for (const g of gaps) {
          const n = Number.isFinite(gapFrom.getTime())
            ? await claimUntitledNayaxOrders(tx, {
                org,
                machineId: input.machineId,
                titleId: g.titleId,
                priceOre: g.priceOre,
                from: gapFrom,
                at: new Date(at),
                limit: g.missing,
              })
            : 0;
          claimed += n;
          if (g.missing - n > 0) remaining.push({ ...g, missing: g.missing - n });
        }
        // Awish kommer ikapp: köp från Nayax som Awish saldo inte visade (och som Awish
        // stillastående antal skrev över) förklarar minskningen. De räknas redan, så ingen
        // preliminär order skapas för dem; köp utan titel med samma pris får titeln (docs/nayax.md).
        if (remaining.length > 0) {
          const behind = await overwrittenSalesUnseenByAwish(tx, {
            org,
            machineId: input.machineId,
            locationId: location.id,
            at: new Date(at),
          });
          for (let i = remaining.length - 1; i >= 0; i--) {
            const g = remaining[i]!;
            let missing = g.missing - Math.min(g.missing, behind.get(g.titleId) ?? 0);
            if (missing > 0) {
              const n = await claimUntitledNayaxOrders(tx, {
                org,
                machineId: input.machineId,
                titleId: g.titleId,
                priceOre: g.priceOre,
                from: new Date(new Date(at).getTime() - AWISH_CATCH_UP_DAYS * 86_400_000),
                at: new Date(at),
                limit: missing,
              });
              claimed += n;
              missing -= n;
            }
            if (missing > 0) remaining[i] = { ...g, missing };
            else remaining.splice(i, 1);
          }
        }
        const nayaxCovers =
          remaining.length > 0 &&
          (await nayaxCoversMachine(tx, org, input.machineId, new Date(at)));
        missingSales = nayaxCovers
          ? 0
          : await writeStockGaps(tx, {
              org,
              machineId: input.machineId,
              locationId: location.id,
              gapFrom: location.synced,
              at,
              gaps: remaining,
              names: new Map(groups.map((g) => [byKey.get(g.key)!, g.name])),
            });
        if (missingSales > 0 || claimed > 0) {
          // Saldot efter de nya försäljningshändelserna (inventeringen nedan jämför med det).
          const after = await query<{ title_id: string; quantity: number }>(
            tx,
            sql`select title_id, quantity from public.stock_levels
                where organization_id = ${org}::uuid and location_id = ${location.id}::uuid
                  and title_id in (${sql.join(
                    gaps.map((g) => sql`${g.titleId}::uuid`),
                    sql`, `,
                  )})`,
          );
          for (const r of after) {
            const l = level.get(r.title_id);
            if (l) level.set(r.title_id, { ...l, quantity: r.quantity });
          }
        }
      }
    }

    const counts: { titleId: string; quantity: number }[] = [];
    for (const [titleId, w] of wanted) {
      const l = level.get(titleId);
      if (l && l.last_counted_at !== null && unsent.has(titleId) && w.units < Number(l.quantity)) {
        heldBack += 1;
        continue;
      }
      // Ångring där Awish inte visar fler pack än saldot, utan lästa order: nästa synk avgör.
      if (undoSkip.has(titleId)) {
        heldBack += 1;
        continue;
      }
      // Ångrade pack som Awish ännu visar räknas inte in i automatens saldo.
      const undone = undoHeld.get(titleId) ?? 0;
      if (undone > 0) heldBack += 1;
      const units = w.units - undone;
      if (!l || l.last_counted_at === null || Number(l.quantity) !== units) {
        counts.push({ titleId, quantity: units });
      }
    }
    // Saldo på platsen för en titel som Awish inte listar: den finns inte i automaten.
    const absent = levels.filter((l) => !wanted.has(l.title_id));
    for (const l of absent) {
      if (Number(l.quantity) !== 0 || l.last_counted_at === null) {
        counts.push({ titleId: l.title_id, quantity: 0 });
      }
    }
    if (counts.length > 0) {
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source)
            select ${org}::uuid, ${location.id}::uuid, r.title_id, 'count', r.quantity,
                   ${at}::timestamptz, null, 'awish'
            from jsonb_to_recordset(${JSON.stringify(counts.map((c) => ({ title_id: c.titleId, quantity: c.quantity })))}::jsonb)
              as r(title_id uuid, quantity integer)`,
      );
    }

    let warehouseOut = swapsWritten;
    if (deductions.length > 0) {
      if (central) {
        await tx.execute(
          sql`insert into public.stock_events
                (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source, note)
              select ${org}::uuid, ${central}::uuid, r.title_id, 'adjustment', -r.quantity,
                     ${at}::timestamptz, null, 'awish', ${awishRefillNote(machine.code, machine.place)}
              from jsonb_to_recordset(${JSON.stringify(deductions.map((d) => ({ title_id: d.titleId, quantity: d.quantity })))}::jsonb)
                as r(title_id uuid, quantity integer)`,
        );
        warehouseOut += deductions.reduce((sum, d) => sum + d.quantity, 0);
      }
    }

    const slotsChanged = await syncSlots(tx, {
      org,
      machineId: input.machineId,
      today: machine.today,
      yesterday: machine.yesterday,
      wanted,
      absentTitleIds: absent.map((l) => l.title_id),
    });

    // Fyllnadsgraden: kapaciteten per titel enligt Awish (./slot-capacity). Väntar ett bytt fack
    // på en sändning till Awish behålls förra läsningens fack, så att bytet hittas sedan.
    if (classified.deferred.length === 0) {
      await writeSlotCapacities(tx, {
        org,
        machineId: input.machineId,
        at,
        groups,
        titleIdByKey: byKey,
      });
    }

    // Målandelen: priset per titel i automaten (salePrices ovan). En titel utan känt pris
    // behåller det sparade; en titel som inte längre står i automaten tas bort.
    const pricesChanged = await writeMachineSalePrices(tx, {
      organizationId: org,
      machineId: input.machineId,
      prices: salePrices,
      titleIds: new Set(byKey.values()),
      at: input.at,
    });

    // Kanal → titel för nästa läsnings produktbyten, även fack med kapacitet 0 (som inte får
    // någon rad i machine_slot_capacity). Väntar ett bytt fack på en sändning behålls förra.
    const channelMap =
      classified.deferred.length === 0 ? JSON.stringify(channelTitleMap(channelsNow)) : null;
    await tx.execute(
      sql`update public.stock_locations
          set awish_synced_at = ${at}::timestamptz,
              awish_fill = ${JSON.stringify(
                [...fill].map(([titleId, f]) => ({ title_id: titleId, ...f })).slice(0, 500),
              )}::jsonb,
              awish_channels = coalesce(${channelMap}::jsonb, awish_channels)
          where organization_id = ${org}::uuid and id = ${location.id}::uuid`,
    );
    return {
      counts: counts.length,
      warehouseOut,
      titlesCreated: created,
      slotsChanged,
      skipped: null,
      ...(heldBack > 0 ? { heldBack } : {}),
      ...(pricesChanged.length > 0 ? { pricesChanged: pricesChanged.length } : {}),
      ...(missingSales > 0 ? { missingSales } : {}),
      ...(swaps.length > 0 ? { swaps: swaps.length } : {}),
      ...(classified.renamed.length > 0 ? { renamed: classified.renamed.length } : {}),
      ...(classified.deferred.length > 0 ? { swapsDeferred: classified.deferred.length } : {}),
    };
  });
}

/**
 * Saknade köp i en automat (./stock-gap). Läser om organisationen är en demo (då aldrig)
 * och priset i automaten för titlar utan pris i läsningen (machine_sale_prices).
 */
async function findGaps(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    syncedBefore: boolean;
    wanted: ReadonlyMap<string, { units: number }>;
    fill: ReadonlyMap<string, { capacity: number }>;
    levels: ReadonlyArray<{ title_id: string; quantity: number; last_counted_at: unknown }>;
    salePrices: ReadonlyMap<string, number>;
    excluded: ReadonlySet<string>;
    machineWaiting: boolean;
  },
): Promise<StockGap[]> {
  const [org] = await query<{ is_demo: boolean }>(
    tx,
    sql`select is_demo from public.organizations where id = ${input.org}::uuid`,
  );
  if (!org || org.is_demo) return [];
  const levels = new Map(
    input.levels.map((l) => [
      l.title_id,
      { quantity: Number(l.quantity), counted: l.last_counted_at !== null },
    ]),
  );
  // Bara titlar som sjunkit behöver ett pris.
  const dropped = [...input.wanted].filter(([titleId, w]) => {
    const l = levels.get(titleId);
    return l !== undefined && l.counted && w.units < l.quantity;
  });
  if (dropped.length === 0) return [];
  const stored = new Map(
    (
      await query<{ title_id: string; price_ore: string | number }>(
        tx,
        sql`select title_id::text as title_id, price_ore from public.machine_sale_prices
            where organization_id = ${input.org}::uuid and machine_id = ${input.machineId}::uuid`,
      )
    ).map((r) => [r.title_id, Number(r.price_ore)]),
  );
  return detectStockGaps({
    enabled: true,
    syncedBefore: input.syncedBefore,
    machineWaiting: input.machineWaiting,
    excluded: input.excluded,
    levels,
    titles: dropped.map(([titleId, w]) => ({
      titleId,
      units: w.units,
      capacity: input.fill.get(titleId)?.capacity ?? 0,
      priceOre: input.salePrices.get(titleId) ?? stored.get(titleId) ?? null,
    })),
  });
}

/**
 * Titlar vars saldo på automatens plats ändrats i appen sedan förra läsningen: allt utom
 * försäljning (orderna) och Awishs egna inventeringar, t.ex. påfyllning, justering, inventering
 * eller flytt. Awish kanske inte visar ändringen än, så en skillnad där är ingen försäljning.
 * En ändring räknas efter sin tid (occurred_at) eller när den sparades (created_at): en
 * påfyllning från Fyll på offline sparas senare med tiden då den gjordes.
 *
 * Undantag: en sändning till Awish gick fram ('awish_push' i automation_log) efter titelns
 * senaste ändring i appen. Sändningen höjer facken till vårt saldo (./web-push, sänker
 * aldrig), så Awish visade då vårt saldo, och en minskning efteråt är ett köp (t.ex. ett köp
 * som Awish saknar direkt efter en påfyllning). Gäller bara när hela saldot fick plats i
 * facken (saldot före läsningen högst kapaciteten nu) och titeln inte är ett mystery pack
 * (ett mystery-fack med pack kvar fylls inte på), annars kan Awish vara lägre utan köp.
 */
async function changedInAppSince(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    locationId: string;
    synced: unknown;
    at: string;
    readStartedAt: string;
    levels: ReadonlyMap<string, { quantity: number }>;
    fill: ReadonlyMap<string, { capacity: number }>;
  },
): Promise<string[]> {
  const since = input.synced instanceof Date ? input.synced : new Date(String(input.synced ?? ""));
  if (!Number.isFinite(since.getTime())) return [];
  const rows = await query<{ title_id: string; pushed: boolean; mystery: boolean }>(
    tx,
    sql`with changed as (
          select e.title_id, max(e.created_at) as last_change
          from public.stock_events e
          where e.organization_id = ${input.org}::uuid and e.location_id = ${input.locationId}::uuid
            and e.kind <> 'sale' and e.source is distinct from 'awish'
            and (
              (e.occurred_at > ${since.toISOString()}::timestamptz
               and e.occurred_at <= ${input.at}::timestamptz)
              -- Sparad efter förra läsningen men med en tidigare tid (Fyll på offline): också
              -- en ändring. Förra läsningens transaktion satte platsens updated_at.
              or e.created_at > (
                select l.updated_at from public.stock_locations l
                where l.organization_id = ${input.org}::uuid and l.id = ${input.locationId}::uuid
              )
            )
          group by e.title_id
        )
        select c.title_id::text as title_id,
               exists (
                 select 1 from public.automation_log a
                 where a.organization_id = ${input.org}::uuid
                   and a.machine_id = ${input.machineId}::uuid
                   and a.kind = 'awish_push'
                   and a.created_at > c.last_change
                   -- Loggad innan läsningen började: Awish svar har sändningen med.
                   and a.occurred_at < ${input.readStartedAt}::timestamptz
               ) as pushed,
               exists (
                 select 1 from public.mystery_recipes r
                 where r.organization_id = ${input.org}::uuid and r.title_id = c.title_id
               ) as mystery
        from changed c`,
  );
  return rows
    .filter((r) => {
      if (!r.pushed || r.mystery) return true;
      const book = input.levels.get(r.title_id)?.quantity;
      const capacity = input.fill.get(r.title_id)?.capacity ?? 0;
      return book === undefined || Number(book) > capacity;
    })
    .map((r) => r.title_id);
}

/** Datakällan "Saknade köp (från saldot)" för organisationen; skapas första gången. */
export async function stockGapSourceId(tx: Tx, org: string): Promise<string> {
  const find = async () =>
    (
      await query<{ id: string }>(
        tx,
        sql`select id::text as id from public.data_sources
            where organization_id = ${org}::uuid and provider = 'awish_stock_gap'`,
      )
    )[0]?.id;
  const found = await find();
  if (found) return found;
  // Namnet kan (i teorin) vara upptaget av en annan datakälla: då med ett tillägg.
  for (const name of [STOCK_GAP_SOURCE_NAME, `${STOCK_GAP_SOURCE_NAME} · Awish`]) {
    await tx.execute(
      sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
          select o.id, 'awish_stock_gap', ${name}, o.timezone
          from public.organizations o where o.id = ${org}::uuid
          on conflict do nothing`,
    );
    const id = await find();
    if (id) return id;
  }
  throw new Error("Datakällan för saknade köp kunde inte skapas.");
}

/**
 * Preliminära order för saknade köp: en per pack, med tiden för läsningen, priset i automaten
 * och betalsättet kort (Awish missar köp med kort; kontanter finns inte i automaterna).
 * Ordernumret är bestämt av läsningen (stockGapExternalId), så en omkörning skapar inget nytt.
 * Returnerar antalet nya order.
 */
async function writeStockGaps(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    locationId: string;
    gapFrom: unknown;
    at: string;
    gaps: readonly StockGap[];
    names: ReadonlyMap<string, string>;
  },
): Promise<number> {
  if (input.gaps.length === 0) return 0;
  const from =
    input.gapFrom instanceof Date ? input.gapFrom : new Date(String(input.gapFrom ?? ""));
  if (!Number.isFinite(from.getTime()) || from.getTime() > Date.parse(input.at)) return 0;
  const sourceId = await stockGapSourceId(tx, input.org);
  const rows = input.gaps.flatMap((g) =>
    Array.from({ length: g.missing }, (_, i) => ({
      external_id: stockGapExternalId(input.locationId, g.titleId, input.at, i),
      raw_title: (input.names.get(g.titleId) ?? "Okänd vara").slice(0, 200),
      title_id: g.titleId,
      amount_ore: g.priceOre,
    })),
  );
  const inserted = await query<{ id: string }>(
    tx,
    sql`insert into public.orders
          (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
           amount_ore, payment_method, machine_id, source_hash, stock_gap_from)
        select ${input.org}::uuid, ${sourceId}::uuid, r.external_id, r.raw_title, r.title_id,
               ${input.at}::timestamptz, r.amount_ore, 'Card', ${input.machineId}::uuid,
               md5(r.external_id), ${from.toISOString()}::timestamptz
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          as r(external_id text, raw_title text, title_id uuid, amount_ore bigint)
        on conflict (organization_id, data_source_id, external_id) do nothing
        returning id`,
  );
  return inserted.length;
}

/** Högsta antal fack som sparas per automat (stock_locations.awish_channels). */
const MAX_CHANNELS = 500;

/**
 * Kanal → titel för facken nu (stock_locations.awish_channels). Kanalen trimmas och kortas till
 * 40 tecken; två rader med samma kanal: den första gäller (som classifySwaps). Ren funktion.
 */
export function channelTitleMap(
  channels: readonly { channel: string; titleId: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const c of channels) {
    const key = c.channel.trim().slice(0, 40);
    if (key === "" || key in out) continue;
    if (n >= MAX_CHANNELS) break;
    out[key] = c.titleId;
    n += 1;
  }
  return out;
}

/** Titel → kanaler ur stock_locations.awish_channels ({"A3": title_id}). Ren funktion. */
export function channelsByTitle(map: unknown): Map<string, string[]> | null {
  if (map === null || typeof map !== "object" || Array.isArray(map)) return null;
  const out = new Map<string, string[]>();
  for (const [channel, titleId] of Object.entries(map as Record<string, unknown>)) {
    if (typeof titleId !== "string" || channel.trim() === "") continue;
    const list = out.get(titleId) ?? [];
    list.push(channel);
    out.set(titleId, list);
  }
  return out;
}

/**
 * Förra läsningens fack per titel, före den här läsningen: stock_locations.awish_channels (alla
 * fack, även med kapacitet 0). Automater som inte lästs sedan kolumnen kom till har den inte:
 * då facken i machine_slot_capacity (bara titlar med kapacitet > 0), som förut.
 */
async function previousChannels(
  tx: Tx,
  org: string,
  machineId: string,
  locationId: string,
): Promise<Map<string, string[]>> {
  const [loc] = await query<{ channels: unknown }>(
    tx,
    sql`select awish_channels as channels from public.stock_locations
        where organization_id = ${org}::uuid and id = ${locationId}::uuid`,
  );
  const fromLocation = channelsByTitle(loc?.channels ?? null);
  if (fromLocation) return fromLocation;
  const rows = await query<{ title_id: string; channels: string[] | null }>(
    tx,
    sql`select title_id::text as title_id, channels from public.machine_slot_capacity
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  return new Map(rows.map((r) => [r.title_id, Array.isArray(r.channels) ? r.channels : []]));
}

/**
 * Skriver bytena (./product-swap): den gamla titelns pack flyttas tillbaka till lagret
 * (transfer_out på automaten, transfer_in i lagret, samma grupp; source null, eftersom
 * stock_events_source_check bara tillåter 'awish' på inventering och negativ justering, och
 * noteringen "Produktbyte …" visar varifrån flytten kom), den nya titelns pack dras
 * ur lagret (adjustment), och bytet loggas i product_swaps. Allt med tiden för läsningen, före
 * inventeringarna. Utan eget lager flyttas inget, men bytet loggas. Returnerar pack ur lagret.
 */
async function writeSwaps(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    locationId: string;
    sourceId: string | null;
    at: string;
    swaps: readonly ProductSwap[];
  },
): Promise<number> {
  const { org, at } = input;
  const ids = [...new Set(input.swaps.flatMap((w) => [w.fromTitleId, w.toTitleId]))];
  const names = new Map(
    (
      await query<{ id: string; name: string }>(
        tx,
        sql`select id::text as id, name from public.titles
            where organization_id = ${org}::uuid
              and id = any (array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid))`,
      )
    ).map((r) => [r.id, r.name]),
  );
  let taken = 0;
  for (const w of input.swaps) {
    const note = swapNote(
      w.channel,
      names.get(w.fromTitleId) ?? "?",
      names.get(w.toTitleId) ?? "?",
    );
    const [logged] = await query<{ id: string }>(
      tx,
      sql`insert into public.product_swaps
            (organization_id, machine_id, channel, from_title_id, to_title_id, returned_units,
             taken_units, source_location_id, transfer_group_id, occurred_at)
          values (${org}::uuid, ${input.machineId}::uuid, ${w.channel.slice(0, 20)},
                  ${w.fromTitleId}::uuid, ${w.toTitleId}::uuid,
                  ${input.sourceId ? w.returned : 0}, ${input.sourceId ? w.taken : 0},
                  ${input.sourceId}::uuid,
                  ${input.sourceId && w.returned > 0 ? sql`gen_random_uuid()` : sql`null`},
                  ${at}::timestamptz)
          on conflict (organization_id, machine_id, channel, occurred_at) do nothing
          returning transfer_group_id::text as id`,
    );
    // En andra synk med samma tid skriver inget nytt.
    if (!logged || !input.sourceId) continue;
    if (w.returned > 0 && logged.id) {
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by,
               source, transfer_group_id, note)
            values
              (${org}::uuid, ${input.locationId}::uuid, ${w.fromTitleId}::uuid, 'transfer_out',
               ${-w.returned}, ${at}::timestamptz, null, null, ${logged.id}::uuid, ${note}),
              (${org}::uuid, ${input.sourceId}::uuid, ${w.fromTitleId}::uuid, 'transfer_in',
               ${w.returned}, ${at}::timestamptz, null, null, ${logged.id}::uuid, ${note})`,
      );
    }
    if (w.taken > 0) {
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by,
               source, note)
            values (${org}::uuid, ${input.sourceId}::uuid, ${w.toTitleId}::uuid, 'adjustment',
                    ${-w.taken}, ${at}::timestamptz, null, 'awish', ${note})`,
      );
      taken += w.taken;
    }
  }
  return taken;
}

/** Sortimentet (machine_slots) från Awish fack. Sant om något ändrades. */
async function syncSlots(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    today: string;
    yesterday: string;
    wanted: ReadonlyMap<string, { slots: number; channels: string[] }>;
    absentTitleIds: readonly string[];
  },
): Promise<boolean> {
  const { org, machineId, today } = input;
  // Den genomförda sortimentsändringens fackfördelning följs upp: skriv inte över den.
  const [locked] = await query<{ on: string | null }>(
    tx,
    sql`select max(implemented_on)::text as on from public.assortment_changes
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  if (locked?.on && locked.on >= today) return false;

  const periods = await query<{
    title_id: string;
    slots: number;
    valid_from: string;
    valid_to: string | null;
  }>(
    tx,
    sql`select title_id, slots, valid_from::text as valid_from, valid_to::text as valid_to
        from public.machine_slots
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  const current = new Map<string, number>();
  // En planerad fackfördelning (Marknad, från ett senare datum) lämnas orörd: dagens
  // perioder slutar dagen före den.
  let nextPlan: string | null = null;
  for (const p of periods) {
    if (p.valid_from > today) {
      if (nextPlan === null || p.valid_from < nextPlan) nextPlan = p.valid_from;
    } else if (p.valid_to === null || p.valid_to >= today) {
      current.set(p.title_id, Number(p.slots));
    }
  }
  const lines = [...input.wanted.entries()].map(([titleId, w]) => ({
    title_id: titleId,
    slots: Math.min(100, Math.max(1, w.slots)),
    note: w.channels.length > 0 ? `Awish: ${w.channels.join(", ")}`.slice(0, 2000) : "Awish",
  }));
  const same =
    current.size === lines.length && lines.every((l) => current.get(l.title_id) === l.slots);

  let changed = false;
  if (!same) {
    changed = true;
    await tx.execute(
      sql`delete from public.machine_slots
          where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
            and valid_from = ${today}::date`,
    );
    await tx.execute(
      sql`update public.machine_slots set valid_to = ${input.yesterday}::date
          where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
            and valid_from < ${today}::date and (valid_to is null or valid_to >= ${today}::date)`,
    );
    await tx.execute(
      sql`insert into public.machine_slots
            (organization_id, machine_id, title_id, slots, valid_from, valid_to, note)
          select ${org}::uuid, ${machineId}::uuid, r.title_id, r.slots, ${today}::date,
                 ${nextPlan}::date - 1, r.note
          from jsonb_to_recordset(${JSON.stringify(lines)}::jsonb)
            as r(title_id uuid, slots integer, note text)`,
    );
  }

  // Sålda i automaten, inte i Awish och utan någon period (efter ersättningen ovan):
  // avslutad period i går, så att titeln räknas som utgången och inte som tom.
  const withPeriod = new Set(
    (
      await query<{ title_id: string }>(
        tx,
        sql`select distinct title_id from public.machine_slots
            where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
      )
    ).map((r) => r.title_id),
  );
  const closeIds = input.absentTitleIds.filter(
    (id) => !withPeriod.has(id) && !input.wanted.has(id),
  );
  if (closeIds.length > 0) {
    changed = true;
    await tx.execute(
      sql`insert into public.machine_slots
            (organization_id, machine_id, title_id, slots, valid_from, valid_to, note)
          select ${org}::uuid, ${machineId}::uuid, r.id::uuid, 1, ${input.yesterday}::date,
                 ${input.yesterday}::date, 'Awish: inte i automaten'
          from jsonb_array_elements_text(${JSON.stringify(closeIds)}::jsonb) as r(id)
          on conflict do nothing`,
    );
  }
  return changed;
}

/** Open API får så här lång tid per automat när webbpanelen finns som reserv. */
export const GRPC_WITH_FALLBACK_MS = 8_000;
/** Uppdatera i Fyll på (någon väntar): Open API får så här lång tid per automat. */
export const GRPC_INTERACTIVE_MS = 5_000;
/** Så många Open API-fel i rad (nere, tidsgräns) innan resten går direkt till webbpanelen. */
export const GRPC_ERRORS_TO_TRIP = 2;
/**
 * Ett tomt svar för en automat som har fack godtas när förra lyckade läsningen är så här
 * gammal (facken har troligen verkligen tagits bort i Awish) och webbpanelen, när den finns,
 * också svarar tomt.
 */
export const EMPTY_ACCEPT_AFTER_MS = 60 * 60_000;

/** Fel som räknas som att Open API inte fungerar (nere, tidsgräns, internt fel …). */
function grpcDown(error: AwishApiError): boolean {
  return (
    error.kind === "server" ||
    error.kind === "unavailable" ||
    error.kind === "timeout" ||
    error.kind === "auth" ||
    error.kind === "changed"
  );
}

/**
 * Slår in-run-brytaren till direkt? Internt fel (gRPC 13, som 24 nov. 2026), nekad inloggning
 * och ändrat API gör det. Nere och tidsgräns först efter GRPC_ERRORS_TO_TRIP fel i rad, så att
 * en kort hicka inte flyttar alla läsningar till webbpanelen i 15 minuter.
 */
function grpcTrips(error: AwishApiError, inRow: number, after = GRPC_ERRORS_TO_TRIP): boolean {
  if (error.kind === "server" || error.kind === "auth" || error.kind === "changed") return true;
  return grpcDown(error) && inRow >= after;
}

function errorDetail(error: AwishApiError): string {
  return `${error.kind} ${error.grpcCode ?? "-"} ${(error.technical ?? "").slice(0, 160)}`.trim();
}

/** Automaten lästes men har inga fack i Awish: tiden sätts och facken töms (bara visningen). */
async function markReadEmpty(db: Db, orgId: string, machineId: string, at: Date): Promise<void> {
  await db.execute(
    sql`update public.stock_locations
        set awish_synced_at = ${at.toISOString()}::timestamptz, awish_fill = '[]'::jsonb
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          and kind = 'machine' and archived_at is null`,
  );
}

/** Tomt svar för en automat som hade fack förra gången: inte att lita på. */
function emptyReadError(): AwishApiError {
  return new AwishApiError(
    "invalid_response",
    "Awish svarade utan fack för en automat som har fack. Förra läsningen behålls.",
  );
}

/**
 * Läser facken för alla kopplade automater i källan och sparar dem. Respekterar
 * körningens tidsgräns (deadlineAt): automater som inte hinns med tas nästa gång.
 *
 * Reservvägen (webbpanelen, ./stock-web-fallback): finns en sparad webbinloggning får Open API
 * högst GRPC_WITH_FALLBACK_MS per försök (ett snabbt nytt försök när Awish är nere); svarar
 * den inte (internt fel, nere, tidsgräns, inloggning) läses samma fack via webbpanelen. Vid
 * internt fel, eller två fel i rad (nere, tidsgräns; även automaterna och orderna i samma
 * körning räknas), hoppas Open API över för resten av automaterna, och brytaren (health.ts)
 * öppnas i 15 minuter: nästa körningar går direkt till webbpanelen, och efter tiden provas
 * Open API på första automaten. Ett tomt svar för en automat som hade fack förra gången
 * sparas inte (förra läsningen behålls), utom när det har hållit i sig i en timme (och
 * webbpanelen också svarar tomt, när den finns). Hälsan för vägen "stock" sparas efter körningen.
 */
export async function syncSourceStock(
  db: Db,
  api: AwishApi,
  source: { id: string; organization_id: string },
  opts: {
    now: () => Date;
    deadlineAt: number;
    fallback?: StockFallback | null;
    /** Spara hälsan och brytaren (standard ja). */
    health?: boolean;
    /**
     * Jämför webbpanelens fack-id med Open API:s en gång per dygn (Gratis-pack, se
     * verifyWebIds). Bara synken, inte Uppdatera i Fyll på.
     */
    verifyWebIds?: boolean;
    /**
     * Open API-fel i rad tidigare i samma körning (automaterna, orderna). Når de
     * GRPC_ERRORS_TO_TRIP går facken direkt till webbpanelen och brytaren öppnas.
     */
    grpcErrorsBefore?: number;
    /**
     * Någon väntar på svaret (Uppdatera i Fyll på): Open API får GRPC_INTERACTIVE_MS och
     * första felet räcker för att gå till webbpanelen.
     */
    interactive?: boolean;
    /**
     * Orderna lästes färdigt i samma körning: räkna saknade köp (./stock-gap). Bara synken
     * (sync.ts); Uppdatera i Fyll på läser inga order.
     */
    detectGaps?: boolean;
    /**
     * Awish order i körningen som lämnade ut en vara utan försäljning (testköp, hämtkod,
     * gratis). En automat med en sådan sedan förra läsningen räknar inga saknade köp.
     */
    nonSaleVends?: readonly AwishVend[];
  },
): Promise<AwishStockSummary> {
  const fallback =
    opts.fallback === undefined
      ? webStockFallback(db, source.organization_id, {
          deadlineAt: opts.deadlineAt,
          now: opts.now,
        })
      : opts.fallback;
  const health = opts.health !== false;
  const machines = await query<{
    external_id: string;
    machine_id: string;
    had_slots: boolean;
    synced_at: Date | string | null;
  }>(
    db,
    sql`select sm.external_id, sm.machine_id::text as machine_id,
               coalesce(jsonb_typeof(l.awish_fill) = 'array'
                        and jsonb_array_length(l.awish_fill) > 0, false) as had_slots,
               l.awish_synced_at as synced_at
        from public.source_machines sm
        join public.machines m on m.organization_id = sm.organization_id and m.id = sm.machine_id
        left join public.stock_locations l
          on l.organization_id = sm.organization_id and l.machine_id = sm.machine_id
        where sm.organization_id = ${source.organization_id}::uuid
          and sm.data_source_id = ${source.id}::uuid
          and sm.machine_id is not null
          and sm.external_id ~ '^[0-9]{1,30}$'
          -- Automaten kör vår egen app: då är den sanningen om facken. Awish visar bara det
          -- antal som gällde före bytet, och skillnaden blev påhittade "saknade köp".
          and not exists (
            select 1 from public.kiosk_devices d
            where d.organization_id = sm.organization_id and d.machine_id = sm.machine_id
              and d.confirmed_at is not null and d.revoked_at is null)
        -- Den som lästes längst sedan först: hinns inte alla med fortsätter nästa körning där.
        order by l.awish_synced_at asc nulls first, sm.external_id`,
  );
  let grpcError: AwishApiError | null = null;
  const hasFallback =
    fallback !== null && machines.length > 0 && (await (fallback.available?.() ?? true));
  // Brytaren: Open API felade nyss, gå direkt till webbpanelen (bara när den finns).
  let skipGrpc =
    hasFallback && health && (await breakerOpen(db, source.id, "stock", "open_api", opts.now()));
  // Automaterna och orderna svarade inte i samma körning: Open API hänger eller är nere.
  let grpcInRow = Math.max(0, opts.grpcErrorsBefore ?? 0);
  let tripped = false;
  if (hasFallback && !skipGrpc && grpcInRow >= GRPC_ERRORS_TO_TRIP) {
    skipGrpc = true;
    tripped = true;
    grpcError = new AwishApiError(
      "timeout",
      "Awish Open API svarade inte på automaterna eller orderna.",
      4,
    );
  }
  // Med reserv: högst 8 s per försök, ett snabbt nytt försök om Awish är nere (inte efter en
  // tidsgräns, då är tiden redan använd) och inget nytt försök vid internt fel.
  const grpcCall = hasFallback
    ? {
        timeoutMs: opts.interactive ? GRPC_INTERACTIVE_MS : GRPC_WITH_FALLBACK_MS,
        attempts: opts.interactive ? 1 : 2,
        retryServer: false,
        retryTimeout: false,
      }
    : undefined;
  const tripAfter = opts.interactive ? 1 : GRPC_ERRORS_TO_TRIP;
  const nowMs = opts.now().getTime();
  /** Är förra lyckade läsningen så gammal att ett tomt svar ska godtas? */
  const emptyAccepted = (syncedAt: Date | string | null) => {
    if (syncedAt === null) return true;
    const t = (syncedAt instanceof Date ? syncedAt : new Date(syncedAt)).getTime();
    return !Number.isFinite(t) || nowMs - t >= EMPTY_ACCEPT_AFTER_MS;
  };

  let read = 0;
  let viaWeb = 0;
  let counts = 0;
  let warehouseOut = 0;
  let missingSales = 0;
  let titlesCreated = 0;
  let failed = 0;
  let deferred = 0;
  let firstError: string | undefined;
  let webError: AwishApiError | null = null;
  let lastError: unknown = null;
  /** En automat som Open API läste (för id-kontrollen). */
  let sample: { externalId: string; products: AwishProduct[] } | null = null;

  const viaFallback = async (externalId: string): Promise<AwishProduct[] | null> => {
    if (!hasFallback || !fallback) return null;
    if (opts.deadlineAt - opts.now().getTime() < AWISH_MIN_CALL_MS) return null;
    try {
      return await fallback(externalId);
    } catch (error) {
      if (error instanceof AwishApiError) webError ??= error;
      lastError = error;
      return null;
    }
  };

  for (const [index, m] of machines.entries()) {
    if (opts.deadlineAt - opts.now().getTime() < STOCK_MIN_LEFT_MS) {
      deferred = machines.length - index;
      break;
    }
    try {
      const readStartedAt = opts.now();
      let products: AwishProduct[] | null = null;
      let web = false;
      /** Båda vägarna svarade tomt (Open API och webbpanelen). */
      let bothEmpty = false;
      if (!skipGrpc) {
        try {
          products = await api.products(m.external_id, grpcCall);
          grpcInRow = 0;
          if (sample === null && products.length > 0)
            sample = { externalId: m.external_id, products };
          // Tomt svar för en automat som har fack: prova webbpanelen innan det godtas.
          if (products.length === 0 && m.had_slots) {
            const viaWebNow = await viaFallback(m.external_id);
            if (viaWebNow && viaWebNow.length > 0) {
              products = viaWebNow;
              web = true;
            } else if (viaWebNow) {
              bothEmpty = true;
            }
          }
        } catch (error) {
          if (!(error instanceof AwishApiError)) throw error;
          if (error.kind !== "budget") {
            grpcError ??= error;
            lastError = error;
            if (grpcDown(error)) grpcInRow += 1;
            // In-run-brytaren: resten av automaterna går direkt till webbpanelen.
            if (grpcTrips(error, grpcInRow, tripAfter)) {
              skipGrpc = true;
              tripped = true;
            }
          }
          products = await viaFallback(m.external_id);
          if (!products) throw error;
          web = true;
          console.warn(`[awish] facken för automat ${m.external_id} lästes via webbpanelen`);
        }
      } else {
        products = await viaFallback(m.external_id);
        if (!products) {
          throw webError ?? grpcError ?? new AwishApiError("unavailable", "Awish svarar inte.");
        }
        web = true;
      }
      // Tomt godtas först när det har hållit i sig (förra lyckade läsningen är äldre än en
      // timme) och, med reserv, när webbpanelen också svarar tomt: då är facken verkligen
      // borttagna i Awish och saldot ska rensas.
      const acceptEmpty = emptyAccepted(m.synced_at) && (bothEmpty || !hasFallback);
      if (products.length === 0 && m.had_slots && !acceptEmpty) {
        throw emptyReadError();
      }
      if (products.length === 0) {
        // Automaten har inga fack i Awish (ny, eller facken borttagna): läst, men inget att
        // spara. Tiden sätts ändå, så att den inte ser oläst ut (vakten, Hem). Saldot i
        // Binderlab rörs inte (ägaren ser det i Lager).
        await markReadEmpty(db, source.organization_id, m.machine_id, opts.now());
        read += 1;
        if (web) viaWeb += 1;
        continue;
      }
      const r = await applyMachineStock(db, {
        organizationId: source.organization_id,
        dataSourceId: source.id,
        machineId: m.machine_id,
        products,
        at: opts.now(),
        readStartedAt,
        detectGaps:
          opts.detectGaps === true &&
          !nonSaleVendSince(
            opts.nonSaleVends ?? [],
            m.external_id,
            m.synced_at === null
              ? null
              : m.synced_at instanceof Date
                ? m.synced_at
                : new Date(m.synced_at),
          ),
      });
      if (r.skipped === null) {
        read += 1;
        if (web) viaWeb += 1;
      }
      counts += r.counts;
      warehouseOut += r.warehouseOut;
      missingSales += r.missingSales ?? 0;
      titlesCreated += r.titlesCreated;
    } catch (error) {
      if (error instanceof AwishApiError && error.kind === "budget") {
        deferred = machines.length - index;
        break;
      }
      failed += 1;
      lastError = error;
      if (error instanceof AwishApiError) {
        const detail = errorDetail(error);
        firstError ??= `awish: ${detail}`;
        console.warn(`[awish] saldot kunde inte läsas för automat ${m.external_id}: ${detail}`);
      } else {
        firstError ??= `spara: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
        console.error("[awish] saldot kunde inte sparas", error);
      }
    }
  }

  // Webbpanelen nekade inloggningen eller har ändrat sig: logga inte in igen på 6 timmar.
  const webErr = webError as AwishApiError | null;
  const grpcErr = grpcError as AwishApiError | null;
  if (health && firstError === undefined && webErr === null && grpcErr !== null) {
    firstError = `awish: ${errorDetail(grpcErr)}`;
  }
  if (health && machines.length > 0) {
    const now = opts.now();
    // Brytaren för Open API behövs bara när det finns en reserv att gå till. Utan reserv (t.ex.
    // webbpanelens brytare är öppen) skrivs den inte, så att den inte ersätter webbpanelens.
    if (hasFallback && grpcErr && tripped) {
      await openBreaker(db, source.id, "stock", "open_api", grpcErr.kind, now);
    }
    // Ingen automat hanns med (tiden tog slut innan facken): räknas som att lagret inte
    // lästes, så att vakten larmar om det håller i sig (inte tyst).
    const allDeferred = read === 0 && failed === 0 && deferred > 0;
    const route =
      viaWeb > 0
        ? "webbpanelen"
        : read > 0
          ? "open_api"
          : failed > 0 || allDeferred
            ? "senast_kanda"
            : null;
    if (route !== null) {
      await recordPathResult(db, {
        organizationId: source.organization_id,
        dataSourceId: source.id,
        path: "stock",
        route,
        ok: read > 0,
        // Lästes något: felet som gjorde att en väg inte räckte (Open API, tomt svar). Lästes
        // inget: helst webbpanelens fel (reserven var sista utvägen), annars Open API:s.
        error:
          read > 0
            ? (grpcErr ?? lastError ?? undefined)
            : allDeferred
              ? (grpcErr ??
                new AwishApiError(
                  "budget",
                  "Tiden räckte inte till att läsa lagret i automaterna.",
                ))
              : (webErr ?? grpcErr ?? lastError),
        now,
      });
    }
    if (
      webErr &&
      (webErr.kind === "auth" || webErr.kind === "changed" || webErr.kind === "rate_limited")
    ) {
      await openBreaker(db, source.id, "stock", "webbpanelen", webErr.kind, now);
    }
    const s = sample as { externalId: string; products: AwishProduct[] } | null;
    if (opts.verifyWebIds && s && hasFallback && fallback && !webErr) {
      await verifyWebIds(db, source, fallback, s, now, opts.deadlineAt);
    }
  }
  return {
    machines: machines.length,
    read,
    counts,
    warehouseOut,
    titlesCreated,
    failed,
    deferred,
    ...(viaWeb > 0 ? { viaWeb } : {}),
    ...(missingSales > 0 ? { missingSales } : {}),
    ...(firstError ? { error: firstError } : {}),
    at: opts.now().toISOString(),
  };
}

/** Id-kontrollen görs högst så här ofta. */
export const WEB_IDS_CHECK_MS = 24 * 3_600_000;

/** Samma fack (id och kanal) i båda listorna? Ren funktion. */
export function sameSlotIds(a: readonly AwishProduct[], b: readonly AwishProduct[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const key = (p: AwishProduct) => `${p.id}\u0000${p.channel}`;
  const left = new Set(a.map(key));
  return b.every((p) => left.has(key(p)));
}

/**
 * Gratis-pack: webbpanelens fack-id måste vara Open API:s product_id för att en kod ska kunna
 * skapas från fack som lästs via webbpanelen. En gång per dygn, när Open API fungerar, läses
 * en automat även via webbpanelen och id:na jämförs. Samma: web_ids_verified_at sätts.
 * Olika: den tas bort, så att inga koder skapas via webbpanelen. Kastar inte.
 */
async function verifyWebIds(
  db: Db,
  source: { id: string; organization_id: string },
  fallback: StockFallback,
  sample: { externalId: string; products: AwishProduct[] },
  now: Date,
  deadlineAt: number,
): Promise<void> {
  try {
    const last = await webIdsVerifiedAt(db, source.id);
    if (last && now.getTime() - last.getTime() < WEB_IDS_CHECK_MS) return;
    if (deadlineAt - now.getTime() < STOCK_MIN_LEFT_MS) return;
    const web = await fallback(sample.externalId);
    if (!web) return;
    const ids = { organizationId: source.organization_id, dataSourceId: source.id, now };
    if (sameSlotIds(sample.products, web)) {
      await markWebIdsVerified(db, ids);
    } else {
      console.warn(
        "[awish] webbpanelens fack-id skiljer sig från Open API:s; inga koder via panelen",
      );
      await clearWebIdsVerified(db, ids);
    }
  } catch {
    console.warn("[awish] id-kontrollen mot webbpanelen kunde inte göras");
  }
}
