/**
 * Förvald period i "Registrera betalning" (Utbetalning och V2): betalperioden till butikerna
 * är den 14:e–13:e och slutar senast i går (src/domain/store-payment-period.ts). Ren modul,
 * används både av serverkomponenter och av dialogerna.
 */

import { addDays, nextStorePaymentPeriod } from "@/domain";

/**
 * Förvald period för en butik: nästa betalperiod (den 14:e–13:e, t.o.m. i går) efter den
 * senaste registrerade betalningen till butiken, eller den senaste hela perioden när butiken
 * inte har fått någon. Tom när allt redan är betalt t.o.m. i går.
 */
export function paymentPrefill(
  paidThrough: Readonly<Record<string, string>>,
  storeId: string,
  today: string,
): { from: string; to: string } {
  const p = nextStorePaymentPeriod(paidThrough[storeId] ?? null, addDays(today, -1));
  return p ? { from: p.start, to: p.end } : { from: "", to: "" };
}

/** Den senaste periodens slutdag per butik ur betalningarna. */
export function paidThroughOf(
  payments: readonly { storeId: string; periodEnd: string }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of payments) {
    const cur = out[p.storeId];
    if (cur === undefined || p.periodEnd > cur) out[p.storeId] = p.periodEnd;
  }
  return out;
}
