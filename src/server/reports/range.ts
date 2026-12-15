/**
 * Eget datum för rapporter: kontroll av ett från–till-intervall. Ren modul (inga anrop),
 * används av server action, tjänsten och sidan.
 *
 * Regler: giltiga datum, från ≤ till och högst ett år (366 dagar). Till-datumet får vara
 * högst i dag (organisationens affärsdag), utom för butikernas rapporter (butik och samlad):
 * där slutar perioden senast i går, eftersom dagen i dag inte är slut och försäljningen senare
 * i dag annars saknas (docs/decisions.md, "Betalperioden till butikerna: 14:e–13:e").
 * Alla rapporttyper (butik, bokföring, delägare och samlad) kan ha eget datum.
 */

import {
  addDays,
  isIsoDate,
  monthPeriod,
  periodDays,
  type IsoDate,
  type IsoMonth,
  type Period,
} from "@/domain";
import { isWholeMonth } from "@/reports/text";

import type { ReportType } from "./kinds";

/** Längsta egna intervall (ett år, skottår inräknat). */
export const MAX_RANGE_DAYS = 366;

/** Rapporttyper där man kan välja eget datum. */
export const RANGE_TYPES: readonly ReportType[] = ["butik", "bokforing", "delagare", "samlad"];

export function allowsRange(type: ReportType): boolean {
  return RANGE_TYPES.includes(type);
}

/** Butikernas rapporter: perioden följer betalperioden (14:e–13:e) och slutar senast i går. */
export const STORE_REPORT_TYPES: readonly ReportType[] = ["butik", "samlad"];

export function isStoreReport(type: ReportType | string): boolean {
  return (STORE_REPORT_TYPES as readonly string[]).includes(type);
}

/** Det senaste till-datum rapporttypen får ha: i går för butikerna, annars i dag. */
export function latestRangeEnd(type: ReportType | string | null, today: IsoDate): IsoDate {
  return type !== null && isStoreReport(type) ? addDays(today, -1) : today;
}

/**
 * Felet på svenska, eller null om intervallet går att använda. Med `type` "butik" eller
 * "samlad" får perioden inte sluta i dag eller senare.
 */
export function rangeError(
  from: string,
  to: string,
  today: IsoDate,
  type: ReportType | string | null = null,
): string | null {
  if (!isIsoDate(from) || !isIsoDate(to)) return "Skriv datum som ÅÅÅÅ-MM-DD.";
  if (from > to) return "Från-datumet måste vara före till-datumet.";
  if (type !== null && isStoreReport(type) && to >= today)
    return "Perioden kan sluta senast i går – i dag är inte slut än.";
  if (to > today) return "Till-datumet kan inte vara efter i dag.";
  if (periodDays({ start: from, end: to }) > MAX_RANGE_DAYS)
    return "Perioden får vara högst ett år.";
  return null;
}

/**
 * Förvalt intervall när man byter till eget datum: månaden, men aldrig efter det senaste
 * tillåtna till-datumet (i dag, eller i går för butikernas rapporter). Butikernas rapporter
 * förvaljer i stället nästa betalperiod när sidan vet den (page-data.ts, paymentPeriod).
 */
export function defaultRange(
  month: IsoMonth,
  today: IsoDate,
  type: ReportType | string | null = null,
): Period {
  const p = monthPeriod(month);
  const last = latestRangeEnd(type, today);
  const end = p.end > last ? last : p.end;
  return { start: p.start > end ? end : p.start, end };
}

/** Sant om intervallet är ett eget datum (inte en hel kalendermånad). */
export function isCustomRange(period: Period): boolean {
  return !isWholeMonth(period);
}
