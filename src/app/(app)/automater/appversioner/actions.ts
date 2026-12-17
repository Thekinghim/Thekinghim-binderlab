"use server";

/**
 * Server actions för Appversioner (Egen app, OTA). Ägare och admin, kontrollerat här och i
 * tjänsten (src/server/kiosk/releases.ts) mot databasen. APK-filen går aldrig genom en action:
 * webbläsaren laddar upp den direkt till den privata lagringen med en signerad adress.
 */

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import { requireContextRole, requireViewer } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import {
  KIOSK_FORBIDDEN,
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
} from "@/server/kiosk/panel-common";
import {
  approveReleaseFor,
  cancelRolloutFor,
  createReleaseFor,
  prepareApkUploadFor,
  resumeReleaseFor,
  type ApkUploadTarget,
  type CreateReleaseResult,
} from "@/server/kiosk/releases";

export type AppVersionResult<T> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError)
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  if (error instanceof AuthorizationError)
    return { ok: false, error: error.message || KIOSK_FORBIDDEN };
  if (error instanceof KioskPanelError) return { ok: false, error: error.message };
  console.error("[appversioner]", safeErrorForLog(error));
  return {
    ok: false,
    error: dbErrorMessage(error, "Det gick inte just nu. Försök igen om en stund."),
  };
}

async function operator() {
  await requireContextRole(KIOSK_OPERATOR_ROLES);
  return requireViewer();
}

function refreshed<T>(data: T): { ok: true; data: T } {
  revalidatePath("/automater/appversioner");
  revalidatePath("/automater/[automat]/styrning", "page");
  return { ok: true, data };
}

/** En signerad adress för en ny APK (ägare och admin). */
export async function prepareApkUploadAction(): Promise<AppVersionResult<ApkUploadTarget>> {
  try {
    return { ok: true, data: await prepareApkUploadFor(await operator()) };
  } catch (error) {
    return failure(error);
  }
}

/** Läs den uppladdade filen och spara versionen (eller fråga om en ny signerare). */
export async function createReleaseAction(
  raw: unknown,
): Promise<AppVersionResult<CreateReleaseResult>> {
  try {
    const r = await createReleaseFor(await operator(), raw);
    return r.kind === "created" ? refreshed(r) : { ok: true, data: r };
  } catch (error) {
    return failure(error);
  }
}

/** "Godkänn för <automat>". */
export async function approveReleaseAction(
  raw: unknown,
): Promise<AppVersionResult<{ message: string }>> {
  try {
    const r = await approveReleaseFor(await operator(), raw);
    return refreshed({ message: r.message });
  } catch (error) {
    return failure(error);
  }
}

/** Avbryt ett byte som inte börjat installera. */
export async function cancelRolloutAction(
  raw: unknown,
): Promise<AppVersionResult<{ message: string }>> {
  try {
    return refreshed(await cancelRolloutFor(await operator(), raw));
  } catch (error) {
    return failure(error);
  }
}

/** Återuppta en pausad version. */
export async function resumeReleaseAction(
  raw: unknown,
): Promise<AppVersionResult<{ message: string }>> {
  try {
    return refreshed(await resumeReleaseFor(await operator(), raw));
  } catch (error) {
    return failure(error);
  }
}
