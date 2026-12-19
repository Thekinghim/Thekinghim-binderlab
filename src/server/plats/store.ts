/**
 * Platsdelning ("Var är vi", /plats): nyckeln från OwnTracks, spara den senaste platsen,
 * läsa de andras, och börja/sluta dela. Bara ägare och admin i en organisation som inte är
 * arkiverad eller en demo. Raderna ligger i schemat private (bara servern).
 *
 * - Nyckeln gäller bara medan personen fortfarande är ägare eller admin och medlemskapet är
 *   äldre än nyckeln (samma regel som widgeten).
 * - Bara personer som delar (har en aktiv nyckel) syns för de andra. Slutar man dela spärras
 *   nyckeln och platsen raderas.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { CITY_POINTS } from "@/app/(app)/butiker/_lib/map-model";
import { getServiceDb, type Db } from "@/db/client";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { isDemoFor } from "@/server/demo/guard";

import {
  generateLocationToken,
  hashLocationToken,
  locationTokenFromHeader,
  sameLocationHash,
  type Friend,
  type LocationFix,
} from "./model";

export class PlatsSetupError extends Error {}

export interface PlatsPrincipal {
  readonly tokenId: string;
  readonly organizationId: string;
  readonly userId: string;
}

const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : new Date(v as string | Date).toISOString();

async function rows<T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

/** Villkoret att nyckelns person fortfarande får dela plats i organisationen. */
const ACTIVE_TOKEN = (alias: "t") =>
  sql.raw(`
  ${alias}.revoked_at is null
  and exists (select 1 from public.organizations o
               where o.id = ${alias}.organization_id and o.archived_at is null and not o.is_demo)
  and exists (select 1 from public.memberships m
               where m.organization_id = ${alias}.organization_id and m.user_id = ${alias}.user_id
                 and m.role in ('owner', 'admin') and m.created_at <= ${alias}.created_at)`);

export async function authenticateLocation(
  db: Db,
  authorization: string | null,
): Promise<PlatsPrincipal | null> {
  const token = locationTokenFromHeader(authorization);
  if (!token) return null;
  const hash = hashLocationToken(token);
  const [found] = await rows<{
    id: string;
    organization_id: string;
    user_id: string;
    token_hash: string;
  }>(
    db,
    sql`select t.id::text as id, t.organization_id::text as organization_id,
               t.user_id::text as user_id, t.token_hash
          from private.location_tokens t
         where t.token_hash = ${hash} and ${ACTIVE_TOKEN("t")}`,
  );
  if (!found || !sameLocationHash(found.token_hash, hash)) return null;
  return { tokenId: found.id, organizationId: found.organization_id, userId: found.user_id };
}

/** Sparar platsen om den är nyare än den som redan finns (OwnTracks kan skicka i fel ordning). */
export async function saveLocation(
  db: Db,
  who: PlatsPrincipal,
  fix: LocationFix,
  now: Date,
): Promise<void> {
  // Bara medan nyckeln fortfarande gäller (i samma sats): slutar personen dela samtidigt
  // som telefonen skickar sparas ingen plats efteråt.
  await db.execute(
    sql`insert into private.member_locations
          (organization_id, user_id, latitude, longitude, accuracy_m, battery_pct, recorded_at, received_at)
        select ${who.organizationId}::uuid, ${who.userId}::uuid, ${fix.latitude}, ${fix.longitude},
               ${fix.accuracyM}, ${fix.batteryPct}, ${fix.recordedAt.toISOString()}::timestamptz,
               ${now.toISOString()}::timestamptz
         where exists (select 1 from private.location_tokens
                        where id = ${who.tokenId}::uuid and revoked_at is null)
        on conflict (organization_id, user_id) do update
          set latitude = excluded.latitude, longitude = excluded.longitude,
              accuracy_m = excluded.accuracy_m, battery_pct = excluded.battery_pct,
              recorded_at = excluded.recorded_at, received_at = excluded.received_at
          where private.member_locations.recorded_at <= excluded.recorded_at`,
  );
  await db.execute(
    sql`update private.location_tokens set last_seen_at = ${now.toISOString()}::timestamptz
         where id = ${who.tokenId}::uuid and revoked_at is null`,
  );
}

/** Alla som delar sin plats i organisationen just nu (med en sparad plats). */
export async function loadSharedLocations(db: Db, organizationId: string): Promise<Friend[]> {
  const found = await rows<{
    user_id: string;
    name: string | null;
    latitude: number;
    longitude: number;
    accuracy_m: number | null;
    battery_pct: number | null;
    recorded_at: string | Date;
  }>(
    db,
    sql`select l.user_id::text as user_id, p.display_name as name, l.latitude, l.longitude,
               l.accuracy_m, l.battery_pct, l.recorded_at
          from private.member_locations l
          join private.location_tokens t
            on t.organization_id = l.organization_id and t.user_id = l.user_id
          left join public.profiles p
            on p.organization_id = l.organization_id and p.user_id = l.user_id
               and p.anonymized_at is null
         where l.organization_id = ${organizationId}::uuid and ${ACTIVE_TOKEN("t")}
         order by p.display_name nulls last, l.user_id`,
  );
  return found.map((r) => ({
    userId: r.user_id,
    name: (r.name ?? "").trim() || "Okänd",
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
    accuracyM: r.accuracy_m === null ? null : Number(r.accuracy_m),
    batteryPct: r.battery_pct === null ? null : Number(r.battery_pct),
    recordedAt: iso(r.recorded_at)!,
  }));
}

