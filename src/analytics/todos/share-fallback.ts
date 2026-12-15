/**
 * Sålda titlar som saknar pris mot kund: order från och med `CUSTOMER_PRICE_SHARE_FROM` i
 * butiker med vinstdelning, där prisperioden som gällde orderns dag har inköpspris men inget
 * pris mot kund. Butikens andel räknas då på VÅRT inköpspris (ägarens accepterade
 * reservregel, docs/berakningar.md) och butiksrapportens rad Inköp visar det priset för
 * butiken. Uträkningen ändras inte; punkten säger bara till ägaren.
 *
 *   fönster      = de senaste SHARE_FALLBACK_WINDOW_DAYS dagarna t.o.m. i dag, tidigast
 *                  CUSTOMER_PRICE_SHARE_FROM (samma dagar som Att göra läser order för)
 *   nivå         = 'soon' (butiksrapporten och avräkningen visar annars vårt pris)
 *   fingerprint  = titlarna (sorterade id) + senaste prisändringen bland dem
 *
 * En punkt för alla titlar ("3 sålda titlar saknar pris mot kund"), med titlarna i texten
 * och länk till Inköpspriser. Ingen kronor i texten: bara titlar och antal order.
 * Påfyllaren ser den aldrig (loadTodos), och butiken har ingen Att göra.
 */

import {
  addDays,
  CUSTOMER_PRICE_SHARE_FROM,
  shareCostFallbacks,
  type ShareFallbackInput,
  type IsoDate,
  type Period,
  type PurchasePrice,
} from "@/domain";
import { evidence, links, uniqueSorted } from "./common";
import { urgencyOf, type TodoContext } from "./context";
import { day, plural } from "./text";
import type { TodoItem } from "./types";

/** Dagar bakåt som varningen räknar (samma som Att göras orderfönster). */
export const SHARE_FALLBACK_WINDOW_DAYS = 45;

/** Högst så många titlar namnges i texten; resten blir "och N till". */
const MAX_NAMED = 6;

/** En titel i varningen. */
export interface ShareFallbackWarningTitle {
  readonly titleId: string;
  readonly name: string;
  readonly orders: number;
}

/** Varningen: titlarna (flest order först) och orderna den bygger på. */
export interface ShareFallbackWarning {
  readonly period: Period;
  readonly titles: readonly ShareFallbackWarningTitle[];
  readonly orders: number;
  readonly orderIds: readonly string[];
  readonly dates: readonly IsoDate[];
  readonly storeIds: readonly string[];
  /** "3 sålda titlar saknar pris mot kund" (utan punkt). */
  readonly title: string;
  /** "Exempelpack (12 order) och Annat pack (3 order)". */
  readonly list: string;
}

/** Fönstret som varningen räknar på, eller null före `CUSTOMER_PRICE_SHARE_FROM`. */
export function shareFallbackWindow(today: IsoDate): Period | null {
  if (today < CUSTOMER_PRICE_SHARE_FROM) return null;
  const start = addDays(today, -(SHARE_FALLBACK_WINDOW_DAYS - 1));
  return {
    start: start > CUSTOMER_PRICE_SHARE_FROM ? start : CUSTOMER_PRICE_SHARE_FROM,
    end: today,
  };
}

/** "N sålda titlar saknar pris mot kund". */
export function shareFallbackTitle(titles: number): string {
  return `${plural(titles, "såld titel", "sålda titlar")} saknar pris mot kund`;
}

/** Titlarna i text: "A (2 order), B (1 order) och 3 till". */
export function shareFallbackList(titles: readonly { name: string; orders: number }[]): string {
  const named = titles
    .slice(0, MAX_NAMED)
    .map((t) => `${t.name} (${plural(t.orders, "order", "order")})`);
  const rest = titles.length - named.length;
  if (rest > 0) return `${named.join(", ")} och ${plural(rest, "titel", "titlar")} till`;
  if (named.length <= 1) return named.join("");
  return `${named.slice(0, -1).join(", ")} och ${named.at(-1)}`;
}

/**
 * Varningen för perioden (standard: fönstret som slutar `today`), eller null när ingen såld
 * titel saknar pris mot kund. `storeIds` begränsar till de butikerna (butiksrapporten).
 */
export function shareFallbackWarning(
  input: ShareFallbackInput,
  period: Period | null,
  titleName: (id: string) => string,
  storeIds?: readonly string[] | null,
): ShareFallbackWarning | null {
  if (!period) return null;
  const fallbacks = shareCostFallbacks(input, period, storeIds);
  if (fallbacks.length === 0) return null;
  const titles = fallbacks.map((f) => ({
    titleId: f.titleId,
    name: titleName(f.titleId),
    orders: f.orders,
  }));
  return {
    period,
    titles,
    orders: fallbacks.reduce((n, f) => n + f.orders, 0),
    orderIds: fallbacks.flatMap((f) => f.orderIds),
    dates: fallbacks.flatMap((f) => f.dates),
    storeIds: uniqueSorted(fallbacks.flatMap((f) => f.storeIds)),
    title: shareFallbackTitle(titles.length),
    list: shareFallbackList(titles),
  };
}

/** Fingerprint: titlarna och den senaste prisändringen bland dem. */
export function shareFallbackFingerprint(
  titleIds: readonly string[],
  prices: readonly PurchasePrice[],
): string {
  const ids = new Set(titleIds);
  let latest: IsoDate | null = null;
  for (const p of prices) {
    if (ids.has(p.titleId) && (latest === null || p.validFrom > latest)) latest = p.validFrom;
  }
  // Titlarnas id är uuid:er; ett kort avtryck räcker (avbockningens fingerprint ≤ 500 tecken).
  return `${titleIds.length}|${hash([...titleIds].sort().join(","))}|${latest ?? "-"}`;
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36);
}

/** Punkten "N sålda titlar saknar pris mot kund" (högst en). */
export function shareFallbackTodos(ctx: TodoContext): TodoItem[] {
  const { input, today } = ctx;
  const warning = shareFallbackWarning(input, shareFallbackWindow(today), ctx.titleName);
  if (!warning) return [];
  const titleIds = warning.titles.map((t) => t.titleId);
  return [
    {
      key: "customer-price:sold",
      fingerprint: shareFallbackFingerprint(titleIds, input.prices),
      kind: "customer-price",
      level: "soon",
      urgency: urgencyOf("soon", null),
      atStakeOre: null,
      daysLeft: null,
      title: warning.title,
      detail:
        `Sålda från ${day(warning.period.start)} i butiker med vinstdelning: ${warning.list}. ` +
        `Butikens andel räknas då på vårt inköpspris, och butiksrapporten visar det priset ` +
        `i raden Inköp. Lägg in pris mot kund under Inköpspriser.`,
      evidence: evidence({
        rule:
          "Order i butiker med vinstdelning där prisperioden på orderdagen saknar pris mot kund " +
          "(andelen räknas då på vårt inköpspris).",
        period: warning.period,
        orderIds: [...warning.orderIds],
        dates: [...warning.dates],
        titleIds,
        storeIds: [...warning.storeIds],
        figures: [
          { key: "titles", label: "Titlar", value: titleIds.length, unit: "count" },
          { key: "orders", label: "Order", value: warning.orders, unit: "count" },
        ],
      }),
      link: links.purchasePrices(titleIds[0]),
      action: {
        kind: "add-price",
        label: "Lägg in pris mot kund",
        params: { titleId: titleIds[0]! },
      },
    },
  ];
}
