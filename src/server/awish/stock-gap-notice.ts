/**
 * Raden "Awish saknar N köp i dag - räknade från saldot" (Att göra och Hem): dagens
 * preliminära order från saldot som Awish ännu inte har registrerat (./stock-gap). Bara ägare
 * och admin; andra roller (påfyllare, läsare, butik) får 0. Läses under RLS.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

/** Antalet saknade köp i dag (organisationens tidszon), eller 0. */
export async function loadMissingSalesTodayFor(
  viewer: Viewer,
  now: Date = new Date(),
): Promise<number> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (role !== "owner" && role !== "admin") return 0;
  const rows = await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(
        sql`select count(*)::int as n
            from public.orders o
            join public.organizations org on org.id = o.organization_id
            where o.organization_id = ${viewer.organization.id}::uuid
              and o.stock_gap_from is not null
              and o.replaced_by_order_id is null
              and o.test_purchase_at is null
              -- Testmaskiner larmar inte (köpen sparas som testköp och syns på automatens sida).
              and not exists (
                select 1 from public.machines m
                where m.organization_id = o.organization_id and m.id = o.machine_id and m.is_test)
              and o.business_date = (${now.toISOString()}::timestamptz at time zone org.timezone)::date`,
      ),
    ),
  );
  const n = Number((rows[0] as { n?: unknown } | undefined)?.n ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Som loadMissingSalesTodayFor, men ett fel ger 0 (raden får inte fälla sidan). */
export async function loadMissingSalesTodaySafe(viewer: Viewer, now?: Date): Promise<number> {
  try {
    return await loadMissingSalesTodayFor(viewer, now);
  } catch (error) {
    console.error("[awish] saknade köp kunde inte läsas:", error);
    return 0;
  }
}
