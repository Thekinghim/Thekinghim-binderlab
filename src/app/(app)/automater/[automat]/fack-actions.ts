"use server";

/**
 * Vndy-fack på automatens sida:
 * - kapacitet och räknestatus per fack (src/server/vndy/lane-settings.ts). Ägare, admin och
 *   påfyllare. Inga kronor.
 * - prisvakten: "OK, avsiktligt" för priset i ett fack (src/server/vndy/price-ack.ts). Ägare
 *   och admin.
 * Inget skickas till Vndy. Demon har inga Vndy-automater och kan inte spara.
 */

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";

import { getServiceDb } from "@/db/client";
import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole } from "@/server/data/core";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";
import {
  LANE_SETTINGS_ROLES,
  LaneSettingsError,
  saveVndyLaneSettingsFor,
} from "@/server/vndy/lane-settings";
import { acceptVndyLanePriceFor, PriceAckError } from "@/server/vndy/price-ack";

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

export type LanePriceResult = { ok: true } | { ok: false; error: string };

/**
 * Prisvakten: "OK, avsiktligt" för priset i ett Vndy-fack. Larmet stängs och kommer inte
 * igen förrän varan eller priset ändras.
 */
export async function acceptLanePrice(input: unknown): Promise<LanePriceResult> {
  await requireContextRole(OPERATOR_ROLES);
  const viewer = await currentViewer();
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    return { ok: false, error: DEMO_MESSAGES.integrations };
  }
  try {
    await acceptVndyLanePriceFor(viewer, input, { serviceDb: getServiceDb() });
    revalidatePath("/automater", "layout");
    revalidatePath("/drift");
    revalidatePath("/att-gora");
    return { ok: true };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof PriceAckError) return { ok: false, error: error.message };
    if (error instanceof AuthorizationError) {
      return { ok: false, error: "Bara ägare och admin kan godkänna ett pris." };
    }
    console.error(
      "[vndy] priset kunde inte godkännas:",
      error instanceof Error ? error.name : error,
    );
    return { ok: false, error: "Priset kunde inte godkännas. Försök igen." };
  }
}
