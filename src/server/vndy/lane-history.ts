/**
 * Historik per Vndy-fack (public.vndy_lane_events), regler i ./lane-model.ts.
 *
 * Körs inne i saveVndyLanes (./stock.ts) i samma transaktion som facken skrivs över, både vid
 * synken och när en sändning läser facken (./push.ts). Förra läsningen är raderna i
 * vndy_lanes innan de skrivs över.
 *
 * - Köpen sedan förra läsningen (vndy_transactions, läses före facken) förklarar minskningar.
 * - Våra sändningar (vndy_pushes, från VNDY_PUSH_LOOKBACK_MS före förra läsningen) som inte
 *   redan finns i historiken förklarar ändringar och får källan 'binderlab'. Mitt i en
 *   sändning (läsningen efter ett 409) finns raden i vndy_pushes inte än: skrivningarna
 *   kommer då med `push`.
 * - Gamla rader (äldre än VNDY_HISTORY_DAYS) tas bort för automaten vid varje läsning.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Tx } from "@/db/client";

import { classifyVndyStatus, isNeedsRefund } from "./parse";
import {
  diffLanes,
  soldAndUncertain,
  VNDY_HISTORY_DAYS,
  VNDY_NEEDS_REFUND_MAX_AGE_MS,
  VNDY_PUSH_LOOKBACK_MS,
  type LaneAfter,
  type LaneBefore,
  type LaneEvent,
  type LanePushWrite,
} from "./lane-model";
import { query } from "./source";

/** Skrivningar i den pågående sändningen (innan vndy_pushes-raden finns). */
export interface VndyPushInProgress {
  readonly pushId: string;
  /** Facknummer → to − from för lyckade skrivningar. */
  readonly written: ReadonlyMap<number, number>;
}

interface LaneRow extends Record<string, unknown> {
  slot_no: number;
  product_id: string | null;
  name: string | null;
  quantity: number;
  price_ore: number | string | null;
  hidden: boolean;
  available: boolean;
  read_at: unknown;
}

/** Facken i vndy_lanes för automaten (förra läsningen), låsta tills transaktionen är klar. */
export async function previousLanes(
  tx: Tx,
  org: string,
  sourceMachineId: string,
): Promise<{ lanes: LaneBefore[]; readAt: Date | null }> {
  const rows = await query<LaneRow>(
    tx,
    sql`select slot_no, product_id, name, quantity, price_ore, hidden, available, read_at
        from public.vndy_lanes
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
        order by slot_no
        for update`,
  );
  let readAt: Date | null = null;
  for (const r of rows) {
    const d = new Date(String(r.read_at instanceof Date ? r.read_at.toISOString() : r.read_at));
    if (!Number.isNaN(d.getTime()) && (readAt === null || d > readAt)) readAt = d;
  }
  return {
    lanes: rows.map((r) => ({
      slotNo: Number(r.slot_no),
      productId: r.product_id,
      name: r.name,
      quantity: Number(r.quantity),
      priceOre: r.price_ore === null ? null : Number(r.price_ore),
      hidden: r.hidden === true,
      available: r.available !== false,
    })),
    readAt,
  };
}

