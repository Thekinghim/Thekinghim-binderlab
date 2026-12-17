/**
 * Raden "Välj titel för N Vndy-varor" (Att göra och Hem): varor utan titel som ligger i ett
 * fack (inte dolt) i en Vndy-automat som är kopplad till en automat i Binderlab (inte arkiverad,
 * inte testmaskin: den larmar inte och står inte i Att göra).
 * Varor där ägaren valt "Koppla inte" (match = 'none') räknas inte. Facken med
 * en sådan vara räknas inte i saldot och köpen får ingen titel, så ägaren väljer titeln under
 * Datakällor → Vndy (Varor och titlar). Varor som inte är kort (dryck) räknas tills ägaren
 * väljer en titel eller "Koppla inte (inte ett kort)".
 *
 * Bara ägare och admin; andra roller får 0. Läses under RLS (vndy_lanes och vndy_products
 * syns bara för ägare och admin).
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

/** Antalet varor utan titel i facken i kopplade Vndy-automater, eller 0. */
export async function loadVndyUnmatchedFor(viewer: Viewer): Promise<number> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (role !== "owner" && role !== "admin") return 0;
  const rows = await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(
        sql`select count(distinct p.id)::int as n
            from public.vndy_lanes l
            join public.source_machines sm
              on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
            join public.machines m
              on m.organization_id = sm.organization_id and m.id = sm.machine_id
             and m.archived_at is null and not m.is_test
            join public.data_sources ds
              on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
            join public.vndy_products p
              on p.organization_id = l.organization_id and p.data_source_id = l.data_source_id
             and p.product_id = l.product_id
            where l.organization_id = ${viewer.organization.id}::uuid
              and ds.provider = 'vndy' and ds.archived_at is null
              and sm.machine_id is not null
              and not l.hidden and l.product_id is not null
              and p.title_id is null and p.match is distinct from 'none'`,
      ),
    ),
  );
  const n = Number((rows[0] as { n?: unknown } | undefined)?.n ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Som loadVndyUnmatchedFor, men ett fel ger 0 (raden får inte fälla sidan). */
export async function loadVndyUnmatchedSafe(viewer: Viewer): Promise<number> {
  try {
    return await loadVndyUnmatchedFor(viewer);
  } catch (error) {
    console.error("[vndy] varor utan titel kunde inte läsas:", error);
    return 0;
  }
}
