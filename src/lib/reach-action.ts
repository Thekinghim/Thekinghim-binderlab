import { unstable_rethrow } from "next/navigation";

import type { ActionResult } from "@/server/auth/flows";

/** Texten när servern inte gick att nå (ingen täckning, flygplansläge). Inget nådde servern. */
export const NO_CONTACT = "Ingen kontakt. Inget har ändrats. Försök igen.";

/**
 * Texten när servern svarade fel (tidsgräns, 5xx, omdirigering till inloggningen). Åtgärden
 * kan ha sparats, så "Inget har ändrats" vore fel.
 */
export const NO_ANSWER =
  "Servern svarade inte i tid. Det kan ha sparats – kontrollera innan du försöker igen.";

/**
 * En påfyllning med eget id (register_refill_once) vars svar aldrig kom: fetch kastar
 * TypeError även när anropet nådde servern och bara svaret försvann, så "Inget har ändrats"
 * vore fel. Samma id sparas bara en gång, så ett nytt tryck är alltid säkert.
 */
export const REFILL_UNSURE =
  "Fick inget svar från servern. Påfyllningen kan ha sparats – samma påfyllning sparas bara en gång, så tryck igen.";

/** Rubriken för notisen med REFILL_UNSURE. */
export const REFILL_UNSURE_TITLE = "Osäkert om påfyllningen sparades";

/** Nådde anropet aldrig servern? fetch kastar TypeError, eller telefonen saknar nät. */
export function neverReachedServer(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  return error instanceof TypeError;
}

/** Texten för ett kastat fel från en serveråtgärd. */
export function actionFailureText(error: unknown): string {
  return neverReachedServer(error) ? NO_CONTACT : NO_ANSWER;
}

/**
 * Kör en serveråtgärd och gör ett kastat fel (ingen täckning, tidsgräns, 5xx) till ett svar
 * från `fallback`, i stället för att felet bubblar ur transitionen och hela sidan byts mot
 * felsidan. Nexts egna fel (omdirigering m.m.) går fram som vanligt.
 */
export async function reachOr<R>(
  call: () => Promise<R>,
  fallback: (message: string, error: unknown) => R,
): Promise<R> {
  try {
    return await call();
  } catch (error) {
    unstable_rethrow(error);
    console.error("[åtgärd] Nådde inte servern:", error);
    return fallback(actionFailureText(error), error);
  }
}

/** reachOr för åtgärder som svarar ActionResult. */
export async function reach<T>(call: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  return reachOr(call, (error) => ({ ok: false, error }));
}
