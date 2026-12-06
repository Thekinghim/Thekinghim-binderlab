/**
 * VNDY_PUSH_ENABLED: skickar appen antal till Vndy efter en påfyllning eller inventering?
 *
 * PÅSLAGET som standard. Vndys skrivanrop (PUT /machines/{id}/slots/{slotNo}/stock med
 * {quantity, expectedQuantity} och Idempotency-Key) är bekräftat mot riktiga Vndy
 * (2026-12-06, docs/vndy-api.md). Bara ett uttryckligt nej stänger av: "false", "0", "off",
 * "no" eller "nej" (stora eller små bokstäver). Avstängt: en påfyllning i appen sparas i
 * Binderlab, beskedet säger att antalet ska fyllas i hos Vndy, och påfyllningen hålls kvar
 * tills Vndy visar den (högst 24 h, ./stock.ts); sedan gäller Vndys antal.
 */

const OFF = new Set(["false", "0", "off", "no", "nej"]);

export function vndyPushEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.VNDY_PUSH_ENABLED?.trim().toLowerCase();
  return v === undefined || !OFF.has(v);
}
