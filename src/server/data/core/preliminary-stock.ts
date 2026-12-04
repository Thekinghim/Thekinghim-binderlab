/**
 * TILLFÄLLIGT: köpen som Awish inte registrerat, för Preliminärt saldo (av/på och bakgrund i
 * src/lib/preliminary-stock.ts). Läses med public.preliminary_stock_gaps som användaren: den
 * kontrollerar rollen och returnerar bara antal (påfyllaren får inte läsa orders).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Tx } from "@/db/client";
import type { UnregisteredSales } from "@/domain/preliminary-stock";
import type { MemberRole } from "@/db/schema";
import { PRELIMINARY_STOCK_ENABLED, PRELIMINARY_STOCK_SINCE } from "@/lib/preliminary-stock";

/** Roller som får läsa köpen (samma som databasfunktionen). */
export const PRELIMINARY_STOCK_ROLES = [
  "owner",
  "admin",
  "refiller",
  "viewer",
] as const satisfies readonly MemberRole[];

export function canSeePreliminaryStock(role: string): boolean {
  return PRELIMINARY_STOCK_ENABLED && (PRELIMINARY_STOCK_ROLES as readonly string[]).includes(role);
}

/**
 * Köpen per automatplats och titel. Tom lista när funktionen är avstängd. Anroparen har redan
 * kontrollerat rollen (canSeePreliminaryStock); databasen nekar andra roller (42501).
 *
 * Frågan går i en egen savepoint: misslyckas den (t.ex. migreringen är inte körd än) visas
 * saldot som förut i stället för att sidan (och transaktionen) stoppas.
 */
export async function queryUnregisteredSales(tx: Tx, orgId: string): Promise<UnregisteredSales[]> {
  if (!PRELIMINARY_STOCK_ENABLED) return [];
  let result;
  try {
    result = await tx.transaction((sp) =>
      sp.execute(
        sql`select location_id::text as location_id, title_id::text as title_id, unregistered
            from public.preliminary_stock_gaps(${orgId}::uuid, ${PRELIMINARY_STOCK_SINCE}::timestamptz)`,
      ),
    );
  } catch (error) {
    console.warn("[preliminärt saldo] köpen kunde inte läsas:", error);
    return [];
  }
  return (
    Array.from(result) as { location_id: string; title_id: string; unregistered: number }[]
  ).map((r) => ({
    locationId: String(r.location_id),
    titleId: String(r.title_id),
    unregistered: Number(r.unregistered),
  }));
}
