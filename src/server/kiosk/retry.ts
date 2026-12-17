/**
 * "Försök igen" för parkerade händelser (Styrning → Logg). En händelse parkeras efter fem
 * misslyckade försök (databasen, en kort störning) eller direkt när innehållet är fel. Ett
 * parkerat köp blir varken order från automaten eller från Nayax (Nayax-köpet i fönstret är
 * 'kiosk'), så ägaren måste kunna räkna in det när felet är åtgärdat (t.ex. en stängd månad,
 * ett fack som saknades).
 *
 * Bara den kopplade (inte spärrade) enhetens händelser: en spärrad enhets händelser räknas
 * aldrig in (Nayax-fönstret slutar vid dess sista inräknade köp). Ägare och admin, aldrig demo.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/db/client";
import { expireAppData } from "@/server/data/core";
import type { Viewer } from "@/server/data/core/loaders";

import { deviceLock, projectDeviceEvents } from "./events";
import { MAX_PROJECTION_ATTEMPTS } from "./limits";
import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  kioskMachineFor,
  liveDeviceOf,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";

export const retryParkedSchema = z.object({ machineId: z.string().uuid("Automaten saknas.") });

export async function retryParkedKioskEventsFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: () => Date } = {},
): Promise<{ message: string; projected: number; parked: number }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = retryParkedSchema.parse(raw);
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const orgId = viewer.organization.id;
  const device = await liveDeviceOf(db, orgId, machine.id);
  if (!device || !device.confirmed) {
    throw new KioskPanelError(
      "Automaten har ingen kopplad Egen app. En spärrad enhets händelser räknas aldrig in.",
    );
  }
  const reset = await db.transaction(async (tx) => {
    await tx.execute(deviceLock(device.id));
    return rowsOf<{ seq: string | number }>(
      tx,
      sql`update public.kiosk_events
          set projection_attempts = 0, projection_error = null
          where organization_id = ${orgId}::uuid and device_id = ${device.id}::uuid
            and machine_id = ${machine.id}::uuid
            and projected_at is null and projection_attempts >= ${MAX_PROJECTION_ATTEMPTS}
          returning seq`,
    );
  });
  if (reset.length === 0) {
    return {
      message: "Inga parkerade händelser från den kopplade enheten.",
      projected: 0,
      parked: 0,
    };
  }
  const r = await projectDeviceEvents(
    db,
    { orgId, deviceId: device.id, machineId: machine.id },
    deps.now ? { now: deps.now } : {},
  );
  if (r.projected > 0) expireAppData(orgId);
  const still = r.parked.length + (r.failed ? 1 : 0);
  return {
    message:
      still === 0
        ? `${r.projected} ${r.projected === 1 ? "händelse räknades" : "händelser räknades"} in.`
        : `${r.projected} räknades in, ${still} gick fortfarande inte. Se felet i loggen.`,
    projected: r.projected,
    parked: still,
  };
}
