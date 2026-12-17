/**
 * Prisvakten för Vndy-automater (reglerna i ./price-guard-model.ts).
 *
 * Efter varje läsning av facken (./sync.ts) jämförs priset i varje fack med titelns
 * inköpspris (purchase_price_periods, dagens affärsdatum i organisationens tidszon) och med
 * titelns vanliga pris i de andra automaterna (machine_sale_prices). Ett fack som säljer
 * under inköpspriset, eller högst hälften av det vanliga priset, blir ett larm
 * (public.alerts, typen price_guard, nyckeln 'price_guard:<automat>:<fack>') för ägare och
 * admin, på Drift och i Att göra. Larmets rubrik och text har inga belopp (läsaren ser
 * systemlarmen); beloppen visas bara på automatens sida för ägare och admin.
 *
 * Larmet stängs när facket inte längre avviker: nytt pris, ny vara, facket borta eller dolt,
 * eller "OK, avsiktligt" (public.vndy_price_acks) för just den varan och det priset.
 *
 * Inget stoppas i automaten och vakten skriver inget till Vndy (priset ändras med
 * ./price-set.ts, som läser facken igen efteråt så att larmet stängs direkt). Antalet i facken används inte, så
 * en nollning eller påfyllning ger aldrig ett larm. Kastar aldrig (synken ska inte stoppas).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { raiseAndNotify, safely } from "@/server/monitoring/failures";

import {
  PRICE_GUARD_RULE,
  priceFlags,
  priceGuardDetail,
  priceGuardKey,
  priceGuardLink,
  priceGuardTitle,
  type GuardLane,
  type PriceAck,
  type PriceFlag,
} from "./price-guard-model";
import { query } from "./source";

export interface PriceGuardState {
  readonly code: string;
  readonly archived: boolean;
  readonly lanes: readonly GuardLane[];
  readonly acks: ReadonlyMap<number, PriceAck>;
  readonly flags: readonly PriceFlag[];
  /** Titelns inköpspris (öre) i dag, per titel. */
  readonly unitCostByTitle: ReadonlyMap<string, number>;
  /** Titelns priser i organisationens andra automater (öre), per titel. */
  readonly otherPrices: ReadonlyMap<string, readonly number[]>;
}

/**
 * Läser facken, inköpspriserna, de vanliga priserna och godkännandena för automaten och ger
 * facken som avviker. Fungerar som systemroll och som ägare/admin (RLS).
 */
