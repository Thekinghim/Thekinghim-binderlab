"use server";

/**
 * Server actions för rådgivarens förslag (Att göra och Assistent). Användaren och
 * organisationen läses på servern; rollen (ägare eller admin) kontrolleras mot databasen
 * och statusändringen görs under RLS.
 */

import { revalidatePath } from "next/cache";

import type { ActionResult } from "@/server/auth/flows";
import { cancelActionFor, confirmActionFor } from "@/server/assistant/actions-service";
import { runAdvisor, setSuggestionStatusFor } from "@/server/assistant/advisor/service";
import { forgetMemoryFor, updateMemoryFor } from "@/server/assistant/tools/memory";
import { requireRoleFor } from "@/server/access";
import { requestVmbView } from "@/server/data/core";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import type { Viewer } from "@/server/data/core/loaders";
import { AuthorizationError, getActiveOrganization, requireUser } from "@/server/session";

const FORBIDDEN = "Bara ägare och administratörer kan hantera förslagen.";

async function currentViewer(): Promise<Viewer | null> {
  try {
    const user = await requireUser();
    const organization = await getActiveOrganization();
    return organization ? { user, organization } : null;
  } catch (error) {
    if (error instanceof AuthorizationError) return null;
    throw error;
  }
}

/**
 * Ägare eller admin i organisationen, kontrollerat mot databasen (inte bara RLS: en påfyllare
 * ska få ett tydligt nej, inte "finns inte").
 */
async function operatorViewer(): Promise<Viewer | null> {
  const viewer = await currentViewer();
  if (!viewer) return null;
  try {
    await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
    return viewer;
  } catch (error) {
    if (error instanceof AuthorizationError) return null;
    throw error;
  }
}

function refresh(): void {
  revalidatePath("/att-gora");
  revalidatePath("/assistent");
}

/** Klar, avfärdad eller tillbaka till ny. */
export async function setSuggestionStatus(input: {
  id: string;
  status: "done" | "dismissed" | "new";
}): Promise<ActionResult> {
  if (!["done", "dismissed", "new"].includes(input?.status)) {
    return { ok: false, error: "Ogiltig status." };
  }
  const viewer = await currentViewer();
  if (!viewer) return { ok: false, error: FORBIDDEN };
  try {
    const ok = await setSuggestionStatusFor(viewer, String(input.id), input.status);
    if (!ok) return { ok: false, error: "Förslaget finns inte." };
  } catch (error) {
    if (error instanceof AuthorizationError) return { ok: false, error: FORBIDDEN };
    throw error;
  }
  refresh();
  return { ok: true };
}

/** "Generera nya förslag": högst 3 per dag och organisation. */
export async function generateSuggestions(): Promise<ActionResult<{ accepted: number }>> {
  const viewer = await currentViewer();
  if (!viewer) return { ok: false, error: FORBIDDEN };
  try {
    // Underlaget följer vyknappen "Med VMB" på sidan där knappen trycktes.
    const r = await runAdvisor({ viewer, trigger: "manual", vmb: await requestVmbView() });
    switch (r.status) {
      case "ok":
        refresh();
        return { ok: true, data: { accepted: r.accepted } };
      case "empty":
        refresh();
        return {
          ok: false,
          error: "Inga förslag klarade kontrollen mot underlaget den här gången.",
        };
      case "budget":
        refresh();
        return { ok: false, error: "Månadens AI-budget är slut." };
      case "error":
        refresh();
        return { ok: false, error: r.message };
      default:
        return { ok: false, error: r.message };
    }
  } catch (error) {
    if (error instanceof AuthorizationError) return { ok: false, error: FORBIDDEN };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Assistenten v2: åtgärder med bekräftelse och minnet
// ---------------------------------------------------------------------------

/**
 * Bekräftar ett åtgärdsförslag från assistenten och kör det en gång (actions-service.ts).
 * Rollen kontrolleras igen; ett dubbeltryck eller ett utgånget förslag gör ingenting. Har
 * förslaget en varning krävs `acknowledged` (första trycket visar varningen).
 */
export async function confirmAssistantAction(input: {
  id: string;
  acknowledged?: boolean;
}): Promise<ActionResult<{ message: string }> & { reason?: string }> {
  const viewer = await currentViewer();
  if (!viewer) return { ok: false, error: "Bara ägare och admin kan bekräfta åtgärder." };
  const outcome = await confirmActionFor(viewer, String(input?.id ?? ""), {
    acknowledged: input?.acknowledged === true,
  });
  if (!outcome.ok) return { ok: false, error: outcome.message, reason: outcome.reason };
  refresh();
  revalidatePath("/order");
  revalidatePath("/inkopspriser");
  return { ok: true, data: { message: outcome.message } };
}

/** Avbryter ett åtgärdsförslag (bara eget, bara medan det väntar). */
export async function cancelAssistantAction(input: { id: string }): Promise<ActionResult> {
  const viewer = await operatorViewer();
  if (!viewer) return { ok: false, error: FORBIDDEN };
  const ok = await cancelActionFor(viewer, String(input?.id ?? ""));
  return ok ? { ok: true } : { ok: false, error: "Förslaget är redan hanterat." };
}

/** Ångra / ta bort ett minne (ägare och admin under RLS). */
export async function forgetAssistantMemory(input: { id: string }): Promise<ActionResult> {
  const viewer = await operatorViewer();
  if (!viewer) return { ok: false, error: FORBIDDEN };
  const ok = await forgetMemoryFor(viewer, String(input?.id ?? ""));
  return ok ? { ok: true } : { ok: false, error: "Minnet finns inte." };
}

/** Ändrar texten i ett minne (Inställningar → Assistentens minne). */
export async function updateAssistantMemory(input: {
  id: string;
  text: string;
}): Promise<ActionResult> {
  const viewer = await operatorViewer();
  if (!viewer) return { ok: false, error: FORBIDDEN };
  const ok = await updateMemoryFor(viewer, String(input?.id ?? ""), String(input?.text ?? ""));
  return ok ? { ok: true } : { ok: false, error: "Minnet kunde inte ändras." };
}