export interface PlatsPerson extends Friend {
  readonly me: boolean;
}

export interface PlatsStore {
  readonly lat: number;
  readonly lng: number;
  readonly name: string;
}

export interface PlatsView {
  readonly sharing: boolean;
  /** När telefonen senast skickade en plats (null = aldrig, t.ex. appen inte inställd än). */
  readonly lastSeenAt: string | null;
  readonly people: PlatsPerson[];
  readonly stores: PlatsStore[];
}

async function requireOperator(viewer: Viewer): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
}

export async function loadPlatsFor(viewer: Viewer, db: Db = getServiceDb()): Promise<PlatsView> {
  await requireOperator(viewer);
  const org = viewer.organization.id;
  const [mine] = await rows<{ last_seen_at: string | Date | null }>(
    db,
    sql`select last_seen_at from private.location_tokens
         where organization_id = ${org}::uuid and user_id = ${viewer.user.userId}::uuid
           and revoked_at is null`,
  );
  const people = (await loadSharedLocations(db, org)).map((p) => ({
    ...p,
    me: p.userId === viewer.user.userId,
  }));
  // Butikerna med en automat i dag och kända koordinater, som prickar på kartan.
  const stores = await rows<{
    lat: number | null;
    lng: number | null;
    name: string;
    city: string | null;
  }>(
    db,
    sql`select distinct s.latitude as lat, s.longitude as lng, s.name, s.city
          from public.stores s
          join public.machine_placements mp
            on mp.organization_id = s.organization_id and mp.store_id = s.id
           and mp.valid_from <= current_date and (mp.valid_to is null or mp.valid_to >= current_date)
          join public.machines m on m.id = mp.machine_id and m.archived_at is null
         where s.organization_id = ${org}::uuid and s.archived_at is null`,
  );
  return {
    sharing: mine !== undefined,
    lastSeenAt: iso(mine?.last_seen_at ?? null),
    people,
    stores: stores.flatMap((s) => {
      // Butikens egna koordinater, annars ortens mittpunkt (samma lista som butikskartan).
      const city = CITY_POINTS[(s.city ?? "").trim().toLocaleLowerCase("sv-SE")];
      if (s.lat !== null && s.lng !== null) {
        return [{ lat: Number(s.lat), lng: Number(s.lng), name: s.name }];
      }
      return city ? [{ lat: city[1], lng: city[0], name: s.name }] : [];
    }),
  };
}

/**
 * Börja dela (eller ställ in en ny telefon): en ny nyckel, den gamla spärras. Nyckeln
 * returneras en gång (för inställningslänken). Aldrig i en demo.
 */
export async function startSharingFor(
  viewer: Viewer,
  db: Db = getServiceDb(),
): Promise<{ token: string }> {
  await requireOperator(viewer);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new PlatsSetupError("Platsdelning finns inte i demon.");
  }
  const t = generateLocationToken();
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`update private.location_tokens set revoked_at = now()
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid and revoked_at is null`,
    );
    // Den gamla telefonens plats visas inte under den nya nyckeln.
    await tx.execute(
      sql`delete from private.member_locations
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid`,
    );
    await tx.execute(
      sql`insert into private.location_tokens (organization_id, user_id, token_hash, token_prefix)
          values (${viewer.organization.id}::uuid, ${viewer.user.userId}::uuid, ${t.hash}, ${t.prefix})`,
    );
  });
  return { token: t.token };
}

/** Sluta dela: nyckeln spärras och den sparade platsen raderas. */
export async function stopSharingFor(viewer: Viewer, db: Db = getServiceDb()): Promise<void> {
  await requireOperator(viewer);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`update private.location_tokens set revoked_at = now()
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid and revoked_at is null`,
    );
    await tx.execute(
      sql`delete from private.member_locations
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid`,
    );
  });
}

/** Namnet som visas för personen (för OwnTracks förkortning). */
export async function displayNameFor(viewer: Viewer, db: Db = getServiceDb()): Promise<string> {
  const [p] = await rows<{ name: string }>(
    db,
    sql`select display_name as name from public.profiles
         where organization_id = ${viewer.organization.id}::uuid
           and user_id = ${viewer.user.userId}::uuid and anonymized_at is null`,
  );
  return p?.name?.trim() || viewer.user.email?.split("@")[0] || "Jag";
}
