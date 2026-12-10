/**
 * Längsta ålder (sekunder) för ett sparat läge (cachedViewState) innan det läses om innan
 * sidan visas. Yngre än så men äldre än en minut: sidan får det sparade direkt och det läses
 * om i bakgrunden.
 */
export const VIEW_STATE_MAX_AGE_SECONDS = 300;

/**
 * Är ett sparat läge för gammalt för att visas? Saknas tiden (sparat av en äldre version)
 * räknas det som för gammalt.
 */
export function viewStateTooOld(at: number | undefined, now: number): boolean {
  if (at === undefined || !Number.isFinite(at)) return true;
  return now - at > VIEW_STATE_MAX_AGE_SECONDS * 1000;
}
