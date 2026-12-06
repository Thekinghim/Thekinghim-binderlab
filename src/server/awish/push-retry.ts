/**
 * "Försök igen" i Fyll på, bundet till en given användare (testbart utan Next): skickar
 * antalen till Awish en gång till för automater vars sändning inte gick fram. Rollen
 * kontrolleras mot databasen (ägare, admin, påfyllare); sändningen körs sedan som
 * systemrollen med organisationen ur den kontrollerade sessionen, aldrig ur förfrågan.
 * En automat som inte väntar, eller som hör till en annan organisation, skickas aldrig.
 */

import "server-only";

import { z } from "zod";

import { requireRoleFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { FIELD_REFILL_ROLES } from "@/server/data/field-refills";
import { isDemoFor } from "@/server/demo/guard";

import { getServiceDb } from "@/db/client";
import { pendingVndyPushes, pushStockToVndy, vndyMachinesOf } from "@/server/vndy/push";

import { pushRefillToAwish } from "./control/refill-push";
import { summariseAwishPush, type AwishPushStatus } from "./push-status";
import { retryPendingAwishPushes, type WebPushDeps } from "./web-service";

const input = z.object({ machineId: z.string().uuid().optional() }).optional();

export interface AwishRetryStatus {
  /** Beskedet om försöket; saknas när ingen automat väntade eller push är avstängd. */
  readonly awish?: AwishPushStatus;
  /** Automater som fortfarande väntar. */
  readonly pending: string[];
  /** Sant när den efterfrågade automaten (eller alla) inte väntar längre. */
  readonly cleared: boolean;
}

export async function retryAwishPushFor(
  viewer: Viewer,
  raw: unknown,
  deps: WebPushDeps = {},
): Promise<AwishRetryStatus> {
  const orgId = viewer.organization.id;
  await requireRoleFor(viewer.user, orgId, FIELD_REFILL_ROLES);
  const parsed = input.safeParse(raw);
  const machineId = parsed.success ? (parsed.data?.machineId ?? null) : null;
  // Demo för kunder: inga anrop till Awish.
  if (await isDemoFor(viewer.user, orgId)) return { pending: [], cleared: true };
  // En automat kopplad till Vndy: ett nytt försök till Vndy (src/server/vndy/push.ts).
  if (machineId) {
    const db = deps.serviceDb ?? getServiceDb();
    if ((await vndyMachinesOf(db, orgId, [machineId])).length > 0) {
      const pushed = await pushStockToVndy(orgId, [machineId], {
        serviceDb: db,
        actorId: viewer.user.userId,
      });
      const failed = pushed.machines.some((m) => m.status === "error");
      const awish = summariseAwishPush({ ...pushed, platformName: "Vndy" }, [machineId]);
      return {
        ...(awish ? { awish } : {}),
        pending: failed ? [machineId] : [],
        cleared: !failed,
      };
    }
  }
  // Alla som väntar (Fyll på öppnas, "Försök igen" för flera): också Vndy-automaterna.
  let vndy: { awish?: AwishPushStatus; pending: string[] } = { pending: [] };
  if (!machineId) {
    const db = deps.serviceDb ?? getServiceDb();
    const ids = (await pendingVndyPushes(db, orgId).catch(() => [])).map((p) => p.machineId);
    if (ids.length > 0) {
      const pushed = await pushStockToVndy(orgId, ids, {
        serviceDb: db,
        actorId: viewer.user.userId,
      });
      const failed = pushed.machines.filter((m) => m.status === "error").map((m) => m.machineId);
      const summary = summariseAwishPush({ ...pushed, platformName: "Vndy" }, ids);
      vndy = { ...(summary ? { awish: summary } : {}), pending: failed };
    }
  }
  // Samma väg som påfyllningen (webbpanelen, eller API:t om det valts under Datakällor).
  const out = await retryPendingAwishPushes(orgId, machineId ? [machineId] : null, {
    push: (org, ids, d) => pushRefillToAwish(org, ids, { ...d, actorId: viewer.user.userId }),
    ...deps,
  });
  const awish = (out.push ? summariseAwishPush(out.push) : undefined) ?? vndy.awish;
  const pending = [...new Set([...out.pending, ...vndy.pending])];
  return {
    ...(awish ? { awish } : {}),
    pending,
    cleared: machineId ? !pending.includes(machineId) : pending.length === 0,
  };
}
