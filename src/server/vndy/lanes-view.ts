/**
 * Facken i en Vndy-automat på automatens sida (fliken Lager): kapacitet, räknestatus och
 * historik per fack.
 *
 * - Ägare och admin: Vndys fack (vara, antal, pris, inköpspris), inställningarna, prisvakten
 *   (under inköpspris, "OK, avsiktligt", ./price-guard.ts), priserna (./price-set.ts) och historiken (priser bara här;
 *   vndy_lanes, vndy_price_acks och vndy_lane_events syns bara för dem i databasen).
 * - Påfyllaren: facknumren och titlarna från automatens senaste läsning (awish_fill), och
 *   inställningarna. Inga kronor, ingen historik. Får ändra kapacitet och räknestatus.
 * - Läsaren: som påfyllaren men bara läsa.
 * - Andra roller: inget (null).
 * Ingen Vndy-automat (inga fack): null.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getRoleFor, withUserDbFor, type SessionUser } from "@/server/access";

import {
  isVndyCountStatus,
  type LaneEventKind,
  type LaneEventSource,
  type VndyCountStatus,
} from "./lane-model";
import { loadPriceGuard } from "./price-guard";
import type { PriceGuardRule } from "./price-guard-model";
import { query } from "./source";

export interface VndyLaneView {
  readonly slotNo: number;
  readonly title: string | null;
  /** Varans namn i Vndy (ägare och admin). */
  readonly product: string | null;
  /** Antalet i facket vid senaste läsningen (null = okänt för rollen). */
  readonly quantity: number | null;
  /** Priset i öre (bara ägare och admin, annars utelämnat). */
  readonly priceOre?: number | null;
  /** Varan i Vndy (bara ägare och admin, för "OK, avsiktligt"). */
  readonly productId?: string | null;
  /** Prisvakten (bara ägare och admin): facket säljer under inköpspris eller vanligt pris. */
  readonly priceFlag?: VndyLanePriceFlag | null;
  /** Prisvakten (bara ägare och admin): priset är godkänt ("OK, avsiktligt") för varan nu. */
  readonly priceAcked?: boolean;
  /** Titelns inköpspris i öre (bara ägare och admin; null = saknas eller ingen titel). */
  readonly unitCostOre?: number | null;
  readonly hidden: boolean;
  readonly capacity: number | null;
  readonly countStatus: VndyCountStatus | null;
  readonly countReason: string | null;
  readonly countAt: string | null;
}

export interface VndyLanePriceFlag {
  readonly rule: PriceGuardRule;
  readonly severity: "critical" | "warning";
  readonly unitCostOre: number | null;
  readonly refPriceOre: number | null;
}

export interface VndyLaneHistoryRow {
  readonly id: string;
  readonly slotNo: number;
  readonly kind: LaneEventKind;
  readonly source: LaneEventSource;
  readonly at: string;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly oldPriceOre: number | null;
  readonly newPriceOre: number | null;
  readonly oldFlag: boolean | null;
  readonly newFlag: boolean | null;
  readonly oldQuantity: number | null;
  readonly newQuantity: number | null;
  readonly tradeNo: string | null;
}

export interface VndyLanesData {
  readonly canEdit: boolean;
  /** Ägare och admin: priser och historik. */
  readonly showPrices: boolean;
  readonly lanes: readonly VndyLaneView[];
  readonly history: readonly VndyLaneHistoryRow[];
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown): string | null =>
  v === null || v === undefined
    ? null
    : v instanceof Date
      ? v.toISOString()
      : new Date(String(v)).toISOString();

