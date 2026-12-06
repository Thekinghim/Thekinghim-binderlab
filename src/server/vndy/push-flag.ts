/**
 * VNDY_PUSH_ENABLED: skickar appen antal till Vndy efter en påfyllning eller inventering?
 *
 * AVSTÄNGT som standard. Vndys skrivanrop (PUT /machines/{id}/slots/{slotNo}/stock) finns i
 * API-beskrivningen, men innehållet i anropet är inte dokumenterat. Bara exakt "true" slår
 * på sändningen. Avstängt är Vndys antal facit: en påfyllning i appen sparas i Binderlab,
 * beskedet säger att antalet ska fyllas i hos Vndy, och nästa läsning av facken gäller.
 */
export function vndyPushEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.VNDY_PUSH_ENABLED?.trim() === "true";
}
