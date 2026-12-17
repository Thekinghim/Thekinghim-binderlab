"use server";

/**
 * Server actions för kortet "Egen app" under Datakällor: skapa en kopplingskod för en
 * automat, bekräfta enheten (koden som automaten visar), spärra den och läsa kortet igen
 * (kortet frågar var tredje sekund medan en koppling pågår). Bara ägare och admin (både här
 * och i databasens RPC:er), aldrig i en demo.
 */

import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { getServerEnv } from "@/lib/env";
import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, revalidateAppData } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import {
  confirmKioskDeviceFor,
  confirmKioskDeviceSchema,
  createPairingCodeFor,
  createPairingCodeSchema,
  KioskSetupError,
  loadKioskPanelFor,
  revokeKioskDeviceFor,
  revokeKioskDeviceSchema,
  type KioskPanelData,
  type PairingCodeView,
} from "@/server/kiosk/manage";
import { resolveAppBaseUrl } from "@/server/request-info";

import { currentViewer } from "./_lib/session";
import type { ActionResult } from "./_lib/types";

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (error instanceof KioskSetupError || error instanceof AuthorizationError) {
    return { ok: false, error: error.message };
  }
  console.error("[egen-app]", safeErrorForLog(error));
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return currentViewer();
}

export async function createPairingCode(raw: unknown): Promise<ActionResult<PairingCodeView>> {
  try {
    const viewer = await operator();
    const input = createPairingCodeSchema.parse(raw);
    let baseUrl: string;
    try {
      baseUrl = resolveAppBaseUrl(getServerEnv(), await headers());
    } catch {
      return { ok: false, error: "Appens adress saknas. Koden kan inte skapas." };
    }
    const data = await createPairingCodeFor(viewer, input, baseUrl);
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

export async function confirmKioskDevice(raw: unknown): Promise<ActionResult> {
  try {
    const viewer = await operator();
    const input = confirmKioskDeviceSchema.parse(raw);
    await confirmKioskDeviceFor(viewer, input);
    await revalidateAppData();
    return { ok: true, data: undefined };
  } catch (error) {
    return failure(error);
  }
}

export async function revokeKioskDevice(raw: unknown): Promise<ActionResult> {
  try {
    const viewer = await operator();
    const input = revokeKioskDeviceSchema.parse(raw);
    await revokeKioskDeviceFor(viewer, input);
    await revalidateAppData();
    return { ok: true, data: undefined };
  } catch (error) {
    return failure(error);
  }
}

/** Kortets data igen (polling medan en enhet kopplas). */
export async function loadKioskPanelAction(): Promise<ActionResult<KioskPanelData>> {
  try {
    const viewer = await operator();
    return { ok: true, data: await loadKioskPanelFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}
