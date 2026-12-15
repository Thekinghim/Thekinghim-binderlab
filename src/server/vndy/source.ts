/**
 * Datakällan "Vndy": hitta eller skapa den, läsa token (Vault), läget i
 * data_sources.config.vndy och klienten. Bara servern (systemrollen). Se docs/vndy-api.md.
 *
 * Läget (config.vndy) har aldrig hemligheter: token syns bara som de fyra sista tecknen
 * (token.tokenLast4, satt av public.vndy_save_token).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";

import { createVndyClient, type VndyApi } from "./client";

type Row = Record<string, unknown>;

export async function query<T extends Row>(db: Db | Tx, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

export const VNDY_SOURCE_NAME = "Vndy";

export interface VndySourceRow extends Row {
  id: string;
  organization_id: string;
  secret_ref: string | null;
  config: Record<string, unknown> | null;
  timezone: string;
}

/** Klienten ur miljön (VNDY_API_BASE_URL för tester och en låtsasserver). */
export function defaultVndyConnect(
  token: string,
  env: Record<string, string | undefined> = process.env,
): VndyApi {
  const baseUrl = env.VNDY_API_BASE_URL?.trim() || undefined;
  return createVndyClient(token, { baseUrl });
}

/** En aktiv Vndy-källa (inte arkiverad, inte en demo). */
export async function loadVndySource(db: Db | Tx, id: string): Promise<VndySourceRow | undefined> {
  const [row] = await query<VndySourceRow>(
    db,
    sql`select ds.id::text as id, ds.organization_id::text as organization_id, ds.secret_ref,
               ds.config, o.timezone
        from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.id = ${id}::uuid and ds.provider = 'vndy' and ds.archived_at is null
          and o.archived_at is null and not o.is_demo`,
  );
  return row;
}

/** Organisationens Vndy-källa (id), eller null. */
export async function findVndySourceId(db: Db | Tx, org: string): Promise<string | null> {
  const [row] = await query<{ id: string }>(
    db,
    sql`select id::text as id from public.data_sources
        where organization_id = ${org}::uuid and provider = 'vndy' and archived_at is null`,
  );
  return row?.id ?? null;
}

/** Organisationens Vndy-källa; skapas (en per organisation) om den saknas. */
export async function vndySourceId(db: Db | Tx, org: string): Promise<string> {
  const find = async () =>
    (
      await query<{ id: string }>(
        db,
        sql`select id::text as id from public.data_sources
            where organization_id = ${org}::uuid and provider = 'vndy'`,
      )
    )[0]?.id;
  const found = await find();
  if (found) return found;
  for (const name of [VNDY_SOURCE_NAME, `${VNDY_SOURCE_NAME} (API)`]) {
    await db.execute(
      sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
          select o.id, 'vndy', ${name}, o.timezone
          from public.organizations o where o.id = ${org}::uuid
          on conflict do nothing`,
    );
    const id = await find();
    if (id) return id;
  }
  throw new Error("Datakällan för Vndy kunde inte skapas.");
}

/** Token ur Vault (systemrollen). null när ingen är sparad. */
export async function readVndyToken(db: Db | Tx, source: VndySourceRow): Promise<string | null> {
  if (!source.secret_ref) return null;
  if (!source.secret_ref.startsWith(`${source.organization_id}/vndy:`)) return null;
  const [row] = await query<{ token: string | null }>(
    db,
    sql`select private.vndy_read_token(${source.id}::uuid) as token`,
  );
  return typeof row?.token === "string" && row.token !== "" ? row.token : null;
}

/** Läget i config.vndy (översta nivån). Aldrig hemligheter. */
export async function writeVndyState(
  db: Db | Tx,
  sourceId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await db.execute(
    sql`update public.data_sources ds
        set config = jsonb_set(ds.config, '{vndy}',
              coalesce(ds.config -> 'vndy', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)
        where ds.id = ${sourceId}::uuid and ds.provider = 'vndy'`,
  );
}

/**
 * Läget för en automat i config.vndy.machines.<Vndys id>. Är config.vndy.machines inte ett
 * objekt (antalet automater sparades tidigare där och skrev över läget per automat) börjar
 * det om som ett tomt objekt.
 */
export async function writeVndyMachineState(
  db: Db | Tx,
  sourceId: string,
  externalId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await db.execute(
    sql`update public.data_sources ds
        set config = jsonb_set(
              jsonb_set(
                jsonb_set(ds.config, '{vndy}', coalesce(ds.config -> 'vndy', '{}'::jsonb)),
                '{vndy,machines}',
                case when jsonb_typeof(ds.config #> '{vndy,machines}') = 'object'
                  then ds.config #> '{vndy,machines}' else '{}'::jsonb end
              ),
              array['vndy', 'machines', ${externalId}]::text[],
              coalesce(ds.config #> array['vndy', 'machines', ${externalId}]::text[], '{}'::jsonb)
                || ${JSON.stringify(patch)}::jsonb
            )
        where ds.id = ${sourceId}::uuid and ds.provider = 'vndy'`,
  );
}

export function vndyState(config: unknown): Record<string, unknown> {
  const c = config as Record<string, unknown> | null;
  const v = c?.vndy;
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function vndyMachineState(config: unknown, externalId: string): Record<string, unknown> {
  const machines = vndyState(config).machines;
  if (typeof machines !== "object" || machines === null) return {};
  const m = (machines as Record<string, unknown>)[externalId];
  return typeof m === "object" && m !== null && !Array.isArray(m)
    ? (m as Record<string, unknown>)
    : {};
}
