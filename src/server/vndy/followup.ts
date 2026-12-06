/**
 * Efter en sparad påfyllning eller inventering i en Vndy-automat (Fyll på, Lager, Att göra,
 * personalens /pafyll): samma andra steg som för Awish (src/server/awish/refill-followup.ts
 * pushSavedMachines), men till Vndy.
 *
 * Sändningen är PÅSLAGEN som standard (./push-flag.ts): antalet skickas till Vndy och
 * beskedet säger "Sparat och skickat till Vndy". Gick det inte fram säger beskedet det, och
 * automaten väntar (cron försöker igen; Datakällor och vakten visar den, med Försök igen).
 * Avstängd (VNDY_PUSH_ENABLED=false) skickas ingenting, och beskedet säger det rakt ut: antalet
 * ska fyllas i hos Vndy också. Beskedet påstår aldrig att något skickades när det inte gjorts.
 */

import "server-only";

import type { Db } from "@/db/client";
import { summariseAwishPush, type AwishPushStatus } from "@/server/awish/push-status";

import { pushStockToVndy, vndyMachinesOf, type VndyPushDeps } from "./push";
import { vndyPushEnabled } from "./push-flag";

/** Beskedet när sändningen till Vndy är avstängd (VNDY_PUSH_ENABLED=false). */
export const VNDY_MANUAL_MESSAGE =
  "Sparat i Binderlab. Vndy uppdateras inte härifrån – fyll i antalet i Vndy också.";

/** Automaterna (av de givna) som är kopplade till Vndy. Kastar aldrig (fel = inga). */
export async function vndyMachineIdSet(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
): Promise<Set<string>> {
  try {
    return new Set((await vndyMachinesOf(db, organizationId, machineIds)).map((r) => r.machine_id));
  } catch (error) {
    console.error(
      "[vndy] kunde inte läsa automaternas plattform",
      error instanceof Error ? error.name : "fel",
    );
    return new Set();
  }
}

/**
 * Beskedet för Vndy-automaterna efter en sparad påfyllning eller inventering. Anroparen har
 * redan kontrollerat rollen och att det inte är en demo. Kastar aldrig.
 */
export async function pushSavedVndyMachines(
  organizationId: string,
  machineIds: readonly string[],
  deps: VndyPushDeps & { serviceDb: Db },
): Promise<AwishPushStatus | undefined> {
  const ids = [...new Set(machineIds)];
  if (ids.length === 0) return undefined;
  if (!vndyPushEnabled(deps.env ?? process.env)) {
    return { state: "manual", message: VNDY_MANUAL_MESSAGE, manualMachineIds: ids };
  }
  try {
    const pushed = await pushStockToVndy(organizationId, ids, deps);
    if (pushed.status === "off") {
      if (pushed.reason === "no_source") return undefined;
      return { state: "manual", message: VNDY_MANUAL_MESSAGE, manualMachineIds: ids };
    }
    const summary = summariseAwishPush({ ...pushed, platformName: "Vndy" }, ids);
    if (!summary) return undefined;
    // Utan `kind`: översättningarna i Fyll på gäller Awish, så serverns text (som säger Vndy)
    // visas. Ingen påminnelse om omstart (den gäller Awish-automater).
    const rest: AwishPushStatus = { ...summary };
    delete rest.kind;
    delete rest.updatedMachineIds;
    return rest;
  } catch (error) {
    console.error(
      "[vndy] sändningen efter påfyllningen",
      error instanceof Error ? error.name : "fel",
    );
    return {
      state: "error",
      message: "Sparat i Binderlab. Till Vndy gick det inte just nu.",
      failedMachineIds: ids,
    };
  }
}