/** Jämför med förra läsningen och sparar ändringarna. Ger antalet nya rader. */
export async function recordLaneHistory(
  tx: Tx,
  input: {
    org: string;
    sourceId: string;
    sourceMachineId: string;
    before: readonly LaneBefore[];
    beforeReadAt: Date | null;
    after: readonly LaneAfter[];
    at: Date;
    push?: VndyPushInProgress;
    /** Falskt: köpen kan saknas (inga rader för hopp i antalet). */
    salesComplete?: boolean;
  },
): Promise<number> {
  const { org, sourceMachineId } = input;
  let events: LaneEvent[] = [];
  if (input.before.length > 0 && input.after.length > 0 && input.beforeReadAt) {
    const since = input.beforeReadAt;
    const txs = await query<{
      vndy_status: string;
      items: unknown;
      delivered_units: number | null;
    }>(
      tx,
      sql`select vndy_status, items, delivered_units from public.vndy_transactions
          where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
            and created_at_source > ${since.toISOString()}::timestamptz`,
    );
    const { sold, uncertain } = soldAndUncertain(
      txs.map((t) => ({
        cls: isNeedsRefund(t.vndy_status) ? "needs_refund" : classifyVndyStatus(t.vndy_status),
        items: t.items,
        deliveredUnits: t.delivered_units === null ? null : Number(t.delivered_units),
      })),
    );
    // Våra skrivningar per (sändning, fack) minus det som redan står i historiken för samma
    // sändning och fack. En sändning som skrev samma fack både före och efter ett 409 har
    // en rad med första delen; resten förklaras här (och läggs till på samma rad).
    const pushRows = await query<{ push_id: string; slot_no: number; delta: number }>(
      tx,
      sql`with w as (
            select p.id as push_id, (l ->> 'slotNo')::int as slot_no,
                   sum((l ->> 'to')::int - (l ->> 'from')::int)::int as delta
            from public.vndy_pushes p
            join public.source_machines sm
              on sm.organization_id = p.organization_id and sm.machine_id = p.machine_id
            cross join lateral jsonb_array_elements(p.lanes) l
            where p.organization_id = ${org}::uuid and sm.id = ${sourceMachineId}::uuid
              and p.machine_id = sm.machine_id
              and p.created_at > ${since.toISOString()}::timestamptz
                                 - make_interval(secs => ${VNDY_PUSH_LOOKBACK_MS / 1000})
              and jsonb_typeof(l) = 'object' and (l ->> 'ok') = 'true'
              and (l ->> 'slotNo') ~ '^[0-9]+$' and (l ->> 'to') ~ '^-?[0-9]+$'
              and (l ->> 'from') ~ '^-?[0-9]+$'
            group by 1, 2
          )
          select w.push_id::text as push_id, w.slot_no,
                 (w.delta - coalesce(e.explained, 0))::int as delta
          from w
          left join lateral (
            select sum(x.explained_units)::int as explained, count(*) as n
            from public.vndy_lane_events x
            where x.organization_id = ${org}::uuid and x.push_id = w.push_id
              and x.slot_no = w.slot_no
          ) e on true
          where coalesce(e.n, 0) = 0 or w.delta <> coalesce(e.explained, 0)`,
    );
    const pushes: LanePushWrite[] = pushRows.map((r) => ({
      pushId: r.push_id,
      slotNo: Number(r.slot_no),
      delta: Number(r.delta),
    }));
    if (input.push) {
      const known = new Set(pushes.map((w) => `${w.pushId}:${w.slotNo}`));
      const done = await query<{ slot_no: number; explained: number | null }>(
        tx,
        sql`select slot_no, sum(explained_units)::int as explained from public.vndy_lane_events
            where organization_id = ${org}::uuid and push_id = ${input.push.pushId}::uuid
            group by slot_no`,
      );
      const recorded = new Map(done.map((d) => [Number(d.slot_no), Number(d.explained ?? 0)]));
      for (const [slotNo, delta] of input.push.written) {
        if (known.has(`${input.push.pushId}:${slotNo}`)) continue;
        const left = delta - (recorded.get(slotNo) ?? 0);
        if (recorded.has(slotNo) && left === 0) continue;
        pushes.push({ pushId: input.push.pushId, slotNo, delta: left });
      }
    }
    events = diffLanes(input.before, input.after, {
      sold,
      uncertain,
      pushes,
      salesComplete: input.salesComplete,
    });
  }
  if (events.length > 0) {
    await tx.execute(
      sql`insert into public.vndy_lane_events
            (organization_id, data_source_id, source_machine_id, slot_no, kind, source,
             old_product_id, new_product_id, old_name, new_name, old_price_ore, new_price_ore,
             old_flag, new_flag, old_quantity, new_quantity, explained_units, push_id,
             prev_read_at, read_at)
          select ${org}::uuid, ${input.sourceId}::uuid, ${sourceMachineId}::uuid, r.slot_no,
                 r.kind, r.source, r.old_product_id, r.new_product_id, left(r.old_name, 200),
                 left(r.new_name, 200), r.old_price_ore, r.new_price_ore, r.old_flag, r.new_flag,
                 r.old_quantity, r.new_quantity, r.explained_units, r.push_id,
                 ${input.beforeReadAt?.toISOString() ?? null}::timestamptz,
                 ${input.at.toISOString()}::timestamptz
          from jsonb_to_recordset(${JSON.stringify(events.map(toRecord))}::jsonb)
            as r(slot_no int, kind text, source text, old_product_id text, new_product_id text,
                 old_name text, new_name text, old_price_ore bigint, new_price_ore bigint,
                 old_flag boolean, new_flag boolean, old_quantity int, new_quantity int,
                 explained_units int, push_id uuid)
          on conflict (organization_id, push_id, slot_no) where push_id is not null do update
            set explained_units = coalesce(vndy_lane_events.explained_units, 0)
                                  + coalesce(excluded.explained_units, 0),
                new_quantity = excluded.new_quantity`,
    );
  }
  // Gamla rader tas bort (historiken växer inte för alltid).
  await tx.execute(
    sql`delete from public.vndy_lane_events
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
          and read_at < ${input.at.toISOString()}::timestamptz - make_interval(days => ${VNDY_HISTORY_DAYS})`,
  );
  return events.length;
}

