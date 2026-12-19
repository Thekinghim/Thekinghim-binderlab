/**
 * Platsdelning ("Var är vi", /plats) direkt i Binderlab, utan någon annan app. Telefonens
 * webbläsare skickar platsen medan Binderlab är öppet, som den inloggade personen själv.
 *
 * - Bara ägare och admin, i en organisation som inte är arkiverad eller en demo.
 * - Ömsesidigt godkännande: personens plats sparas bara efter att personen godkänt
 *   (private.location_sharing, med texten), och man ser andra bara medan man själv delar.
 * - Bara den senaste platsen sparas. Slutar man dela raderas godkännandet och platsen.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { CITY_POINTS } from "@/app/(app)/butiker/_lib/map-model";
import { getServiceDb, type Db } from "@/db/client";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { isDemoFor } from "@/server/demo/guard";

import { consentText, type LocationFix, type SharedPerson } from "./model";

export class PlatsSetupError extends Error {}

const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : new Date(v as string | Date).toISOString();

async function rows<T>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

/** Platser tas emot högst så här ofta per person (webbläsaren skickar själv sällan oftare). */
const MIN_INTERVAL_S = 3;

async function operatorOutsideDemo(viewer: Viewer): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new PlatsSetupError("Platsdelning finns inte i demon.");
  }
}

/** Ägarna och adminerna i organisationen (utom personen själv), med namn. */
async function otherOperators(
  db: Db,
  viewer: Viewer,
): Promise<{ userId: string; name: string; sharing: boolean }[]> {
  const found = await rows<{ user_id: string; name: string | null; sharing: boolean }>(
    db,
    sql`select m.user_id::text as user_id, p.display_name as name,
               exists (select 1 from private.location_sharing s
                        where s.organization_id = m.organization_id and s.user_id = m.user_id)
                 as sharing
          from public.memberships m
          left join public.profiles p
            on p.organization_id = m.organization_id and p.user_id = m.user_id
               and p.anonymized_at is null
         where m.organization_id = ${viewer.organization.id}::uuid
           and m.role in ('owner', 'admin')
           and m.user_id <> ${viewer.user.userId}::uuid
         order by p.display_name nulls last, m.user_id`,
  );
  return found.map((r) => ({
    userId: r.user_id,
    name: (r.name ?? "").trim() || "Okänd",
    sharing: Boolean(r.sharing),
  }));
}

/** Godkännandetexten som visas innan man börjar dela. */
export async function consentTextFor(viewer: Viewer, db: Db = getServiceDb()): Promise<string> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  return consentText((await otherOperators(db, viewer)).map((o) => o.name));
}

/** Börja dela: personen har godkänt texten (som sparas). Aldrig i en demo. */
export async function startSharingFor(
  viewer: Viewer,
  input: { consent: boolean },
  db: Db = getServiceDb(),
): Promise<void> {
  await operatorOutsideDemo(viewer);
  if (input.consent !== true) throw new PlatsSetupError("Du behöver godkänna först.");
  const text = consentText((await otherOperators(db, viewer)).map((o) => o.name));
  await db.execute(
    sql`insert into private.location_sharing (organization_id, user_id, consent_text)
        values (${viewer.organization.id}::uuid, ${viewer.user.userId}::uuid, ${text})
        on conflict (organization_id, user_id) do update
          set consent_text = excluded.consent_text, started_at = now()`,
  );
}

/** Sluta dela: godkännandet och den sparade platsen raderas. */
export async function stopSharingFor(viewer: Viewer, db: Db = getServiceDb()): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`delete from private.location_sharing
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid`,
    );
    await tx.execute(
      sql`delete from private.member_locations
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid`,
    );
    await tx.execute(
      sql`update private.location_shortcut_keys set revoked_at = now()
           where organization_id = ${viewer.organization.id}::uuid
             and user_id = ${viewer.user.userId}::uuid and revoked_at is null`,
    );
  });
}

/**
 * Sparar personens plats, bara om personen delar (i samma sats) och den är nyare än den
 * sparade. Returnerar om personen delar (false: telefonen ska sluta skicka).
 */
export async function reportLocationFor(
  viewer: Viewer,
  fix: LocationFix,
  now: Date,
  db: Db = getServiceDb(),
): Promise<{ sharing: boolean }> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const org = viewer.organization.id;
  const user = viewer.user.userId;
  const [sharing] = await rows<{ ok: boolean }>(
    db,
    sql`select exists (
          select 1 from private.location_sharing s
            join public.organizations o on o.id = s.organization_id
           where s.organization_id = ${org}::uuid and s.user_id = ${user}::uuid
             and o.archived_at is null and not o.is_demo) as ok`,
  );
  if (!sharing?.ok) return { sharing: false };
  await saveFix(db, org, user, fix, now);
  return { sharing: true };
}

/**
 * Sparar platsen för personen, bara om personen delar (i samma sats) och den är nyare än
 * den sparade (och inte tätare än var 3:e sekund).
 */
