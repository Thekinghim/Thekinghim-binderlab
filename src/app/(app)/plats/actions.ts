"use server";

/**
 * "Var är vi" (/plats): godkänn och börja dela, sluta dela, skicka telefonens plats (från
 * alla sidor medan Binderlab är öppet) och läsa platserna. Bara ägare och admin;
 * organisationen och personen läses på servern (src/server/plats/store.ts).
 */

import { unstable_rethrow } from "next/navigation";

import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, requireViewer } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { parseReport } from "@/server/plats/model";
import {
  loadPlatsFor,
  PlatsSetupError,
  reportLocationFor,
  startSharingFor,
  stopSharingFor,
  type PlatsView,
} from "@/server/plats/store";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof PlatsSetupError) return { ok: false, error: error.message };
  if (error instanceof AuthorizationError) {
    return { ok: false, error: "Bara ägare och admin kan dela sin plats." };
  }
  console.error("[plats]", safeErrorForLog(error));
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return requireViewer();
}

export async function startSharing(raw: unknown): Promise<Result<PlatsView>> {
  try {
    const viewer = await operator();
    const consent =
      typeof raw === "object" && raw !== null && (raw as { consent?: unknown }).consent === true;
    await startSharingFor(viewer, { consent });
    return { ok: true, data: await loadPlatsFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}

export async function stopSharing(): Promise<Result<PlatsView>> {
  try {
    const viewer = await operator();
    await stopSharingFor(viewer);
    return { ok: true, data: await loadPlatsFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}

export async function loadPlatsAction(): Promise<Result<PlatsView>> {
  try {
    const viewer = await operator();
    return { ok: true, data: await loadPlatsFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}

/** Telefonens plats (Geolocation API). `sharing: false` = sluta skicka. */
export async function reportLocation(raw: unknown): Promise<Result<{ sharing: boolean }>> {
  try {
    const viewer = await operator();
    const now = new Date();
    const fix = parseReport(raw, now);
    if (!fix) return { ok: false, error: "Ogiltig plats." };
    return { ok: true, data: await reportLocationFor(viewer, fix, now) };
  } catch (error) {
    return failure(error);
  }
}
