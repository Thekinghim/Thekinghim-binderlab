"use server";

/**
 * "Var är vi" (/plats): börja dela (ny nyckel, inställningslänken för OwnTracks visas en
 * gång), sluta dela och läsa platserna igen. Bara ägare och admin; organisationen och
 * personen läses på servern (src/server/plats/store.ts).
 */

import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";

import { getServerEnv } from "@/lib/env";
import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, requireViewer } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { ownTracksConfigLink } from "@/server/plats/model";
import {
  displayNameFor,
  loadPlatsFor,
  PlatsSetupError,
  startSharingFor,
  stopSharingFor,
  type PlatsView,
} from "@/server/plats/store";
import { resolveAppBaseUrl } from "@/server/request-info";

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

export async function startSharing(): Promise<Result<{ link: string; view: PlatsView }>> {
  try {
    const viewer = await operator();
    let baseUrl: string;
    const name = await displayNameFor(viewer);
    try {
      baseUrl = resolveAppBaseUrl(getServerEnv(), await headers());
      // Adressen kontrolleras innan nyckeln sparas.
      ownTracksConfigLink(baseUrl, `blp_${"A".repeat(43)}`, name);
    } catch {
      return { ok: false, error: "Appens adress saknas. Försök igen senare." };
    }
    const { token } = await startSharingFor(viewer);
    return {
      ok: true,
      data: { link: ownTracksConfigLink(baseUrl, token, name), view: await loadPlatsFor(viewer) },
    };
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