function toRecord(e: LaneEvent) {
  const clampQ = (n: number | null) => (n === null ? null : Math.max(0, Math.min(100_000, n)));
  return {
    slot_no: e.slotNo,
    kind: e.kind,
    source: e.source,
    old_product_id: e.oldProductId,
    new_product_id: e.newProductId,
    old_name: e.oldName,
    new_name: e.newName,
    old_price_ore: e.oldPriceOre,
    new_price_ore: e.newPriceOre,
    old_flag: e.oldFlag,
    new_flag: e.newFlag,
    old_quantity: clampQ(e.oldQuantity),
    new_quantity: clampQ(e.newQuantity),
    explained_units: e.explainedUnits,
    push_id: e.pushId,
  };
}

/**
 * Ett köp som Vndy markerat NEEDS_REFUND (packet kom kanske inte ut): facken behöver räknas.
 * En rad 'kop_avbrutet' (källan 'kop') i historiken och räknestatusen 'behover_raknas'.
 * Anropas bara när köpets status just ändrades (./import.ts).
 *
 * - Historikraden får köpets tid (inte läsningens) och sparas en gång per köp och fack.
 * - Facket markeras bara för ett färskt köp (högst VNDY_NEEDS_REFUND_MAX_AGE_MS gammalt) som
 *   är nyare än fackets senaste räknestatus. Den första läsningen av en automat (hela
 *   historiken) eller ett gammalt köp som läses om gör alltså inga räknade fack till
 *   "Behöver räknas" och ger inga falska rader i Att göra.
 */
export async function markVndyLanesNeedCount(
  tx: Tx,
  input: {
    org: string;
    sourceId: string;
    sourceMachineId: string;
    machineId: string | null;
    slots: readonly (number | null)[];
    tradeNo: string;
    /** Köpets tid hos Vndy (klart, annars skapat). */
    tradeAt: Date;
    now: Date;
  },
): Promise<void> {
  const slots = [
    ...new Set(input.slots.filter((n): n is number => n !== null && Number.isInteger(n))),
  ]
    .filter((n) => n >= 0 && n <= 10000)
    .slice(0, 50);
  if (slots.length === 0) return;
  const tradeNo = input.tradeNo.slice(0, 120);
  const tradeAt = Number.isNaN(input.tradeAt.getTime()) ? input.now : input.tradeAt;
  await tx.execute(
    sql`insert into public.vndy_lane_events
          (organization_id, data_source_id, source_machine_id, slot_no, kind, source, trade_no,
           read_at)
        select ${input.org}::uuid, ${input.sourceId}::uuid, ${input.sourceMachineId}::uuid,
               (e #>> '{}')::int, 'kop_avbrutet', 'kop', ${tradeNo},
               ${tradeAt.toISOString()}::timestamptz
        from jsonb_array_elements(${JSON.stringify(slots)}::jsonb) e
        where not exists (
          select 1 from public.vndy_lane_events x
          where x.organization_id = ${input.org}::uuid
            and x.source_machine_id = ${input.sourceMachineId}::uuid
            and x.slot_no = (e #>> '{}')::int and x.kind = 'kop_avbrutet'
            and x.trade_no = ${tradeNo})`,
  );
  if (!input.machineId) return;
  if (input.now.getTime() - tradeAt.getTime() > VNDY_NEEDS_REFUND_MAX_AGE_MS) return;
  await tx.execute(
    sql`insert into public.vndy_lane_settings
          (organization_id, machine_id, slot_no, count_status, count_reason, count_trade_no)
        select ${input.org}::uuid, ${input.machineId}::uuid, (e #>> '{}')::int,
               'behover_raknas', 'needs_refund', ${tradeNo}
        from jsonb_array_elements(${JSON.stringify(slots)}::jsonb) e
        on conflict (organization_id, machine_id, slot_no) do update
          set count_status = 'behover_raknas', count_reason = 'needs_refund',
              count_trade_no = excluded.count_trade_no
          where vndy_lane_settings.count_status_at is null
             or vndy_lane_settings.count_status_at < ${tradeAt.toISOString()}::timestamptz`,
  );
}
