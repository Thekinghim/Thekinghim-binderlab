/**
 * Personens val i vyknappen "Visa butikernas andel" (profiles.store_share_view), så att
 * datorn och telefonen visar samma vinst och marginal. Körs som användaren under RLS: var
 * och en läser och ändrar sin egen rad (en trigger stoppar alla andra,
 * 20270105000600_vyval_andel.sql).
 *
 * Bara ekonomirollerna (ägare, admin, läsare) har knappen, samma regel som på Lönsamhet;
 * påfyllaren och butiken får aldrig välja eller läsa något om andelen.
 */

import "server-only";

import { and, eq } from "drizzle-orm";

import * as s from "@/db/schema";
import { AuthorizationError, requireRoleFor, withUserDbFor } from "@/server/access";
import { ECONOMY_ROLES } from "@/server/data/core/types";
import type { Viewer } from "@/server/data/core/loaders";

export const STORE_SHARE_PREF_MESSAGES = {
  forbidden: "Du kan inte ändra visningen av butikernas andel.",
  failed: "Valet kunde inte sparas. Försök igen.",
} as const;

/** Personens sparade val (null = inget valt). Roller utan ekonomi: alltid null. */
export async function loadStoreShareChoiceFor(viewer: Viewer): Promise<boolean | null> {
  try {
    await requireRoleFor(viewer.user, viewer.organization.id, ECONOMY_ROLES);
  } catch (error) {
    if (error instanceof AuthorizationError) return null;
    throw error;
  }
  return withUserDbFor(viewer.user, async (tx) => {
    const [row] = await tx
      .select({ on: s.profiles.storeShareView })
      .from(s.profiles)
      .where(
        and(
          eq(s.profiles.organizationId, viewer.organization.id),
          eq(s.profiles.userId, viewer.user.userId),
        ),
      )
      .limit(1);
    return row?.on ?? null;
  });
}

/** Sparar valet i den egna profilen (profilen skapas om den saknas). */
export async function saveStoreShareChoiceFor(
  viewer: Viewer,
  on: boolean,
): Promise<{ ok: true; on: boolean } | { ok: false; error: string }> {
  try {
    await requireRoleFor(viewer.user, viewer.organization.id, ECONOMY_ROLES);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return { ok: false, error: STORE_SHARE_PREF_MESSAGES.forbidden };
    }
    throw error;
  }
  const fallbackName = viewer.user.email.split("@")[0]?.trim() || "Medlem";
  try {
    await withUserDbFor(viewer.user, (tx) =>
      tx
        .insert(s.profiles)
        .values({
          organizationId: viewer.organization.id,
          userId: viewer.user.userId,
          displayName: fallbackName.slice(0, 200),
          storeShareView: on,
        })
        .onConflictDoUpdate({
          target: [s.profiles.organizationId, s.profiles.userId],
          set: { storeShareView: on },
        }),
    );
  } catch (error) {
    console.error("[andel] Valet kunde inte sparas", error);
    return { ok: false, error: STORE_SHARE_PREF_MESSAGES.failed };
  }
  return { ok: true, on };
}
