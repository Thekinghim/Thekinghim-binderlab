/**
 * TILLFÄLLIGT: Preliminärt saldo, medan Awish inte registrerar köp (av/på och bakgrund i
 * src/lib/preliminary-stock.ts). Rena funktioner, testas i preliminary-stock.test.ts.
 *
 * Preliminärt = saldot (stock_levels) − köpen som Awish inte registrerat och som saldot inte
 * räknat bort (public.preliminary_stock_gaps), aldrig under 0. Saldon utan sådana köp är
 * oförändrade.
 */

/** Köp som Awish inte registrerat, per automatplats och titel. */
export interface UnregisteredSales {
  readonly locationId: string;
  readonly titleId: string;
  /** Antal köp (pack), minst 1 för att räknas. */
  readonly unregistered: number;
}

/** Ett saldo, med det preliminära antalet. */
export interface PreliminaryLevel {
  readonly locationId: string;
  readonly titleId: string;
  /** Saldot i appen (stock_levels). */
  readonly book: number;
  /** Saldot minus köpen, minst 0 (eller saldot när inga köp saknas). */
  readonly preliminary: number;
  /** Köp som Awish inte registrerat (0 = inget preliminärt). */
  readonly unregistered: number;
}

const keyOf = (locationId: string, titleId: string) => `${locationId}\u0000${titleId}`;

/** Köpen per plats och titel (`${locationId}\u0000${titleId}`), summerade, bara positiva. */
export function unregisteredByPair(gaps: readonly UnregisteredSales[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const g of gaps) {
    const n = Math.trunc(Number(g.unregistered));
    if (!Number.isFinite(n) || n <= 0) continue;
    const k = keyOf(g.locationId, g.titleId);
    out.set(k, (out.get(k) ?? 0) + n);
  }
  return out;
}

/** Det preliminära antalet för ett saldo: saldot − köpen, minst 0; utan köp saldot. */
export function preliminaryQuantity(book: number, unregistered: number): number {
  const n = Math.max(0, Math.trunc(unregistered));
  if (n === 0) return book;
  return Math.max(0, book - n);
}

/**
 * Preliminärt saldo per plats och titel, i samma ordning som `levels`. Köp på en plats och
 * titel utan saldorad ger ingen rad (det finns inget saldo att dra från).
 */
export function preliminaryLevels(
  levels: readonly { locationId: string; titleId: string; quantity: number }[],
  gaps: readonly UnregisteredSales[],
): PreliminaryLevel[] {
  const byPair = unregisteredByPair(gaps);
  return levels.map((l) => {
    const unregistered = byPair.get(keyOf(l.locationId, l.titleId)) ?? 0;
    return {
      locationId: l.locationId,
      titleId: l.titleId,
      book: l.quantity,
      preliminary: preliminaryQuantity(l.quantity, unregistered),
      unregistered,
    };
  });
}

/**
 * Samma rader med `onHand` sänkt till det preliminära antalet, och `bookOnHand` och
 * `unregistered` på raderna där köp saknas. Övriga rader är samma objekt, oförändrade.
 */
export function withPreliminary<
  T extends { readonly locationId: string; readonly titleId: string; readonly onHand: number },
>(
  rows: readonly T[],
  gaps: readonly UnregisteredSales[],
): (T & { readonly bookOnHand?: number; readonly unregistered?: number })[] {
  const byPair = unregisteredByPair(gaps);
  if (byPair.size === 0) return [...rows];
  return rows.map((r) => {
    const unregistered = byPair.get(keyOf(r.locationId, r.titleId)) ?? 0;
    if (unregistered === 0) return r;
    return {
      ...r,
      onHand: preliminaryQuantity(r.onHand, unregistered),
      bookOnHand: r.onHand,
      unregistered,
    };
  });
}
