/**
 * Datakällan "Egen app" (provider 'kiosk') och källautomaten per automat. Bara servern
 * (systemrollen).
 *
 * Källautomaten är per AUTOMAT, inte per enhet: external_id = machines.id. En ny koppling
 * av samma automat (ny enhet efter en spärr) återanvänder raden, så att anslutningen
 * (private.machine_connectivity_rows, senaste awish_seen_at per automat) aldrig ser en gammal
 * tvilling.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";

type Executor = Db | Tx;

export const KIOSK_SOURCE_NAME = "Egen app";

/** Organisationens källa "Egen app"; skapas om den saknas (en per organisation). */
export async function ensureKioskSource(db: Executor, orgId: string): Promise<string> {
  const [row] = Array.from(
    await db.execute(sql`select private.kiosk_ensure_source(${orgId}::uuid)::text as id`),
  ) as { id: string }[];
  if (!row?.id) throw new Error("Datakällan Egen app kunde inte skapas.");
  return row.id;
}

/** Källautomaten för automaten i källan (skapas en gång, kopplad till automaten). */
export async function ensureKioskSourceMachine(
  db: Executor,
  input: { orgId: string; dataSourceId: string; machineId: string; machineCode: string },
): Promise<string> {
  await db.execute(
    sql`insert into public.source_machines (organization_id, data_source_id, external_id,
          external_name, machine_id)
        values (${input.orgId}::uuid, ${input.dataSourceId}::uuid, ${input.machineId},
          ${input.machineCode}, ${input.machineId}::uuid)
        on conflict (organization_id, data_source_id, external_id) do nothing`,
  );
  const [row] = Array.from(
    await db.execute(
      sql`select id::text as id, machine_id::text as machine_id from public.source_machines
          where organization_id = ${input.orgId}::uuid and data_source_id = ${input.dataSourceId}::uuid
            and external_id = ${input.machineId}`,
    ),
  ) as { id: string; machine_id: string | null }[];
  if (!row) throw new Error("Källautomaten kunde inte skapas.");
  if (row.machine_id !== input.machineId) {
    // Kopplingen togs bort (automaten arkiverades och kom tillbaka): koppla igen.
    await db.execute(
      sql`update public.source_machines set machine_id = ${input.machineId}::uuid
          where organization_id = ${input.orgId}::uuid and id = ${row.id}::uuid`,
    );
  }
  return row.id;
}
