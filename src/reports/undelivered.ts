/**
 * Köp som inte levererades: butikens ersättning räknas på det betalsystemet levererade, inte
 * på köp där varan aldrig kom ut.
 *
 * Ett köp där varan kanske inte kom ut (betalsystemets status "ska återbetalas") blir order
 * för hela köpet, men betalsystemet säger inte per köp vad som levererades, bara per automat
 * och dag (dagssumman, src/server/vndy/sales-report.ts). Per automat och dag:
 *
 *   ej levererat = min(sådana köps order, max(0, våra räknade order − levererat))
 *
 * Avdraget kan alltså aldrig bli större än köpen där varan kanske inte kom ut, och en dag där
 * vi räknat mindre än betalsystemet levererat ger inget avdrag. Saknas dagssumman (inte hämtad
 * än) blir avdraget 0 och dagen står i underlaget som "dagssumma saknas".
 *
 * Avdraget minskar ersättningen för avtal som räknas på försäljningen: vinstdelningen drar det
 * från försäljningen som en återbetalning (src/domain/ledger.ts), provisionen räknas inte på
 * det (src/reports/store-report.ts). Hyran påverkas inte. Bokföringen påverkas inte.
 */

import type { IsoDate, Period, SourceUndelivered } from "@/domain";

import { krText } from "./text";
import type { SourceDeliveryDay } from "./types";

/** Rubriken i rapporten, PDF:en, mejlet och avräkningen. */
export const UNDELIVERED_HEADING = "Köp som inte levererades";

/** Texten under raden. `owedOre` > 0 lägger till hur mycket som ska betalas tillbaka. */
export function undeliveredText(owedText: string | null): string {
  return `Kunden fick inte varan. Beloppet räknas inte i ersättningen.${owedText ? ` Varav ${owedText} ska betalas tillbaka till kunder.` : ""}`;
}

/** Texten under raden för en rapport: skulden i kronor när den finns. */
export function undeliveredNote(owedOre: number): string {
  return undeliveredText(owedOre > 0 ? krText(owedOre) : null);
}

/** Regeln i underlaget. */
export const UNDELIVERED_RULE =
  "Köp som inte levererades = per automat och dag min(köp där varan kanske inte kom ut, max(0, räknade köp − levererat enligt betalsystemets dagssumma)). Beloppet räknas inte i ersättningen. Dagar utan dagssumma ger inget avdrag.";

/**
 * Varningen till ägaren (rapportens granskning och avräkningen, aldrig till butiken) när
 * dagssumman saknas för dagar med köp där varan kanske inte kom ut.
 */
export function missingDaysWarning(days: number): string {
  return `Dagssumma saknas för ${days === 1 ? "en dag" : `${days} dagar`} – avdraget kan vara för lågt.`;
}

/** Vad ägaren gör åt en saknad dagssumma. */
export const MISSING_DAYS_DETAIL =
  "Betalsystemets dagssumma har inte hämtats för dagar med köp där varan kanske inte kom ut, så de köpen räknas i ersättningen. Kontrollera hämtningen under Datakällor och räkna om (ny version av rapporten) innan du betalar.";

/** Dagens belopp som inte levererades (0 när dagssumman saknas). */
export function undeliveredOreOf(d: SourceDeliveryDay): number {
  if (d.deliveredOre === null) return 0;
  const over = Math.max(0, d.countedOre - d.deliveredOre);
  return Math.max(0, Math.min(d.needsRefundOre, over));
}

/** En dag med köp som inte levererades, eller där dagssumman saknas. */
export interface UndeliveredDay {
  readonly machineId: string;
  readonly date: IsoDate;
  /** Inkl. moms (0 när dagssumman saknas). */
  readonly amountOre: number;
  /** Skuld till kunder enligt dagssumman (0 när den saknas). */
  readonly owedOre: number;
  /** Köp där varan kanske inte kom ut, men dagssumman saknas: inget avdrag. */
  readonly missing: boolean;
}

/** Dagarna som spelar roll: ett avdrag, en skuld eller en saknad dagssumma. */
export function undeliveredDays(days: readonly SourceDeliveryDay[]): UndeliveredDay[] {
  const out: UndeliveredDay[] = [];
  for (const d of days) {
    const amountOre = undeliveredOreOf(d);
    const owedOre = d.owedOre ?? 0;
    const missing = d.deliveredOre === null && d.needsRefundOre > 0;
    if (amountOre === 0 && owedOre === 0 && !missing) continue;
    out.push({ machineId: d.machineId, date: d.date, amountOre, owedOre, missing });
  }
  return out;
}

const undeliveredCache = new WeakMap<readonly SourceDeliveryDay[], SourceUndelivered[]>();

/**
 * Avdragen till liggaren (vinstdelningen). Samma lista (samma objekt) för samma dagar, så att
 * liggaren inte byggs om för varje butik i avräkningen och den samlade rapporten.
 */
export function undeliveredForLedger(
  days: readonly SourceDeliveryDay[] | undefined,
): readonly SourceUndelivered[] | undefined {
  if (!days || days.length === 0) return undefined;
  const hit = undeliveredCache.get(days);
  if (hit) return hit;
  const ids = new Map<string, readonly string[]>();
  for (const d of days) {
    if (d.needsRefundOrderIds && d.needsRefundOrderIds.length > 0)
      ids.set(`${d.machineId}\u0000${d.date}`, d.needsRefundOrderIds);
  }
  const list = undeliveredDays(days)
    .filter((d) => d.amountOre > 0)
    .map((d): SourceUndelivered => {
      const orderIds = ids.get(`${d.machineId}\u0000${d.date}`);
      return {
        machineId: d.machineId,
        date: d.date,
        amountOre: d.amountOre,
        owedOre: Math.min(d.owedOre, d.amountOre),
        ...(orderIds ? { orderIds } : {}),
      };
    });
  undeliveredCache.set(days, list);
  return list;
}

/** Dagarna i perioden där automaten stod i butiken (placeringen köpdagen). */
export function undeliveredInStore(
  days: readonly SourceDeliveryDay[] | undefined,
  storeId: string,
  period: Period,
  placements: { storeOn(machineId: string, date: IsoDate): string | null },
): UndeliveredDay[] {
  if (!days || days.length === 0) return [];
  return undeliveredDays(days)
    .filter(
      (d) =>
        d.date >= period.start &&
        d.date <= period.end &&
        placements.storeOn(d.machineId, d.date) === storeId,
    )
    .sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.machineId < b.machineId ? -1 : 1,
    );
}
