/**
 * Widgetnycklarna på Inställningar → Widget: skapa (nyckeln visas en gång), spärra och lista
 * de egna. Bara ägare och admin, aldrig i en demo. Varje person ser och spärrar bara sina
 * egna nycklar. Raderna ligger i private.widget_tokens (bara servern), så rollen kontrolleras
 * här mot databasen (requireViewerRole) innan något läses eller skrivs.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { getServiceDb, type Db } from "@/db/client";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { isDemoFor } from "@/server/demo/guard";

import { generateWidgetToken } from "./token";

/** Högst så många nycklar som inte är spärrade, per person och organisation. */
export const MAX_ACTIVE_WIDGET_TOKENS = 5;

export class WidgetSetupError extends Error {}

export const createWidgetTokenSchema = z.object({
  label: z
    .string()
    .trim()
    .max(60, "Namnet får vara högst 60 tecken.")
    .optional()
    .transform((v) => v ?? ""),
});

export const revokeWidgetTokenSchema = z.object({
  id: z.string().uuid("Okänd nyckel."),
});

export interface WidgetTokenView {
  readonly id: string;
  readonly label: string;
  readonly prefix: string;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
}

export interface CreatedWidgetToken {
  readonly id: string;
  /** Visas en gång. */
  readonly token: string;
}

async function operatorOutsideDemo(viewer: Viewer): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new WidgetSetupError("Widgeten finns inte i demon.");
  }
}

const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : new Date(v as string | Date).toISOString();

export async function listWidgetTokensFor(
  viewer: Viewer,
  db: Db = getServiceDb(),
): Promise<WidgetTokenView[]> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const rows = Array.from(
    await db.execute(
      sql`select id::text as id, label, token_prefix, created_at, last_seen_at, revoked_at
            from private.widget_tokens
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid
           order by revoked_at is not null, created_at desc
           limit 20`,
    ),
  ) as {
    id: string;
    label: string;
    token_prefix: string;
    created_at: string | Date;
    last_seen_at: string | Date | null;
    revoked_at: string | Date | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    prefix: r.token_prefix,
    createdAt: iso(r.created_at)!,
    lastSeenAt: iso(r.last_seen_at),
    revokedAt: iso(r.revoked_at),
  }));
}

export async function createWidgetTokenFor(
  viewer: Viewer,
  input: z.infer<typeof createWidgetTokenSchema>,
  db: Db = getServiceDb(),
): Promise<CreatedWidgetToken> {
  await operatorOutsideDemo(viewer);
  const t = generateWidgetToken();
  const [row] = Array.from(
    await db.execute(
      sql`insert into private.widget_tokens (organization_id, user_id, label, token_hash, token_prefix)
          select ${viewer.organization.id}::uuid, ${viewer.user.userId}::uuid, ${input.label},
                 ${t.hash}, ${t.prefix}
           where (select count(*) from private.widget_tokens
                   where organization_id = ${viewer.organization.id}::uuid
                     and user_id = ${viewer.user.userId}::uuid and revoked_at is null)
                 < ${MAX_ACTIVE_WIDGET_TOKENS}
          returning id::text as id`,
    ),
  ) as { id: string }[];
  if (!row) {
    throw new WidgetSetupError(
      `Du har redan ${MAX_ACTIVE_WIDGET_TOKENS} nycklar. Spärra en gammal först.`,
    );
  }
  return { id: row.id, token: t.token };
}

export async function revokeWidgetTokenFor(
  viewer: Viewer,
  input: z.infer<typeof revokeWidgetTokenSchema>,
  db: Db = getServiceDb(),
): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const rows = Array.from(
    await db.execute(
      sql`update private.widget_tokens set revoked_at = now()
           where id = ${input.id}::uuid
             and organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid
             and revoked_at is null
          returning id`,
    ),
  );
  if (rows.length === 0) throw new WidgetSetupError("Nyckeln finns inte eller är redan spärrad.");
}
