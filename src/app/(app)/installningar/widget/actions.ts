"use server";

/**
 * Inställningar → Widget: skapa en widgetnyckel (nyckeln och skriptet visas en gång),
 * spärra en och läsa listan igen. Bara ägare och admin, aldrig i en demo; organisationen
 * och personen läses på servern (src/server/widget/manage.ts).
 */

import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { getServerEnv } from "@/lib/env";
import { widgetScript } from "@/lib/widget-script";
import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, requireViewer } from "@/server/data/core";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { resolveAppBaseUrl } from "@/server/request-info";
import {
  createWidgetTokenFor,
  createWidgetTokenSchema,
  listWidgetTokensFor,
  revokeWidgetTokenFor,
  revokeWidgetTokenSchema,
  WidgetSetupError,
  type WidgetTokenView,
} from "@/server/widget/manage";

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (error instanceof WidgetSetupError) return { ok: false, error: error.message };
  if (error instanceof AuthorizationError) {
    return { ok: false, error: "Bara ägare och admin kan skapa widgetnycklar." };
  }
  console.error("[widget]", safeErrorForLog(error));
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return requireViewer();
}

export async function createWidgetToken(
  raw: unknown,
): Promise<Result<{ token: string; script: string; tokens: WidgetTokenView[] }>> {
  try {
    const viewer = await operator();
    const input = createWidgetTokenSchema.parse(raw ?? {});
    let baseUrl: string;
    try {
      baseUrl = resolveAppBaseUrl(getServerEnv(), await headers());
      // Adressen kontrolleras innan nyckeln sparas (ingen nyckel som aldrig visades).
      widgetScript(baseUrl, `blw_${"A".repeat(43)}`);
    } catch {
      return { ok: false, error: "Appens adress saknas. Nyckeln kan inte skapas." };
    }
    const created = await createWidgetTokenFor(viewer, input);
    return {
      ok: true,
      data: {
        token: created.token,
        script: widgetScript(baseUrl, created.token),
        tokens: await listWidgetTokensFor(viewer),
      },
    };
  } catch (error) {
    return failure(error);
  }
}

export async function revokeWidgetToken(raw: unknown): Promise<Result<WidgetTokenView[]>> {
  try {
    const viewer = await operator();
    const input = revokeWidgetTokenSchema.parse(raw);
    await revokeWidgetTokenFor(viewer, input);
    return { ok: true, data: await listWidgetTokensFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}

export async function loadWidgetTokensAction(): Promise<Result<WidgetTokenView[]>> {
  try {
    const viewer = await operator();
    return { ok: true, data: await listWidgetTokensFor(viewer) };
  } catch (error) {
    return failure(error);
  }
}
