"use server";

/**
 * Server actions för Tema (Egen app): spara automatens tema, ladda upp en packbild och skicka
 * temat till automaten. Tunna omslag: rollen kontrolleras här och i tjänsterna
 * (src/server/kiosk/theme.ts) mot databasen, indata valideras med zod där och organisationen
 * är alltid den inloggades aktiva. Bara ägare och admin.
 */

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import { CAMPAIGN_IMAGE_MAX_BYTES } from "@/server/campaigns/model";
import { requireContextRole, requireViewer, revalidateAppData } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import {
  KIOSK_FORBIDDEN,
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
} from "@/server/kiosk/panel-common";
import { KioskStaleError, type KioskPublishPreview } from "@/server/kiosk/publish";
import {
  previewThemePublishFor,
  publishThemeFor,
  saveKioskThemeFor,
  uploadKioskPackImageFor,
} from "@/server/kiosk/theme";

export type ThemeActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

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
  console.error("[automat-tema]", safeErrorForLog(error));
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
  revalidatePath("/automater/[automat]/tema", "page");
  revalidatePath("/automater/[automat]/styrning", "page");
  await revalidateAppData();
  return { ok: true, data };
}

/** Sparar temat (utkastet). Varningarna (kontrast, blått ord) stoppar inte. */
export async function saveKioskThemeAction(
  raw: unknown,
): Promise<ThemeActionResult<{ updatedAt: string; warnings: string[] }>> {
  try {
    const r = await saveKioskThemeFor(await operator(), raw);
    return await refreshed({ updatedAt: r.updatedAt, warnings: r.warnings });
  } catch (error) {
    return failure(error);
  }
}

/** FormData: `titleId` och `image` (PNG, JPG eller WebP, högst 3 MB). */
export async function uploadKioskPackImageAction(
  form: FormData,
): Promise<ThemeActionResult<{ titleId: string; imageSrc: string }>> {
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
    return failure(error);
  }
}

export async function previewThemePublishAction(
  machineId: string,
): Promise<ThemeActionResult<KioskPublishPreview>> {
  try {
    return { ok: true, data: await previewThemePublishFor(await operator(), machineId) };
  } catch (error) {
    return failure(error);
  }
}

export async function publishThemeAction(
  machineId: string,
  confirm: { fingerprint: string; idempotencyKey: string },
): Promise<ThemeActionResult<{ message: string }>> {
  try {
    const r = await publishThemeFor(await operator(), machineId, confirm);
    return await refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}
