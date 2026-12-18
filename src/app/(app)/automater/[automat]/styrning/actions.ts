"use server";

/**
 * Server actions för Styrning (automater med Egen app). Tunna omslag: rollen kontrolleras här
 * och i tjänsterna (src/server/kiosk/*) mot databasen, indata valideras med zod i tjänsterna
 * och organisationen är alltid den inloggades aktiva. Stopp, fack och priser: ägare och admin.
 * Antal (påfyllning, inventering, svinn): ägare, admin och påfyllare; svaret har inga kronor.
 */

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import { CAMPAIGN_IMAGE_MAX_BYTES } from "@/server/campaigns/model";
import { requireContextRole, requireViewer, revalidateAppData } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { createStockCommandFor } from "@/server/kiosk/commands";
import { setSlotStoppedFor, startMachineFor, stopMachineFor } from "@/server/kiosk/controls";
import { cancelDeviceCommandFor, createDeviceCommandFor } from "@/server/kiosk/device-commands";
import {
  KIOSK_COMMAND_ROLES,
  KIOSK_FORBIDDEN,
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
} from "@/server/kiosk/panel-common";
import { acceptKioskPriceFor } from "@/server/kiosk/price-ack";
import {
  KioskStaleError,
  previewPublishFor,
  publishFor,
  type KioskPublishPreview,
} from "@/server/kiosk/publish";
import { retryParkedKioskEventsFor } from "@/server/kiosk/retry";
import { startKioskOrdersFor } from "@/server/kiosk/review";
import { addKioskSlotFor, archiveKioskSlotFor, saveKioskSlotsFor } from "@/server/kiosk/slots";
import { uploadKioskPackImageFor } from "@/server/kiosk/theme";

export type KioskActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (error instanceof AuthorizationError) {
    return {
      ok: false,
      error: error.reason === "unauthenticated" ? error.message : error.message || KIOSK_FORBIDDEN,
    };
  }
  if (error instanceof KioskPanelError || error instanceof KioskStaleError) {
    return { ok: false, error: error.message };
  }
  console.error("[styrning]", safeErrorForLog(error));
  return {
    ok: false,
    error: dbErrorMessage(error, "Det gick inte just nu. Försök igen om en stund."),
  };
}

async function operator() {
  await requireContextRole(KIOSK_OPERATOR_ROLES);
  return requireViewer();
}

async function refreshed<T>(data: T): Promise<{ ok: true; data: T }> {
  revalidatePath("/automater/[automat]/styrning", "page");
  revalidatePath("/automater/[automat]/tema", "page");
  revalidatePath("/fyll-pa/[machineId]/fack", "page");
  await revalidateAppData();
  return { ok: true, data };
}

export async function saveKioskSlotsAction(
  raw: unknown,
): Promise<KioskActionResult<{ saved: number }>> {
  try {
    return await refreshed(await saveKioskSlotsFor(await operator(), raw));
  } catch (error) {
    return failure(error);
  }
}

export async function addKioskSlotAction(
  raw: unknown,
): Promise<KioskActionResult<{ slotId: string }>> {
  try {
    return await refreshed(await addKioskSlotFor(await operator(), raw));
  } catch (error) {
    return failure(error);
  }
}

export async function archiveKioskSlotAction(raw: unknown): Promise<KioskActionResult> {
  try {
    await archiveKioskSlotFor(await operator(), raw);
    return await refreshed(undefined);
  } catch (error) {
    return failure(error);
  }
}

/**
 * Produktbilden direkt i facket. FormData: `titleId` och `image` (PNG, JPG eller WebP, högst
 * 3 MB). Bilden hör till titeln (samma uppladdning som Tema), så den följer produkten till alla
 * fack och automater. Automaten får den med nästa version. Ägare och admin.
 */
export async function uploadSlotImageAction(
  form: FormData,
): Promise<KioskActionResult<{ titleId: string; imageSrc: string }>> {
  try {
    const viewer = await operator();
    const titleId = form.get("titleId");
    const file = form.get("image");
    if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Välj en bild." };
    if (file.size > CAMPAIGN_IMAGE_MAX_BYTES)
      return { ok: false, error: "Bilden är för stor (högst 3 MB)." };
    const bytes = new Uint8Array(await file.arrayBuffer());
    const r = await uploadKioskPackImageFor(viewer, { titleId }, bytes);
    return await refreshed({ titleId: String(titleId), imageSrc: r.imageSrc });
  } catch (error) {
    return slotImageFailure(error);
  }
}

/** Tema säger "pack"; i facket heter produkten titel. Samma fel, fackets ord. */
function slotImageFailure(error: unknown): { ok: false; error: string } {
  const r = failure(error);
  if (r.error === "Välj ett pack.") return { ok: false, error: "Välj en titel först." };
  if (r.error === "Okänt pack.")
    return { ok: false, error: "Titeln finns inte längre. Välj en annan titel." };
  return r;
}

export async function previewPublishAction(
  machineId: string,
): Promise<KioskActionResult<KioskPublishPreview>> {
  try {
    return { ok: true, data: await previewPublishFor(await operator(), machineId) };
  } catch (error) {
    return failure(error);
  }
}

export async function publishKioskAction(
  machineId: string,
  confirm: { fingerprint: string; idempotencyKey: string },
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await publishFor(await operator(), machineId, confirm);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

export async function stopMachineAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await stopMachineFor(await operator(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

export async function startMachineAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await startMachineFor(await operator(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

export async function stopSlotAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await setSlotStoppedFor(await operator(), raw, true);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

export async function startSlotAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await setSlotStoppedFor(await operator(), raw, false);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

/** Påfyllning, inventering eller svinn i ett fack (ägare, admin, påfyllare). Inga kronor. */
export async function stockCommandAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    await requireContextRole(KIOSK_COMMAND_ROLES);
    const r = await createStockCommandFor(await requireViewer(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

export async function acceptKioskPriceAction(raw: unknown): Promise<KioskActionResult> {
  try {
    await acceptKioskPriceFor(await operator(), raw);
    return await refreshed(undefined);
  } catch (error) {
    return failure(error);
  }
}

/**
 * "Börja läsa försäljning från automaten": från nu blir automatens köp order och Nayax-köp i
 * automaten blir det inte (samma tid, en gång per enhet). Ägare och admin.
 */
export async function startKioskOrdersAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await startKioskOrdersFor(await operator(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

/** Parkerade händelser från den kopplade enheten räknas in igen (ägare och admin). */
export async function retryParkedEventsAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await retryParkedKioskEventsFor(await operator(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

/**
 * Fjärrstyrning: ett kommando till automaten (synka, starta om, testa fack, diagnostik, loggar,
 * skärmbild, återuppta efter fel). Ägare och admin, kontrollerat mot databasen i tjänsten.
 */
export async function deviceCommandAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string; id: string }>> {
  try {
    const r = await createDeviceCommandFor(await operator(), raw);
    return await refreshed({ message: r.message, id: r.id });
  } catch (error) {
    return failure(error);
  }
}

/** Avbryt ett fjärrkommando som automaten inte har börjat på (ägare och admin). */
export async function cancelDeviceCommandAction(
  raw: unknown,
): Promise<KioskActionResult<{ message: string }>> {
  try {
    const r = await cancelDeviceCommandFor(await operator(), raw);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}
