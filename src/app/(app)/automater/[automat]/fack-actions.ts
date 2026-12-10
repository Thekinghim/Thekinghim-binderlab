"use server";

/**
 * Vndy-fack på automatens sida: kapacitet och räknestatus per fack
 * (src/server/vndy/lane-settings.ts). Ägare, admin och påfyllare. Inga kronor. Inget skickas
 * till Vndy. Demon har inga Vndy-automater och kan inte spara.
 */

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { getServiceDb } from "@/db/client";
import { AuthorizationError } from "@/server/access";
import { requireContextRole } from "@/server/data/core";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";
import {
  LANE_SETTINGS_ROLES,
  LaneSettingsError,
  saveVndyLaneSettingsFor,
} from "@/server/vndy/lane-settings";

import { currentViewer } from "../_lib/session";

export type LaneSettingsResult = { ok: true; saved: number } | { ok: false; error: string };

/** Sparar kapacitet och räknestatus för en Vndy-automats fack. */
export async function saveLaneSettings(input: unknown): Promise<LaneSettingsResult> {
  await requireContextRole(LANE_SETTINGS_ROLES);
  const viewer = await currentViewer();
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    return { ok: false, error: DEMO_MESSAGES.integrations };
  }
  try {
    const r = await saveVndyLaneSettingsFor(viewer, input, { serviceDb: getServiceDb() });
    revalidatePath("/automater", "layout");
    revalidatePath("/fyll-pa");
    revalidatePath("/att-gora");
    return { ok: true, saved: r.saved };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof LaneSettingsError) return { ok: false, error: error.message };
    if (error instanceof AuthorizationError) {
      return { ok: false, error: "Du har inte behörighet att ändra facken." };
    }
    console.error("[vndy] facken kunde inte sparas:", error instanceof Error ? error.name : error);
    return { ok: false, error: "Facken kunde inte sparas. Försök igen." };
  }
}
