"use server";

/**
 * Server actions för Lager: registrera påfyllning och inventering. Tunna omslag kring
 * ./_lib/register: indata valideras här (zod), rollen kontrolleras både här
 * (requireContextRole) och i tjänsten mot databasen, och allt skrivs som användaren
 * med RLS. Efter en lyckad registrering räknas alla sidor om (Hem, Att göra, Lager,
 * Lönsamhet …) med revalidateAppData, sist.
 *
 * Svaret innehåller bara antal (saldo före och efter), aldrig belopp.
 */

import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import {
  markAwishMachinesPending,
  pushVndyAfterChange,
  recordCountForAwish,
  undoAwishText,
} from "@/server/awish/refill-followup";
import { requireContextRole, revalidateAppData } from "@/server/data/core";
import { dbErrorMessage } from "@/server/errors";

import { REGISTER_ROLES } from "./_lib/data";
import { currentViewer } from "./_lib/session";
import {
  LagerError,
  registerCountFor,
  registerRefillFor,
  registerWasteFor,
  type RegisterResult,
} from "./_lib/register";
import { alertSchema, countSchema, refillSchema, wasteSchema } from "./_lib/schemas";
import { setSlotAlertFor, SLOT_ALERT_ROLES } from "@/server/data/core/slot-alerts";

export type LagerActionResult =
  | {
      ok: true;
      data: RegisterResult;
      error?: undefined;
      /**
       * Automaten vars antal ska till Awish (pushRefillsToAwish i nästa anrop, så att
       * dialogen inte väntar på Awish). Saknas för lager och svinn.
       */
      awishMachineIds?: string[];
      /** "Awish visar fortfarande 10 … – rätta facket i Awish." (räknat färre än Awish). */
      awishNote?: string;
    }
  | { ok: false; error: string; data?: undefined };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (error instanceof LagerError || error instanceof AuthorizationError) {
    return { ok: false, error: error.message };
  }
  console.error("[lager]", error);
  return { ok: false, error: dbErrorMessage(error) };
}

async function registrar() {
  await requireContextRole(REGISTER_ROLES);
  return currentViewer();
}

/**
 * Påfyllning i en automat. Drar samma antal ur centrallagret om fromWarehouse. Med
 * `clientId` (dialogens id) blir samma påfyllning två gånger en. Automaten väntar sedan på
 * Awish tills klienten skickat antalet (pushRefillsToAwish), eller det automatiska försöket.
 */
export async function registerRefill(raw: unknown): Promise<LagerActionResult> {
  try {
    const viewer = await registrar();
    const input = refillSchema.parse(raw);
    const data = await registerRefillFor(viewer, input);
    const actor = { organizationId: viewer.organization.id, user: viewer.user };
    await markAwishMachinesPending(actor, [input.machineId]);
    await revalidateAppData();
    return { ok: true, data, awishMachineIds: [input.machineId] };
  } catch (error) {
    return failure(error);
  }
}

/**
 * Inventering i en automat eller i centrallagret. I en automat ska antalet till Awish
 * (räknat fler: sändningen höjer facket; räknat färre: Awish kan bara rättas för hand).
 */
export async function registerCount(raw: unknown): Promise<LagerActionResult> {
  try {
    const viewer = await registrar();
    const input = countSchema.parse(raw);
    const data = await registerCountFor(viewer, input);
    if (input.location !== "machine") {
      await revalidateAppData();
      return { ok: true, data };
    }
    const actor = { organizationId: viewer.organization.id, user: viewer.user };
    const lines = await recordCountForAwish(actor, {
      machineId: input.machineId,
      titleId: input.titleId,
      previous: data.previous,
      counted: input.counted,
    });
    await markAwishMachinesPending(actor, [input.machineId]);
    await revalidateAppData();
    const awishNote = undoAwishText(lines);
    return {
      ok: true,
      data,
      awishMachineIds: [input.machineId],
      ...(awishNote ? { awishNote } : {}),
    };
  } catch (error) {
    return failure(error);
  }
}

/**
 * Svinn i en automat (negativt antal, orsaken som anteckning). En Vndy-automat får det lägre
 * antalet direkt (annars skulle Vndy behålla packen och nästa läsning räkna dem som påfyllda).
 */
export async function registerWaste(raw: unknown): Promise<LagerActionResult> {
  try {
    const viewer = await registrar();
    const input = wasteSchema.parse(raw);
    const data = await registerWasteFor(viewer, input);
    await pushVndyAfterChange({ organizationId: viewer.organization.id, user: viewer.user }, [
      input.machineId,
    ]);
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

export type AlertActionResult =
  { ok: true; alertAtUnits: number | null; error?: undefined } | { ok: false; error: string };

/** Larmgräns för en titel i en automat (ägare, admin). null tar bort gränsen. */
export async function setSlotAlert(raw: unknown): Promise<AlertActionResult> {
  try {
    await requireContextRole(SLOT_ALERT_ROLES);
    const viewer = await currentViewer();
    const input = alertSchema.parse(raw);
    const alertAtUnits = await setSlotAlertFor(viewer, input);
    await revalidateAppData();
    return { ok: true, alertAtUnits };
  } catch (error) {
    return failure(error);
  }
}
