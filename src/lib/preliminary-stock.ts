/**
 * TILLFÄLLIGT: Preliminärt saldo, medan Awish inte registrerar köp.
 *
 * Awish slutade registrera köp 2026-12-04 (~13:50 UTC) och sedan ~17:10 UTC står även fackens
 * saldo still, också på automatens skärm. Köpen läggs in från Nayax som order (datakällan
 * "Saknade köp (från saldot)", ordernummer "nayax-bild:…", senare en egen Nayax-källa), men
 * Awish-synken skriver Awish oförändrade antal som inventering, så saldot i appen blir för högt.
 * Lager, automatens sida och Fyll på visar därför saldot minus de köpen ("Preliminärt"), se
 * src/domain/preliminary-stock.ts och supabase/migrations/20270104000500_preliminart_saldo.sql.
 *
 * Stäng av med `PRELIMINARY_STOCK_ENABLED = false` när Awish registrerar köpen igen (då visas
 * saldot som förut). Ta sedan bort funktionen helt: den här filen, domänfunktionen, laddaren
 * (src/server/data/core/preliminary-stock.ts), etiketten (src/components/stock/preliminary-badge.tsx)
 * och databasfunktionen public.preliminary_stock_gaps.
 */

/** Av/på för Preliminärt saldo. TILLFÄLLIGT medan Awish inte registrerar köp. */
export const PRELIMINARY_STOCK_ENABLED = true;

/**
 * Köp från den här tiden räknas (Awish registrerade köpen före den). Lite före stoppet
 * (~13:50 UTC), så att inget köp efter stoppet missas.
 */
export const PRELIMINARY_STOCK_SINCE = "2026-12-04T13:30:00Z";

/** Etiketten vid ett preliminärt antal. */
export const PRELIMINARY_LABEL = "Preliminärt";

/** Förklaringen vid ett preliminärt antal (tooltip). */
export function preliminaryHint(unregistered: number): string {
  const n = Math.max(0, Math.trunc(unregistered));
  return `Awish har inte registrerat ${n} köp. Siffran är Awish saldo minus köpen från Nayax.`;
}
