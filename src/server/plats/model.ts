/**
 * Platsdelning ("Var är vi", /plats) direkt i Binderlab: läsning av platsen som telefonens
 * webbläsare skickar, och godkännandetexten. Rena funktioner, testas i model.test.ts.
 */

import { z } from "zod";

export { initials } from "./initials";

/** Texten personen godkänner. Sparas med godkännandet (private.location_sharing). */
export function consentText(others: readonly string[]): string {
  const who = others.length > 0 ? others.join(", ") : "de andra ägarna och adminerna";
  return (
    `Jag godkänner att ${who} i Binderlab ser var jag är medan Binderlab är öppet på min ` +
    "telefon. Bara den senaste platsen sparas, och jag kan sluta dela när som helst."
  );
}

/** Det webbläsaren skickar (Geolocation API). Tid i millisekunder. */
export const reportSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracy: z.number().finite().min(0).max(100_000).nullable().optional(),
  heading: z.number().finite().nullable().optional(),
  speed: z.number().finite().nullable().optional(),
  at: z.number().finite(),
});

export interface LocationFix {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly headingDeg: number | null;
  readonly speedKmh: number | null;
  readonly recordedAt: Date;
}

/**
 * En plats ur det webbläsaren skickar, annars null. Tid mer än 2 minuter fram eller äldre än
 * 1 timme godtas inte. Riktning bara när telefonen rör sig (över 3 km/h); fart i km/h.
 */
export function parseReport(raw: unknown, now: Date): LocationFix | null {
  const r = reportSchema.safeParse(raw);
  if (!r.success) return null;
  const { lat, lng, accuracy, heading, speed, at } = r.data;
  const age = now.getTime() - at;
  if (age < -2 * 60_000 || age > 60 * 60_000) return null;
  const kmh = speed !== null && speed !== undefined && speed >= 0 ? speed * 3.6 : null;
  const moving = kmh !== null && kmh >= 3;
  return {
    latitude: lat,
    longitude: lng,
    accuracyM: accuracy !== null && accuracy !== undefined ? Math.round(accuracy) : null,
    headingDeg:
      moving && heading !== null && heading !== undefined && heading >= 0
        ? Math.round(heading) % 360
        : null,
    speedKmh: kmh !== null ? Math.min(400, Math.round(kmh)) : null,
    recordedAt: new Date(Math.min(at, now.getTime())),
  };
}

export interface SharedPerson {
  readonly userId: string;
  readonly name: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly headingDeg: number | null;
  readonly speedKmh: number | null;
  readonly recordedAt: string;
}
