/**
 * Tiden i Awish-cronen (/api/cron/awish, maxDuration 60 s). Ett eget modul, eftersom en
 * route-fil bara får exportera Next.js egna fält.
 *
 * En gemensam tidsgräns för hela körningen: inget steg börjar efter den, och anropen till
 * Nayax avbryts när den är slut. Vakten och utskicken av larm körs direkt efter Awish-synken
 * och har WATCH_RESERVE_MS för sig själva; det valfria (nya försök till Awish, notiser,
 * påminnelser, kampanjer) får det som är kvar och tas annars nästa körning.
 */

/**
 * Ingenting börjar efter så här långt in i körningen (av 60 s). Med god marginal: pg_cron
 * (private.cron_call) väntar högst 60 s räknat från anropet, alltså inklusive kallstart, och
 * ett steg som redan har börjat får avsluta sitt pågående anrop efter gränsen. Med 52 s
 * slog körningen i 60 s-gränsen flera gånger om dagen.
 */
export const AWISH_CRON_DEADLINE_MS = 40_000;
/** Marginalen till 60 s som gränsen ovan lämnar (kallstart och pågående anrop). */
export const AWISH_CRON_MARGIN_MS = 60_000 - AWISH_CRON_DEADLINE_MS;
/** Vakten och utskicken av larm: så här mycket tid lämnas åt dem efter Awish-synken. */
export const WATCH_RESERVE_MS = 8_000;
/** Awish-synken får alltid minst så här mycket (även när Nayax tog sin del). */
export const AWISH_MIN_BUDGET_MS = 15_000;
