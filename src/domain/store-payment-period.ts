/**
 * Betalperioden till butikerna: från den 14:e till och med den 13:e nästa månad
 * ("14 dec.–13 jan."). Ägaren betalar butikerna en gång i månaden runt den 14:e.
 *
 * Två regler (docs/decisions.md, "Betalperioden till butikerna: 14:e–13:e"):
 *  - Perioderna ligger kant i kant: nästa period börjar dagen efter den förra slutade, så
 *    ingen dag kommer med i två betalningar (förut slutade en period den 14:e och nästa
 *    började den 14:e, och den dagen betalades två gånger).
 *  - En period slutar senast i går. Dagen i dag är inte slut, så försäljningen senare i dag
 *    skulle saknas i rapporten och betalningen.
 *
 * Ren modul: inga anrop, bara datum ('ÅÅÅÅ-MM-DD'). `yesterday` är dagen före
 * organisationens affärsdag i dag.
 */

import { addDays, addMonths, monthOf } from "./dates";
import type { IsoDate, Period } from "./types";

/** Betalperioden börjar den här dagen i månaden och slutar dagen före i nästa månad. */
export const STORE_PAYMENT_PERIOD_START_DAY = 14;

/** Sista dagen i en betalperiod (den 13:e). */
const END_DAY = STORE_PAYMENT_PERIOD_START_DAY - 1;

function dayOf(date: IsoDate): number {
  return Number(date.slice(8, 10));
}

function onDay(month: string, day: number): IsoDate {
  return `${month}-${String(day).padStart(2, "0")}`;
}

/**
 * Den första 13:e på eller efter `start`: den 1–13 → den 13:e samma månad, den 14:e eller
 * senare → den 13:e nästa månad. 2026-12-14 → 2027-01-13, 2026-12-15 → 2027-01-13,
 * 2027-01-05 → 2027-01-13.
 */
export function storePaymentPeriodEnd(start: IsoDate): IsoDate {
  const month = monthOf(start);
  return dayOf(start) <= END_DAY ? onDay(month, END_DAY) : onDay(addMonths(month, 1), END_DAY);
}

/**
 * Den senaste hela betalperioden (den 14:e–13:e) som är slut senast `yesterday`. Används när
 * butiken inte har fått någon betalning än. I går 2026-12-14 → 14 nov.–13 dec.; i går
 * 2026-12-13 → 14 nov.–13 dec.; i går 2026-12-12 → 14 okt.–13 nov.
 */
export function currentStorePaymentPeriod(yesterday: IsoDate): Period {
  const month = monthOf(yesterday);
  const endMonth = dayOf(yesterday) >= END_DAY ? month : addMonths(month, -1);
  return {
    start: onDay(addMonths(endMonth, -1), STORE_PAYMENT_PERIOD_START_DAY),
    end: onDay(endMonth, END_DAY),
  };
}

/**
 * Nästa period att betala butiken för. Börjar dagen efter den senaste betalda periodens slut
 * och slutar på den första 13:e därefter, men aldrig efter `yesterday`.
 *
 *  - Senast betalt t.o.m. 2027-01-13 → 14 jan.–13 feb.
 *  - Senast betalt t.o.m. 2026-12-14 (gamla sättet, 14:e–14:e) → 15 dec.–13 jan.: en kortare
 *    period en gång, sedan går den över till 14:e–13:e.
 *  - Ingen betalning än (`lastPaidEnd` null) → currentStorePaymentPeriod(yesterday).
 *  - Allt är betalt t.o.m. i går eller senare → null (inget att betala än).
 */
export function nextStorePaymentPeriod(
  lastPaidEnd: IsoDate | null,
  yesterday: IsoDate,
): Period | null {
  if (lastPaidEnd === null) return currentStorePaymentPeriod(yesterday);
  const start = addDays(lastPaidEnd, 1);
  if (start > yesterday) return null;
  const end = storePaymentPeriodEnd(start);
  return { start, end: end > yesterday ? yesterday : end };
}

/** Den senaste slutdagen bland betalningarna (null utan betalningar). */
export function latestPaidEnd(payments: Iterable<{ readonly periodEnd: IsoDate }>): IsoDate | null {
  let latest: IsoDate | null = null;
  for (const p of payments) if (latest === null || p.periodEnd > latest) latest = p.periodEnd;
  return latest;
}

/**
 * Flera butiker (samlad rapport): den tidigaste av butikernas senaste betalda slutdag, så att
 * nästa period inte hoppar över dagar för den butik som är betald kortast tid. Butiker utan
 * någon betalning räknas inte. null när ingen av butikerna har fått en betalning.
 */
export function earliestPaidThrough(
  payments: Iterable<{ readonly storeId: string; readonly periodEnd: IsoDate }>,
  storeIds: Iterable<string>,
): IsoDate | null {
  const latest = new Map<string, IsoDate>();
  for (const p of payments) {
    const cur = latest.get(p.storeId);
    if (cur === undefined || p.periodEnd > cur) latest.set(p.storeId, p.periodEnd);
  }
  let earliest: IsoDate | null = null;
  for (const id of storeIds) {
    const last = latest.get(id);
    if (last !== undefined && (earliest === null || last < earliest)) earliest = last;
  }
  return earliest;
}
