/**
 * Nyckeln från widgeten: finns den, är den inte spärrad, och är personen som skapade den
 * fortfarande ägare eller admin (samma roller som kan se och spärra nyckeln) i en organisation
 * som inte är arkiverad eller en demo? Medlemskapet måste vara äldre än nyckeln: en person som
 * tagits bort och bjudits in igen får inte tillbaka en gammal nyckel. Okänd, spärrad och ogiltig nyckel ger samma svar (null). Organisationen
 * kommer alltid från nyckelns rad, aldrig från anropet.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";

import { bearerWidgetToken, hashWidgetToken, sameWidgetHash } from "./token";

export interface WidgetPrincipal {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly userId: string;
}

/** Hur ofta last_seen_at skrivs (widgeten frågar var 15:e minut eller oftare). */
const TOUCH_MS = 5 * 60 * 1000;

export async function authenticateWidget(
  db: Db,
  authorization: string | null,
  now: Date = new Date(),
): Promise<WidgetPrincipal | null> {
  const token = bearerWidgetToken(authorization);
  if (!token) return null;
  const hash = hashWidgetToken(token);
  const found = Array.from(
    await db.execute(
      sql`select t.id::text as id, t.organization_id::text as organization_id,
                 t.user_id::text as user_id, t.token_hash, t.last_seen_at
            from private.widget_tokens t
            join public.organizations o on o.id = t.organization_id
           where t.token_hash = ${hash}
             and t.revoked_at is null
             and o.archived_at is null
             and not o.is_demo
             and exists (
               select 1 from public.memberships m
                where m.organization_id = t.organization_id and m.user_id = t.user_id
                  and m.role in ('owner', 'admin')
                  and m.created_at <= t.created_at
             )`,
    ),
  )[0] as
    | {
        id: string;
        organization_id: string;
        user_id: string;
        token_hash: string;
        last_seen_at: string | Date | null;
      }
    | undefined;
  if (!found || !sameWidgetHash(found.token_hash, hash)) return null;
  const seen = found.last_seen_at ? new Date(found.last_seen_at).getTime() : 0;
  if (now.getTime() - seen > TOUCH_MS) {
    try {
      await db.execute(
        sql`update private.widget_tokens set last_seen_at = ${now.toISOString()}::timestamptz
             where id = ${found.id}::uuid and revoked_at is null`,
      );
    } catch {
      // Bara "senast använd"; svaret till widgeten påverkas inte.
    }
  }
  return { tokenId: found.id, organizationId: found.organization_id, userId: found.user_id };
}