export async function saveFix(
  db: Db,
  org: string,
  user: string,
  fix: LocationFix,
  now: Date,
): Promise<void> {
  await db.execute(
    sql`insert into private.member_locations
          (organization_id, user_id, latitude, longitude, accuracy_m, heading_deg, speed_kmh,
           recorded_at, received_at)
        select ${org}::uuid, ${user}::uuid, ${fix.latitude}, ${fix.longitude}, ${fix.accuracyM},
               ${fix.headingDeg}, ${fix.speedKmh}, ${fix.recordedAt.toISOString()}::timestamptz,
               ${now.toISOString()}::timestamptz
         where exists (select 1 from private.location_sharing
                        where organization_id = ${org}::uuid and user_id = ${user}::uuid)
        on conflict (organization_id, user_id) do update
          set latitude = excluded.latitude, longitude = excluded.longitude,
              accuracy_m = excluded.accuracy_m, heading_deg = excluded.heading_deg,
              speed_kmh = excluded.speed_kmh, recorded_at = excluded.recorded_at,
              received_at = excluded.received_at
          where private.member_locations.recorded_at <= excluded.recorded_at
            and private.member_locations.received_at
                <= excluded.received_at - make_interval(secs => ${MIN_INTERVAL_S})`,
  );
}

export interface PlatsPerson extends SharedPerson {
  readonly me: boolean;
}

export interface PlatsStore {
  readonly lat: number;
  readonly lng: number;
  readonly name: string;
}

export interface PlatsOther {
  readonly userId: string;
  readonly name: string;
  /** Har personen godkänt att dela? */
  readonly sharing: boolean;
}

export interface PlatsView {
  /** Har jag godkänt att dela? Bara då syns de andras platser. */
  readonly sharing: boolean;
  /** De andra ägarna och adminerna och om de delar (namn, aldrig plats). */
  readonly others: PlatsOther[];
  /** Platserna: tomt om jag inte delar. */
  readonly people: PlatsPerson[];
  readonly stores: PlatsStore[];
  /** Texten man godkänner. */
  readonly consent: string;
  /** Genvägar (iPhone): finns en nyckel, och när skickade den senast? */
  readonly shortcut: { readonly hasKey: boolean; readonly lastSeenAt: string | null };
}

/** Alla som delar, i organisationen, och som fortfarande är ägare eller admin. */
async function sharedLocations(db: Db, organizationId: string): Promise<SharedPerson[]> {
  const found = await rows<{
    user_id: string;
    name: string | null;
    latitude: number;
    longitude: number;
    accuracy_m: number | null;
    heading_deg: number | null;
    speed_kmh: number | null;
    recorded_at: string | Date;
  }>(
    db,
    sql`select l.user_id::text as user_id, p.display_name as name, l.latitude, l.longitude,
               l.accuracy_m, l.heading_deg, l.speed_kmh, l.recorded_at
          from private.member_locations l
          join private.location_sharing s
            on s.organization_id = l.organization_id and s.user_id = l.user_id
          join public.memberships m
            on m.organization_id = l.organization_id and m.user_id = l.user_id
           and m.role in ('owner', 'admin')
          left join public.profiles p
            on p.organization_id = l.organization_id and p.user_id = l.user_id
               and p.anonymized_at is null
         where l.organization_id = ${organizationId}::uuid
         order by p.display_name nulls last, l.user_id`,
  );
  const n = (v: number | null) => (v === null ? null : Number(v));
  return found.map((r) => ({
    userId: r.user_id,
    name: (r.name ?? "").trim() || "Okänd",
    latitude: Number(r.latitude),
    longitude: Number(r.longitude),
    accuracyM: n(r.accuracy_m),
    headingDeg: n(r.heading_deg),
    speedKmh: n(r.speed_kmh),
    recordedAt: iso(r.recorded_at)!,
  }));
}

export async function loadPlatsFor(viewer: Viewer, db: Db = getServiceDb()): Promise<PlatsView> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const org = viewer.organization.id;
  const [mine] = await rows<{ ok: boolean }>(
    db,
    sql`select exists (select 1 from private.location_sharing
                        where organization_id = ${org}::uuid
                          and user_id = ${viewer.user.userId}::uuid) as ok`,
  );
  const sharing = Boolean(mine?.ok);
  const others = await otherOperators(db, viewer);
  const people = sharing
    ? (await sharedLocations(db, org)).map((p) => ({ ...p, me: p.userId === viewer.user.userId }))
    : [];
  // Butikerna med en automat i dag: egna koordinater, annars ortens mittpunkt.
  const storeRows = await rows<{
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
  const stores = storeRows.flatMap((s) => {
    if (s.lat !== null && s.lng !== null) {
      return [{ lat: Number(s.lat), lng: Number(s.lng), name: s.name }];
    }
    const city = CITY_POINTS[(s.city ?? "").trim().toLocaleLowerCase("sv-SE")];
    return city ? [{ lat: city[1], lng: city[0], name: s.name }] : [];
  });
  const [key] = await rows<{ last_seen_at: string | Date | null }>(
    db,
    sql`select last_seen_at from private.location_shortcut_keys
         where organization_id = ${org}::uuid and user_id = ${viewer.user.userId}::uuid
           and revoked_at is null`,
  );
  return {
    sharing,
    others,
    people,
    stores,
    consent: consentText(others.map((o) => o.name)),
    shortcut: { hasKey: key !== undefined, lastSeenAt: iso(key?.last_seen_at ?? null) },
  };
}
