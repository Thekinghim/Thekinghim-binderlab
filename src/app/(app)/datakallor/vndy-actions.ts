"use server";

/**
 * Server actions för kortet "Vndy" under Datakällor: spara token, testa anslutningen, hämta
 * nu, skicka en automats antal till Vndy igen och koppla en vara till en titel. Bara ägare och admin (både här och i tjänsten), aldrig
 * i en demo. Ett lyckat anrop som ändrar siffror räknar om sidorna (revalidateSettlementData);
 * en koppling gör det alltid, också utan köp, eftersom Att göra och Hem räknar varorna utan
 * titel i facken.
 */

import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, revalidateSettlementData } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { VndyError } from "@/server/vndy/client";
import {
  mapVndyProductFor,
  mapVndyProductSchema,
  pollVndyNowFor,
  retryVndyPushFor,
  retryVndyPushSchema,
  saveVndyTokenFor,
  saveVndyTokenSchema,
  testVndyConnectionFor,
  VndySetupError,
} from "@/server/vndy/manage";

import { currentViewer } from "./_lib/session";
import type { ActionResult } from "./_lib/types";

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (
    error instanceof VndySetupError ||
    error instanceof VndyError ||
    error instanceof AuthorizationError
  ) {
    return { ok: false, error: error.message };
  }
  // Aldrig hela felet: en misslyckad fråga kan ha parametrarna (token) i meddelandet.
  console.error("[vndy]", safeErrorForLog(error));
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return currentViewer();
}

export async function saveVndyToken(raw: unknown): Promise<ActionResult> {
  try {
    const viewer = await operator();
    const input = saveVndyTokenSchema.parse(raw);
    await saveVndyTokenFor(viewer, input);
    return { ok: true, data: undefined };
  } catch (error) {
    return failure(error);
  }
}

export async function testVndyConnection(): Promise<
  ActionResult<{ clientName: string | null; machines: number; missingScopes: string[] }>
> {
  try {
    const viewer = await operator();
    const r = await testVndyConnectionFor(viewer);
    return {
      ok: true,
      data: {
        clientName: r.clientName,
        machines: r.machines.length,
        missingScopes: r.missingScopes,
      },
    };
  } catch (error) {
    return failure(error);
  }
}

export async function pollVndyNow(): Promise<
  ActionResult<{ fetched: number; created: number; counts: number; message: string | null }>
> {
  try {
    const viewer = await operator();
    const r = await pollVndyNowFor(viewer);
    if (!r.ok) return { ok: false, error: r.message ?? "Vndy kunde inte läsas." };
    await revalidateSettlementData();
    return {
      ok: true,
      data: {
        fetched: r.fetched,
        created: r.summary?.ordersCreated ?? 0,
        counts: r.stock?.counts ?? 0,
        message: r.message,
      },
    };
  } catch (error) {
    return failure(error);
  }
}

export async function mapVndyProduct(
  raw: unknown,
): Promise<ActionResult<{ titleId: string | null; retitled: number; ignored: boolean }>> {
  try {
    const viewer = await operator();
    const input = mapVndyProductSchema.parse(raw);
    const data = await mapVndyProductFor(viewer, input);
    await revalidateSettlementData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/** "Försök igen": automatens antal till Vndy en gång till. */
export async function retryVndyPush(raw: unknown): Promise<ActionResult<{ message: string }>> {
  try {
    const viewer = await operator();
    const input = retryVndyPushSchema.parse(raw);
    const r = await retryVndyPushFor(viewer, input);
    await revalidateSettlementData();
    return r.ok ? { ok: true, data: { message: r.message } } : { ok: false, error: r.message };
  } catch (error) {
    return failure(error);
  }
}
