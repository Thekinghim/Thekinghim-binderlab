/**
 * Felen från utbetalningarnas omräkning som visas för användaren (Utbetalningar och
 * utbetalningens egen sida). Här och inte i @/server/payouts så att sidans texter
 * (pengar/utbetalningar/_lib/model.ts, som även klientkomponenter läser) känner igen dem.
 */

/**
 * En utbetalning före den senaste låsta (betalda) uträkningen som saknar uträkning
 * (recomputeAllocationsTx). En låst uträkning blir aldrig utkast igen, inte heller när
 * betalningarna ångras, så den här räknas först när den senare är arkiverad. Arkivera går
 * bara när inget är betalt från den senare (payouts_archive_guard), därav ordningen. Den här
 * (den tidigare) går inte att arkivera alls så länge den senare är låst (samma vakt).
 */
export const BEFORE_LOCKED_MESSAGE =
  "Utbetalningen ligger före en utbetalning som redan är betald, så den räknas inte. Ångra betalningarna från den senare utbetalningen (en betalning till en butik tas bort under Butiker) och arkivera sedan den senare under Ekonomi. Då räknas den här. Den här går inte att arkivera medan den senare finns kvar.";

/** Felet när hela omräkningen föll (ingen utbetalning angiven: payoutId ""). */
export const RECOMPUTE_FAILED_MESSAGE =
  "Uträkningarna kunde inte göras om just nu. Det som visas är senast sparade uträkningar.";