export async function loadPriceGuard(
  db: Db | Tx,
  org: string,
  machineId: string,
  at: Date,
): Promise<PriceGuardState | null> {
  const [machine] = await query<{ code: string | null; name: string; archived: boolean }>(
    db,
    sql`select m.code, m.name, (m.archived_at is not null) as archived
        from public.machines m
        where m.organization_id = ${org}::uuid and m.id = ${machineId}::uuid`,
  );
  if (!machine) return null;
  const rows = await query<{
    slot_no: number;
    product_id: string | null;
    title_id: string | null;
    price_ore: unknown;
    hidden: boolean;
  }>(
    db,
    sql`select l.slot_no, l.product_id, p.title_id::text as title_id, l.price_ore, l.hidden
        from public.vndy_lanes l
        join public.source_machines sm
          on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
        left join public.vndy_products p
          on p.organization_id = l.organization_id and p.data_source_id = l.data_source_id
         and p.product_id = l.product_id
        where l.organization_id = ${org}::uuid and sm.machine_id = ${machineId}::uuid`,
  );
  const lanes: GuardLane[] = rows.map((r) => ({
    slotNo: Number(r.slot_no),
    productId: r.product_id,
    titleId: r.title_id,
    priceOre: r.price_ore === null || r.price_ore === undefined ? null : Number(r.price_ore),
    hidden: r.hidden === true,
  }));
  const titleIds = [...new Set(lanes.map((l) => l.titleId).filter((t): t is string => !!t))];
  const titlesJson = JSON.stringify(titleIds);
  const costs = titleIds.length
    ? await query<{ title_id: string; unit_cost_ore: unknown }>(
        db,
        sql`select p.title_id::text as title_id, p.unit_cost_ore
            from public.purchase_price_periods p
            join public.organizations o on o.id = p.organization_id
            where p.organization_id = ${org}::uuid
              and p.title_id in (select (e #>> '{}')::uuid
                                 from jsonb_array_elements(${titlesJson}::jsonb) e)
              and p.valid_from <= (${at.toISOString()}::timestamptz at time zone o.timezone)::date
              and (p.valid_to is null
                   or p.valid_to >= (${at.toISOString()}::timestamptz at time zone o.timezone)::date)`,
      )
    : [];
  const others = titleIds.length
    ? await query<{ title_id: string; price_ore: unknown }>(
        db,
        sql`select s.title_id::text as title_id, s.price_ore
            from public.machine_sale_prices s
            join public.machines m on m.organization_id = s.organization_id and m.id = s.machine_id
            where s.organization_id = ${org}::uuid and s.machine_id <> ${machineId}::uuid
              and m.archived_at is null
              and s.title_id in (select (e #>> '{}')::uuid
                                 from jsonb_array_elements(${titlesJson}::jsonb) e)`,
      )
    : [];
  const ackRows = await query<{ slot_no: number; product_id: string; price_ore: unknown }>(
    db,
    sql`select slot_no, product_id, price_ore from public.vndy_price_acks
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  const unitCost = new Map(costs.map((c) => [c.title_id, Number(c.unit_cost_ore)]));
  const otherPrices = new Map<string, number[]>();
  for (const o of others) {
    const list = otherPrices.get(o.title_id) ?? [];
    list.push(Number(o.price_ore));
    otherPrices.set(o.title_id, list);
  }
  const acks = new Map<number, PriceAck>(
    ackRows.map((a) => [
      Number(a.slot_no),
      { slotNo: Number(a.slot_no), productId: a.product_id, priceOre: Number(a.price_ore) },
    ]),
  );
  return {
    code: machine.code?.trim() || machine.name,
    archived: machine.archived === true,
    lanes,
    acks,
    flags: machine.archived ? [] : priceFlags(lanes, unitCost, otherPrices, acks),
    unitCostByTitle: unitCost,
    otherPrices,
  };
}

/** Stänger automatens öppna prislarm utom nycklarna i `keep`. Ger antalet stängda. */
export async function resolvePriceGuard(
  db: Db,
  org: string,
  machineId: string,
  keep: ReadonlySet<string> = new Set(),
  now: Date = new Date(),
): Promise<number> {
  const rows = Array.from(
    await db.execute<{ id: string }>(sql`
      update public.alerts
      set status = 'closed', closed_at = ${now.toISOString()}::timestamptz
      where organization_id = ${org}::uuid
        and kind = 'price_guard' and alert_group = 'system' and status = 'open'
        and incident_key like ${`price_guard:${machineId}:%`}
        and not (incident_key = any (${`{${[...keep].map((k) => `"${k}"`).join(",")}}`}::text[]))
      returning id`),
  );
  return rows.length;
}

export interface PriceGuardResult {
  /** Fack som avviker (larmen är öppna). */
  readonly flagged: number;
  /** Larm som stängdes. */
  readonly resolved: number;
}

/**
 * Granskar priserna i automatens fack efter en läsning: skapar larm för facken som avviker
 * och stänger de som inte längre gör det. Systemroll. Kastar aldrig.
 */
export async function checkVndyPrices(
  db: Db,
  input: { readonly org: string; readonly machineId: string; readonly now?: Date },
): Promise<PriceGuardResult> {
  const now = input.now ?? new Date();
  return safely(
    "prisvakten för Vndy",
    async () => {
      const state = await loadPriceGuard(db, input.org, input.machineId, now);
      if (!state) return { flagged: 0, resolved: 0 };
      const keep = new Set<string>();
      for (const f of state.flags) {
        const key = priceGuardKey(input.machineId, f.slotNo);
        keep.add(key);
        await raiseAndNotify(
          db,
          {
            organizationId: input.org,
            kind: "price_guard",
            key,
            severity: f.severity,
            title: priceGuardTitle(state.code, f.slotNo),
            detail: priceGuardDetail(),
            rule: PRICE_GUARD_RULE,
            link: priceGuardLink(input.machineId, f.slotNo),
            now,
          },
          { roles: ["owner", "admin"] },
        );
      }
      const resolved = await resolvePriceGuard(db, input.org, input.machineId, keep, now);
      return { flagged: state.flags.length, resolved };
    },
    { flagged: 0, resolved: 0 },
  );
}

/**
 * Stänger prislarm för automater som inte längre läses från Vndy: arkiverade automater och
 * automater som inte är kopplade till någon automat hos en Vndy-källa. Annars skulle deras
 * larm stå öppna för alltid (prisvakten körs bara för kopplade automater). Kastar aldrig.
 */
export async function resolveOrphanPriceGuards(
  db: Db,
  org: string,
  now: Date = new Date(),
): Promise<number> {
  return safely(
    "prisvakten för Vndy (larm utan automat)",
    async () => {
      const rows = Array.from(
        await db.execute<{ id: string }>(sql`
          update public.alerts a
          set status = 'closed', closed_at = ${now.toISOString()}::timestamptz
          where a.organization_id = ${org}::uuid
            and a.kind = 'price_guard' and a.alert_group = 'system' and a.status = 'open'
            and not exists (
              select 1 from public.source_machines sm
              join public.data_sources ds
                on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
              join public.machines m
                on m.organization_id = sm.organization_id and m.id = sm.machine_id
              where sm.organization_id = a.organization_id and m.archived_at is null
                and ds.provider = 'vndy' and ds.archived_at is null
                and m.id::text = split_part(a.incident_key, ':', 2))
            -- Egen app har en egen prisvakt (src/server/kiosk/price-guard.ts).
            and not exists (
              select 1 from public.kiosk_slots ks
              join public.machines km
                on km.organization_id = ks.organization_id and km.id = ks.machine_id
              where ks.organization_id = a.organization_id and km.archived_at is null
                and ks.archived_at is null
                and ks.machine_id::text = split_part(a.incident_key, ':', 2))
          returning a.id`),
      );
      return rows.length;
    },
    0,
  );
}
