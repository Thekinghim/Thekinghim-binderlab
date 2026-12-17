"use server";

/**
 * Server actions för Att göra. Tunna omslag runt ./_lib/service: användaren och
 * organisationen läses alltid på servern (aldrig från klienten), rollen kontrolleras
 * mot databasen i varje funktion och allt körs under RLS. Efter en lyckad ändring
 * räknas alla sidor om (Hem, Att göra med menyns räknare, Lager, Lönsamhet …).
 */

import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import type { ActionResult } from "@/server/auth/flows";
import { revalidateAppData } from "@/server/data/core";
import type { Viewer } from "@/server/data/core/loaders";
import { dbErrorMessage, safeErrorForLog } from "@/server/errors";
import { KioskPanelError } from "@/server/kiosk/panel-common";
import { decideKioskReviewFor } from "@/server/kiosk/review";
import { AuthorizationError, getActiveOrganization, requireUser } from "@/server/session";

import {
  TODO_MESSAGES,
  dismissTodoFor,
  mergeTitlesFor,
  registerRefillFor,
  undoDismissFor,
} from "./_lib/service";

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

async function run<T>(fn: (viewer: Viewer) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  const viewer = await currentViewer();
  if (!viewer) return { ok: false, error: TODO_MESSAGES.forbidden };
  const result = await fn(viewer);
  if (result.ok) await revalidateAppData();
  return result;
}

/** Bockar av en punkt (nyckel och fingerprint från listan). */
export async function dismissTodo(input: {
  key: string;
  fingerprint: string;
}): Promise<ActionResult<{ key: string; title: string }>> {
  return run((viewer) => dismissTodoFor(viewer, input));
}

/** Ångrar en avbockning. */
export async function undoDismissTodo(input: { key: string }): Promise<ActionResult> {
  return run((viewer) => undoDismissFor(viewer, input));
}

/** Registrerar en påfyllning i en automat. */
export async function registerRefill(input: {
  machineId: string;
  titleId: string;
  quantity: number;
  fromWarehouse: boolean;
  note?: string;
  clientId?: string;
}): Promise<ActionResult<{ quantity: number; duplicate: boolean; awishMachineIds: string[] }>> {
  return run((viewer) => registerRefillFor(viewer, input));
}

/** Slår ihop två titlar som är samma (originaldata behålls). */
export async function mergeTitles(input: {
  fromTitleId: string;
  intoTitleId: string;
}): Promise<ActionResult<{ moved: number }>> {
  return run((viewer) => mergeTitlesFor(viewer, input));
}

/**
 * Att granska (automater med Egen app): godkänn en återbetalning (ett kundärende) eller säg
 * nej. Ägare och admin; rollen och demo kontrolleras i decideKioskReviewFor.
 */
export async function decideKioskReview(input: {
  attemptId: string;
  decision: "REFUND_APPROVED" | "NO_REFUND";
  refundItems?: number[];
  note?: string;
  idempotencyKey: string;
}): Promise<ActionResult<{ message: string }>> {
  return run(async (viewer) => {
    try {
      const r = await decideKioskReviewFor(viewer, input);
      return { ok: true, data: { message: r.message } };
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof ZodError) {
        return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
      }
      if (error instanceof AuthorizationError || error instanceof KioskPanelError) {
        return { ok: false, error: error.message || TODO_MESSAGES.forbidden };
      }
      console.error("[att-gora] granskningen", safeErrorForLog(error));
      return {
        ok: false,
        error: dbErrorMessage(error, "Det gick inte just nu. Försök igen om en stund."),
      };
    }
  });
}