export async function loadVndyLanesFor(
  user: SessionUser,
  orgId: string,
  machineId: string,
  now: Date = new Date(),
): Promise<VndyLanesData | null> {
  const role = await getRoleFor(user, orgId);
  if (role !== "owner" && role !== "admin" && role !== "refiller" && role !== "viewer") {
    return null;
  }
  const operator = role === "owner" || role === "admin";
  return withUserDbFor(user, async (tx) => {
    const settings = await query<{
      slot_no: number;
      capacity: number | null;
      count_status: string | null;
      count_reason: string | null;
      count_status_at: unknown;
    }>(
      tx,
      sql`select slot_no, capacity, count_status, count_reason, count_status_at
          from public.vndy_lane_settings
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
    );
    const bySlot = new Map(settings.map((s) => [Number(s.slot_no), s]));
    const base = new Map<
      number,
      Omit<VndyLaneView, "capacity" | "countStatus" | "countReason" | "countAt">
    >();
    let history: VndyLaneHistoryRow[] = [];
    if (operator) {
      const lanes = await query<{
        slot_no: number;
        name: string | null;
        quantity: number;
        price_ore: unknown;
        hidden: boolean;
        title: string | null;
      }>(
        tx,
        sql`select l.slot_no, l.name, l.quantity, l.price_ore, l.hidden, t.name as title
            from public.vndy_lanes l
            join public.source_machines sm
              on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
            left join public.vndy_products p
              on p.organization_id = l.organization_id and p.data_source_id = l.data_source_id
             and p.product_id = l.product_id
            left join public.titles t on t.organization_id = p.organization_id and t.id = p.title_id
            where l.organization_id = ${orgId}::uuid and sm.machine_id = ${machineId}::uuid
            order by l.slot_no`,
      );
      // Prisvakten med samma regler som larmet (som användaren: ägare och admin läser allt).
      const guard = await loadPriceGuard(tx, orgId, machineId, now);
      const flags = new Map((guard?.flags ?? []).map((f) => [f.slotNo, f]));
      const guardLanes = new Map((guard?.lanes ?? []).map((g) => [g.slotNo, g]));
      for (const l of lanes) {
        const slotNo = Number(l.slot_no);
        const flag = flags.get(slotNo);
        const g = guardLanes.get(slotNo);
        const ack = guard?.acks.get(slotNo);
        base.set(slotNo, {
          slotNo,
          title: l.title,
          product: l.name,
          quantity: Number(l.quantity),
          priceOre: num(l.price_ore),
          productId: g?.productId ?? null,
          priceFlag: flag
            ? {
                rule: flag.rule,
                severity: flag.severity,
                unitCostOre: flag.unitCostOre,
                refPriceOre: flag.refPriceOre,
              }
            : null,
          priceAcked:
            ack !== undefined &&
            g !== undefined &&
            ack.productId === g.productId &&
            ack.priceOre === g.priceOre,
          unitCostOre: g?.titleId ? (guard?.unitCostByTitle.get(g.titleId) ?? null) : null,
          hidden: l.hidden === true,
        });
      }
      const events = await query<Record<string, unknown>>(
        tx,
        sql`select e.id::text as id, e.slot_no, e.kind, e.source, e.read_at, e.old_name,
                   e.new_name, e.old_price_ore, e.new_price_ore, e.old_flag, e.new_flag,
                   e.old_quantity, e.new_quantity, e.trade_no
            from public.vndy_lane_events e
            join public.source_machines sm
              on sm.organization_id = e.organization_id and sm.id = e.source_machine_id
            where e.organization_id = ${orgId}::uuid and sm.machine_id = ${machineId}::uuid
            order by e.read_at desc, e.slot_no, e.created_at desc
            limit 300`,
      );
      history = events.map((e) => ({
        id: String(e.id),
        slotNo: Number(e.slot_no),
        kind: e.kind as LaneEventKind,
        source: e.source as LaneEventSource,
        at: iso(e.read_at) ?? "",
        oldName: (e.old_name as string | null) ?? null,
        newName: (e.new_name as string | null) ?? null,
        oldPriceOre: num(e.old_price_ore),
        newPriceOre: num(e.new_price_ore),
        oldFlag: (e.old_flag as boolean | null) ?? null,
        newFlag: (e.new_flag as boolean | null) ?? null,
        oldQuantity: num(e.old_quantity),
        newQuantity: num(e.new_quantity),
        tradeNo: (e.trade_no as string | null) ?? null,
      }));
    }
    if (base.size === 0) {
      // Påfyllaren och läsaren (och ägaren innan facken lästs): facken från automatens senaste
      // läsning. Antalet per fack är inte känt här, bara de tomma facken.
      const [loc] = await query<{ fill: unknown }>(
        tx,
        sql`select awish_fill as fill from public.stock_locations
            where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
      );
      const entries = Array.isArray(loc?.fill)
        ? (loc.fill as { title_id?: unknown; slot_nos?: unknown; empty_slot_nos?: unknown }[])
        : [];
      const titleIds = [
        ...new Set(
          entries.map((e) => e.title_id).filter((t): t is string => typeof t === "string"),
        ),
      ];
      const titles = titleIds.length
        ? await query<{ id: string; name: string }>(
            tx,
            sql`select id::text as id, name from public.titles
                where organization_id = ${orgId}::uuid
                  and id in (select (e #>> '{}')::uuid
                             from jsonb_array_elements(${JSON.stringify(titleIds)}::jsonb) e)`,
          )
        : [];
      const names = new Map(titles.map((t) => [t.id, t.name]));
      for (const e of entries) {
        if (!Array.isArray(e.slot_nos)) continue;
        const empty = new Set(Array.isArray(e.empty_slot_nos) ? e.empty_slot_nos : []);
        for (const n of e.slot_nos) {
          if (typeof n !== "number") continue;
          base.set(n, {
            slotNo: n,
            title: typeof e.title_id === "string" ? (names.get(e.title_id) ?? null) : null,
            product: null,
            quantity: empty.has(n) ? 0 : null,
            hidden: false,
          });
        }
      }
    }
    if (base.size === 0 && settings.length === 0) return null;
    for (const s of settings) {
      const n = Number(s.slot_no);
      if (!base.has(n)) {
        base.set(n, { slotNo: n, title: null, product: null, quantity: null, hidden: false });
      }
    }
    const lanes: VndyLaneView[] = [...base.values()]
      .sort((a, b) => a.slotNo - b.slotNo)
      .map((l) => {
        const s = bySlot.get(l.slotNo);
        const view: VndyLaneView = {
          ...l,
          capacity: s?.capacity === null || s?.capacity === undefined ? null : Number(s.capacity),
          countStatus: isVndyCountStatus(s?.count_status) ? s.count_status : null,
          countReason: s?.count_reason ?? null,
          countAt: iso(s?.count_status_at),
        };
        if (!operator) {
          const v = view as { priceOre?: unknown; productId?: unknown; priceFlag?: unknown };
          delete v.priceOre;
          delete v.productId;
          delete v.priceFlag;
          delete (view as { priceAcked?: unknown }).priceAcked;
          delete (view as { unitCostOre?: unknown }).unitCostOre;
        }
        return view;
      });
    return { canEdit: role !== "viewer", showPrices: operator, lanes, history };
  });
}
