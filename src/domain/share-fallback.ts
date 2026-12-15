/**
 * Order där butikens andel vid vinstdelning räknas på VÅRT inköpspris i stället för pris
 * mot kund (ägarens reservregel, profit-split.ts `shareCostOre`): sålda från och med
 * `CUSTOMER_PRICE_SHARE_FROM` i en butik med vinstdelning, med ett inköpspris för orderns
 * dag men utan pris mot kund i den prisperioden.
 *
 * Uträkningen ändras inte här (reservregeln är accepterad, docs/berakningar.md). Listan är
 * bara underlaget för ägarens varningar: Att göra, Inköpspriser och Rapporter (butikens
 * rapport visar då vårt inköpspris i raden Inköp). Den får aldrig lämnas ut till butiken.
 */

import { computeOrderEconomics, createEconomicsContext } from "./economics";
import { CUSTOMER_PRICE_SHARE_FROM, isProfitSplit, shareCostFallsBack } from "./profit-split";
import type { EconomicsSources, IsoDate, OrderLine, Period } from "./types";

/** En titel vars andel räknades på vårt inköpspris (saknar pris mot kund). */
export interface ShareFallbackTitle {
  readonly titleId: string;
  /** Antal sådana order i perioden. */
  readonly orders: number;
  /** Butikerna (med vinstdelning) där orderna såldes, sorterade. */
  readonly storeIds: readonly string[];
  /** Orderna (id) och deras affärsdagar, i orderlistans ordning. */
  readonly orderIds: readonly string[];
  readonly dates: readonly IsoDate[];
}

export interface ShareFallbackInput extends EconomicsSources {
  readonly orders: readonly OrderLine[];
}

/**
 * Titlarna vars order i `period` (från och med `CUSTOMER_PRICE_SHARE_FROM`) räknades på vårt
 * inköpspris i en butik med vinstdelning, flest order först (sedan titel-id). `storeIds`
 * begränsar till de butikerna. Order utan inköpspris räknas inte (de saknar underlag helt
 * och stoppar rapporten, se missing-price), och inte heller pris mot kund 0 kr (ett angivet
 * pris, inte "saknas").
 */
export function shareCostFallbacks(
  input: ShareFallbackInput,
  period: Period,
  storeIds?: ReadonlySet<string> | readonly string[] | null,
): ShareFallbackTitle[] {
  const start = period.start > CUSTOMER_PRICE_SHARE_FROM ? period.start : CUSTOMER_PRICE_SHARE_FROM;
  if (period.end < start) return [];
  const only = storeIds ? new Set(storeIds) : null;
  const ctx = createEconomicsContext(input);
  const byTitle = new Map<string, { orderIds: string[]; dates: IsoDate[]; stores: Set<string> }>();
  for (const order of input.orders) {
    const date = order.businessDate;
    if (date < start || date > period.end || order.machineId === null) continue;
    if (!shareCostFallsBack(ctx.prices.priceOn(order.titleId, date), date)) continue;
    const econ = computeOrderEconomics(order, ctx);
    if (econ.storeId === null || !isProfitSplit(econ.agreement)) continue;
    if (only && !only.has(econ.storeId)) continue;
    let acc = byTitle.get(order.titleId);
    if (!acc) {
      acc = { orderIds: [], dates: [], stores: new Set() };
      byTitle.set(order.titleId, acc);
    }
    acc.orderIds.push(order.id);
    acc.dates.push(date);
    acc.stores.add(econ.storeId);
  }
  return [...byTitle.entries()]
    .map(([titleId, acc]) => ({
      titleId,
      orders: acc.orderIds.length,
      storeIds: [...acc.stores].sort(),
      orderIds: acc.orderIds,
      dates: acc.dates,
    }))
    .sort((a, b) => (a.orders !== b.orders ? b.orders - a.orders : a.titleId < b.titleId ? -1 : 1));
}
