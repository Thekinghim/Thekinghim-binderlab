"use server";

/**
 * Server actions för kortet "Nayax" under Datakällor: ladda upp en exporterad fil från Nayax
 * Core, spara token för Lynx API, testa anslutningen och hämta nu. Bara ägare och admin (både
 * här och i tjänsten), aldrig i en demo. Ett lyckat anrop som ändrar siffror räknar om
 * sidorna (revalidateSettlementData).
 */

import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, revalidateSettlementData } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { LynxError } from "@/server/nayax/lynx";
import {
  NayaxSetupError,
  pollNayaxNowFor,
  saveNayaxTokenFor,
  saveNayaxTokenSchema,
  testNayaxConnectionFor,
  uploadNayaxFileFor,
  type NayaxUploadResult,
} from "@/server/nayax/manage";
import { NAYAX_MAX_FILE_BYTES, NayaxFileError } from "@/server/nayax/parse";

import { currentViewer } from "./_lib/session";
import type { ActionResult } from "./_lib/types";

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (
    error instanceof NayaxFileError ||
    error instanceof NayaxSetupError ||
    error instanceof LynxError ||
    error instanceof AuthorizationError
  ) {
    return { ok: false, error: error.message };
  }
  // Aldrig hela felet: en misslyckad fråga kan ha parametrarna (token) i meddelandet.
  console.error("[nayax]", safeErrorForLog(error));
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return currentViewer();
}

/** Ladda upp en fil (FormData: file). */
export async function uploadNayaxFile(form: FormData): Promise<ActionResult<NayaxUploadResult>> {
  try {
    const viewer = await operator();
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return { ok: false, error: "Välj en fil från Nayax." };
    }
    if (file.size > NAYAX_MAX_FILE_BYTES) {
      return { ok: false, error: "Filen är för stor (högst 4 MB). Exportera en kortare period." };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const data = await uploadNayaxFileFor(viewer, { name: file.name, bytes });
    await revalidateSettlementData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

export async function saveNayaxToken(raw: unknown): Promise<ActionResult> {
  try {
    const viewer = await operator();
    const input = saveNayaxTokenSchema.parse(raw);
    await saveNayaxTokenFor(viewer, input);
    return { ok: true, data: undefined };
  } catch (error) {
    return failure(error);
  }
}

export async function testNayaxConnection(): Promise<
  ActionResult<{ machines: { machineId: string; name: string | null }[] }>
> {
  try {
    const viewer = await operator();
    const data = await testNayaxConnectionFor(viewer);
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

export async function pollNayaxNow(): Promise<
  ActionResult<{ fetched: number; created: number; message: string | null }>
> {
  try {
    const viewer = await operator();
    const r = await pollNayaxNowFor(viewer);
    if (!r.ok) return { ok: false, error: r.message ?? "Nayax kunde inte läsas." };
    if (r.summary) await revalidateSettlementData();
    return {
      ok: true,
      data: {
        fetched: r.fetched,
        created: (r.summary?.created ?? 0) + (r.summary?.replacedGap ?? 0),
        message: r.message,
      },
    };
  } catch (error) {
    return failure(error);
  }
}
