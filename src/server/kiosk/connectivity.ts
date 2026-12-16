/**
 * Automatens anslutning (online/offline) för Binderlab Automat, i samma kolumner som Awish
 * och Vndy (source_machines.awish_*), så att Drift, machine_connectivity och offlinelarmet
 * fungerar som förut.
 *
 * - Livstecknet (POST /heartbeat) säger "online" via saveConnectivity (src/server/awish/sync.ts),
 *   som har övergångarna (online_at, offline_since, fladder, butikens strömtider). Den läser
 *   bara id, isOnline och status ur automaten.
 * - Cron (/api/cron/awish, var femte minut) säger "offline" för automater utan livstecken på
 *   10 minuter. Läget skrivs om varje körning (som när Awish säger offline), så att det är
 *   färskt för larmet; avbrottet räknas från det senaste livstecknet.
 *
 * Skriver aldrig stock_locations.awish_synced_at (src/server/awish/refill-followup.ts läser
 * det som "Awish-automat").
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { saveConnectivity, type FetchedMachine } from "@/server/awish/sync";

/** Utan livstecken så här länge räknas automaten som offline. */
export const KIOSK_OFFLINE_AFTER_MS = 10 * 60_000;

function observed(machineId: string, isOnline: boolean): FetchedMachine {
  // saveConnectivity läser bara id, isOnline och status (sync.ts).
  return { id: machineId, isOnline, status: isOnline ? "online" : "offline" } as FetchedMachine;
}

/** Livstecken: automaten är online nu. */
export async function markKioskOnline(
  db: Db | Tx,
  input: { orgId: string; dataSourceId: string; machineId: string },
  at: Date,
): Promise<void> {
  await saveConnectivity(
    db as Db,
    { id: input.dataSourceId, organization_id: input.orgId },
    [observed(input.machineId, true)],
    at,
  );
}

/**
 * Automater med en levande, bekräftad enhet utan livstecken på 10 minuter: offline.
 * Svarar organisationerna som fick ett läge (för offlinelarmet).
 */
export async function markStaleKioskOffline(db: Db, now: Date = new Date()): Promise<string[]> {
  const stale = Array.from(
    await db.execute(
      sql`select d.organization_id::text as org_id, d.data_source_id::text as source_id,
                 d.machine_id::text as machine_id, d.last_seen_at
          from public.kiosk_devices d
          join public.organizations o on o.id = d.organization_id
          join public.data_sources ds
            on ds.organization_id = d.organization_id and ds.id = d.data_source_id
          join public.source_machines sm
            on sm.organization_id = d.organization_id and sm.id = d.source_machine_id
          where d.revoked_at is null and d.confirmed_at is not null
            and o.archived_at is null and not o.is_demo and ds.archived_at is null
            and sm.awish_seen_at is not null
            and (d.last_seen_at is null
                 or d.last_seen_at < ${now.toISOString()}::timestamptz
                                     - make_interval(secs => ${KIOSK_OFFLINE_AFTER_MS / 1000}))`,
    ),
  ) as { org_id: string; source_id: string; machine_id: string; last_seen_at: Date | null }[];
  if (stale.length === 0) return [];
  const bySource = new Map<string, { orgId: string; machines: string[] }>();
  for (const r of stale) {
    const entry = bySource.get(r.source_id) ?? { orgId: r.org_id, machines: [] };
    entry.machines.push(r.machine_id);
    bySource.set(r.source_id, entry);
  }
  for (const [sourceId, entry] of bySource) {
    await saveConnectivity(
      db,
      { id: sourceId, organization_id: entry.orgId },
      entry.machines.map((m) => observed(m, false)),
      now,
    );
  }
  // Ett avbrott som började nu räknas från det senaste livstecknet.
  await db.execute(
    sql`update public.source_machines sm
        set awish_offline_since = d.last_seen_at
        from public.kiosk_devices d
        where d.organization_id = sm.organization_id and d.source_machine_id = sm.id
          and d.revoked_at is null and d.last_seen_at is not null
          and sm.awish_offline_since = ${now.toISOString()}::timestamptz
          and d.last_seen_at < sm.awish_offline_since
          and (sm.awish_online_at is null or d.last_seen_at >= sm.awish_online_at)`,
  );
  return [...new Set(stale.map((r) => r.org_id))];
}

/**
 * Organisationerna med en levande, bekräftad enhet: offlinelarmet utvärderas för dem varje
 * körning (också när automaten kommit tillbaka, så att larmet stängs).
 */
export async function kioskOrgIds(db: Db): Promise<string[]> {
  const rows = Array.from(
    await db.execute(
      sql`select distinct d.organization_id::text as org_id
          from public.kiosk_devices d
          join public.organizations o on o.id = d.organization_id
          where d.revoked_at is null and d.confirmed_at is not null
            and o.archived_at is null and not o.is_demo`,
    ),
  ) as { org_id: string }[];
  return rows.map((r) => r.org_id);
}
