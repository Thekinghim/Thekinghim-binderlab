/**
 * Lager, Fyll på och Att göra för automater med Egen app: efter en sparad påfyllning,
 * inventering eller svinn i Binderlab får automaten antalet som ett kommando
 * (./commands.ts createLagerCommands) i stället för en sändning till Awish eller Vndy.
 *
 * Lager registrerar per titel och ett kommando gäller ett fack: ligger titeln i flera fack
 * skapas inget kommando och beskedet säger att påfyllningen ska göras per fack under
 * Fyll på → Fack (automatens nästa räkning stämmer av). Kastar aldrig.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import type { AwishPushStatus } from "@/server/awish/push-status";

import { createLagerCommands } from "./commands";
import { LAGER_MULTI_SLOT_TEXT } from "./commands-model";

/** Automaterna (av de givna) med en kopplad (inte spärrad) Egen app. Kastar aldrig. */
export async function kioskMachineIdSet(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
): Promise<Set<string>> {
  if (machineIds.length === 0) return new Set();
  try {
    const rows = Array.from(
      await db.execute(sql`
        select distinct d.machine_id::text as machine_id from public.kiosk_devices d
        where d.organization_id = ${organizationId}::uuid and d.revoked_at is null
          and d.machine_id in (
            select jsonb_array_elements_text(${JSON.stringify([...new Set(machineIds)])}::jsonb)::uuid)`),
    ) as { machine_id: string }[];
    return new Set(rows.map((r) => r.machine_id));
  } catch (error) {
    console.error(
      "[automat] kunde inte läsa automaternas app",
      error instanceof Error ? error.name : "fel",
    );
    return new Set();
  }
}

/** Beskedet efter en sparad påfyllning eller inventering i automater med Egen app. */
export async function pushSavedKioskMachines(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
  actorId: string | null,
): Promise<AwishPushStatus | undefined> {
  const ids = [...new Set(machineIds)];
  if (ids.length === 0) return undefined;
  const outcomes = await createLagerCommands(db, {
    orgId: organizationId,
    machineIds: ids,
    actorId,
  });
  const created = outcomes.reduce((n, o) => n + o.created, 0);
  const skippedIds = outcomes.filter((o) => o.skipped > 0).map((o) => o.machineId);
  if (skippedIds.length > 0) {
    return {
      state: "manual",
      message: `Sparat i Binderlab. ${LAGER_MULTI_SLOT_TEXT}`,
      manualMachineIds: skippedIds,
    };
  }
  if (created > 0) {
    return {
      state: "sent",
      message: "Sparat och skickat till automaten. Den bekräftar när antalet är ändrat.",
    };
  }
  return undefined;
}
