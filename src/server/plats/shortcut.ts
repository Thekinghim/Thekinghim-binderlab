/**
 * Genvägar (iPhone) för "Var är vi": platsen även när Binderlab är stängt. iPhones inbyggda
 * app Genvägar skickar platsen i bakgrunden till POST /api/plats/v1/genvag med en personlig
 * nyckel (private.location_shortcut_keys, bara hashen sparas).
 *
 * Nyckeln gäller bara medan personen har godkänt att dela, fortfarande är ägare eller admin
 * (medlemskapet äldre än nyckeln) och organisationen inte är arkiverad eller en demo.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { safeErrorForLog } from "@/server/errors";
import type { RateLimiter } from "@/server/rate-limit";
import { clientIp } from "@/server/request-info";

import {
  generateShortcutKey,
  hashShortcutKey,
  parseShortcutBody,
  sameHash,
} from "./shortcut-model";
import { PlatsSetupError, saveFix } from "./store";

async function rows<T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

/** Ny nyckel (den gamla spärras). Bara den som har godkänt att dela. Visas en gång. */
export async function createShortcutKeyFor(
  viewer: Viewer,
  db: Db = getServiceDb(),
): Promise<{ key: string }> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const org = viewer.organization.id;
  const user = viewer.user.userId;
  const [sharing] = await rows<{ ok: boolean }>(
    db,
    sql`select exists (select 1 from private.location_sharing
                        where organization_id = ${org}::uuid and user_id = ${user}::uuid) as ok`,
  );
  if (!sharing?.ok) throw new PlatsSetupError("Godkänn att dela din plats först.");
  const k = generateShortcutKey();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`update private.location_shortcut_keys set revoked_at = now()
           where organization_id = ${org}::uuid and user_id = ${user}::uuid
             and revoked_at is null`,
    );
    await tx.execute(
      sql`insert into private.location_shortcut_keys
            (organization_id, user_id, token_hash, token_prefix)
          values (${org}::uuid, ${user}::uuid, ${k.hash}, ${k.prefix})`,
    );
  });
  return { key: k.key };
}

async function authenticate(
  db: Db,
  key: string,
): Promise<{ id: string; organizationId: string; userId: string } | null> {
  const hash = hashShortcutKey(key);
  const [found] = await rows<{
    id: string;
    organization_id: string;
    user_id: string;
    token_hash: string;
  }>(
    db,
    sql`select k.id::text as id, k.organization_id::text as organization_id,
               k.user_id::text as user_id, k.token_hash
          from private.location_shortcut_keys k
          join public.organizations o on o.id = k.organization_id
         where k.token_hash = ${hash} and k.revoked_at is null
           and o.archived_at is null and not o.is_demo
           and exists (select 1 from private.location_sharing s
                        where s.organization_id = k.organization_id and s.user_id = k.user_id)
           and exists (select 1 from public.memberships m
                        where m.organization_id = k.organization_id and m.user_id = k.user_id
                          and m.role in ('owner', 'admin') and m.created_at <= k.created_at)`,
  );
  if (!found || !sameHash(found.token_hash, hash)) return null;
  return { id: found.id, organizationId: found.organization_id, userId: found.user_id };
}

const NO_STORE = {
  "cache-control": "no-store, max-age=0",
  "CDN-Cache-Control": "no-store",
  "Vercel-CDN-Cache-Control": "no-store",
} as const;

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

export interface ShortcutHttpDeps {
  readonly db: () => Promise<Db>;
  readonly limiter: RateLimiter;
  readonly badLimiter: RateLimiter;
  readonly now?: () => Date;
}

const MAX_BODY = 2_048;

/** POST /api/plats/v1/genvag. Okänd, spärrad och ogiltig nyckel ger samma 401. */
export async function handleShortcut(request: Request, deps: ShortcutHttpDeps): Promise<Response> {
  const now = (deps.now ?? (() => new Date()))();
  const ip = clientIp(request.headers);
  try {
    const limit = await deps.limiter.consume([{ key: `ip:${ip}` }]);
    if (!limit.allowed) return json({ error: "För många anrop." }, 429);
    const declared = Number(request.headers.get("content-length") ?? "0");
    const text = Number.isFinite(declared) && declared > MAX_BODY ? "" : await request.text();
    let body: unknown = null;
    if (text && text.length <= MAX_BODY) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    const parsed = parseShortcutBody(body, now);
    const db = await deps.db();
    const who = parsed ? await authenticate(db, parsed.key) : null;
    if (!parsed || !who) {
      const bad = await deps.badLimiter.consume([{ key: `ip:${ip}` }]);
      if (!bad.allowed) return json({ error: "För många anrop." }, 429);
      return json({ error: "Ogiltig eller spärrad nyckel, eller ingen plats." }, 401);
    }
    await saveFix(db, who.organizationId, who.userId, parsed.fix, now);
    await db.execute(
      sql`update private.location_shortcut_keys set last_seen_at = ${now.toISOString()}::timestamptz
           where id = ${who.id}::uuid and revoked_at is null`,
    );
    return json({ ok: true }, 200);
  } catch (error) {
    console.error("[plats-genvag]", safeErrorForLog(error));
    return json({ error: "Kunde inte spara platsen just nu." }, 500);
  }
}
