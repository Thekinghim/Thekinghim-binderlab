"use server";

/**
 * Server actions för Ekonomi. Tunna omslag kring src/server/accounting: indata valideras här
 * (zod), rollen kontrolleras både här (requireContextRole) och i tjänsten mot databasen, och
 * allt läses och skrivs som användaren med RLS. Svarar { ok, data } eller { ok: false, error }
 * med ett svenskt meddelande. Ändringar som påverkar siffror räknar om sidorna sist.
 */

import { unstable_rethrow } from "next/navigation";
import { z, ZodError } from "zod";

import { DomainError } from "@/domain";
import { ImportError } from "@/import/errors";
import {
  AccountingError,
  archiveFixedCostFor,
  addLoomisPayoutFor,
  addManualPayoutFor,
  CardProviderError,
  archivePayoutFor,
  BookkeepingNotConfiguredError,
  currentViewer,
  deliverVouchersFor,
  importNayaxStatementFor,
  importPayoutFileFor,
  isPdfFile,
  MAX_PAYOUT_FILE_BYTES,
  payoutExpectationFor,
  reviewDeviationFor,
  saveFixedCostFor,
  statementCardFeeFor,
  type ManualPayoutResult,
  type NayaxUploadClash,
  type NayaxUploadResult,
  type PayoutImportResult,
} from "@/server/accounting";
import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, revalidateAppData } from "@/server/data/core";
import { businessToday } from "@/server/data/core/loaders";
import { dbErrorMessage } from "@/server/errors";
import { recomputeAfterPayoutChangeFor } from "@/server/payouts/service";

import { updateSettingsFor } from "../installningar/_lib/data";
import { fixedCostSchema, isoDate, kronorToOre, monthSchema } from "./_lib/schemas";

export type ActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string };

function failure(error: unknown): { ok: false; error: string } {
  unstable_rethrow(error);
  if (error instanceof ZodError) {
    return { ok: false, error: error.issues[0]?.message ?? "Ogiltiga uppgifter." };
  }
  if (
    error instanceof AccountingError ||
    error instanceof CardProviderError ||
    error instanceof ImportError ||
    error instanceof AuthorizationError ||
    error instanceof DomainError ||
    error instanceof BookkeepingNotConfiguredError
  ) {
    return { ok: false, error: error.message };
  }
  console.error("[ekonomi]", error);
  return { ok: false, error: dbErrorMessage(error) };
}

async function operator() {
  await requireContextRole(OPERATOR_ROLES);
  return currentViewer();
}

/** Svaret från uppladdningen: en CSV-fil, en Nayax-rapport eller frågan om att ersätta. */
export type PayoutUploadResult =
  | ({ kind: "csv" } & PayoutImportResult)
  | ({ kind: "nayax" } & NayaxUploadResult)
  | ({ kind: "nayax_clash" } & NayaxUploadClash);

/**
 * Utbetalningar som fil: FormData med `file`. En PDF läses som Nayax månadsrapport
 * (Reimbursement Statement), allt annat som CSV. `replace` (id) ersätter en utbetalning som
 * är inskriven för hand för samma dagar. Ägare och admin.
 */
export async function uploadPayoutFile(form: FormData): Promise<ActionResult<PayoutUploadResult>> {
  try {
    const viewer = await operator();
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return { ok: false, error: "Välj rapporten från Nayax (PDF) eller en CSV-fil." };
    }
    if (file.size > MAX_PAYOUT_FILE_BYTES) {
      return { ok: false, error: "Filen är för stor (högst 10 MB)." };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (isPdfFile(bytes)) {
      const replace = form.get("replace");
      const replaceManualId =
        typeof replace === "string" && z.uuid().safeParse(replace).success ? replace : null;
      const data = await importNayaxStatementFor(
        viewer,
        { name: file.name, bytes },
        { replaceManualId },
      );
      if (data.status === "manual_clash")
        return { ok: true, data: { kind: "nayax_clash", ...data } };
      // Uträkningen på Utbetalningar direkt, inte först när sidan öppnas.
      await recomputeAfterPayoutChangeFor(viewer);
      await revalidateAppData();
      return { ok: true, data: { kind: "nayax", ...data } };
    }
    // Underlaget sparas där orderimporten sparar sina filer (IMPORT_FILE_STORE).
    const data = await importPayoutFileFor(viewer, { name: file.name, bytes });
    await recomputeAfterPayoutChangeFor(viewer);
    await revalidateAppData();
    return { ok: true, data: { kind: "csv", ...data } };
  } catch (error) {
    return failure(error);
  }
}

/**
 * "Ändra till 4,0 %": sätter kortavgiften till den som står i en sparad Nayax-rapport, från
 * dagen `from` och framåt (null = all försäljning; utelämnad = första dagen som inte är
 * låst). Försäljning före dagen behåller sin sats, och stängda månader ändras aldrig
 * (databasen). Satsen räknas på servern ur rapporten; ändringen görs av inställningarnas
 * egen funktion (samma kontroll av rollen, samma logg). Ägare och admin.
 */
export async function applyStatementCardFee(
  raw: unknown,
): Promise<ActionResult<{ cardFeeBp: number; from: string | null }>> {
  try {
    const viewer = await operator();
    const { payoutId, from } = z
      .object({
        payoutId: z.uuid(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Välj ett datum.")
          .nullable()
          .optional(),
      })
      .parse(raw);
    const { cardFeeBp, settings } = await statementCardFeeFor(viewer, payoutId);
    const result = await updateSettingsFor(viewer.user, {
      organizationId: viewer.organization.id,
      cardFeeBp,
      ...(from === undefined ? {} : { cardFeeFrom: from }),
      vatRateBp: settings.vatRateBp,
      fiscalYearStartMonth: settings.fiscalYearStartMonth,
    });
    if (!result.ok) return { ok: false, error: result.error };
    // Kortavgiften ingår i uträkningarna: de görs om direkt, inte först när Utbetalningar
    // öppnas eller i nattens jobb.
    await recomputeAfterPayoutChangeFor(viewer);
    await revalidateAppData();
    return { ok: true, data: { cardFeeBp, from: result.data?.cardFeeFrom ?? null } };
  } catch (error) {
    return failure(error);
  }
}

const manualPayoutSchema = z.object({
  start: isoDate,
  end: isoDate,
  amount: kronorToOre,
  paidOn: isoDate,
});

/**
 * "Vad betalade Nayax?": sparar en utbetalning som skrivits in för hand (belopp i kronor som
 * text, dagen pengarna kom och perioden den gäller). Ägare och admin.
 */
export async function addManualPayout(raw: unknown): Promise<ActionResult<ManualPayoutResult>> {
  try {
    const viewer = await operator();
    const input = manualPayoutSchema.parse(raw);
    const today = businessToday(new Date(), viewer.organization.timezone);
    const data = await addManualPayoutFor(
      viewer,
      {
        period: { start: input.start, end: input.end },
        amountOre: input.amount,
        paidOn: input.paidOn,
      },
      today,
    );
    // Utbetalningen räknas på Utbetalningar direkt (förr först när sidan öppnades eller i
    // nattens jobb, så att den kunde stå utan uträkning).
    await recomputeAfterPayoutChangeFor(viewer);
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/**
 * Kortsystem: sparar en utbetalning från Loomis Pay som skrivits in för hand (belopp i kronor
 * som text, dagen pengarna kom och dagarna den gäller). Ägare och admin.
 */
export async function addLoomisPayout(
  raw: unknown,
): Promise<ActionResult<{ id: string; reference: string }>> {
  try {
    const viewer = await operator();
    const input = manualPayoutSchema.parse(raw);
    const today = businessToday(new Date(), viewer.organization.timezone);
    const data = await addLoomisPayoutFor(
      viewer,
      {
        period: { start: input.start, end: input.end },
        amountOre: input.amount,
        paidOn: input.paidOn,
      },
      today,
    );
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/** Det försäljningen ger för en egen period i frågan (läser bara). Ägare och admin. */
export async function payoutExpectation(
  raw: unknown,
): Promise<ActionResult<{ start: string; end: string; orders: number; payoutOre: number }>> {
  try {
    const viewer = await operator();
    const input = z.object({ start: isoDate, end: isoDate }).parse(raw);
    const today = businessToday(new Date(), viewer.organization.timezone);
    const q = await payoutExpectationFor(viewer, { start: input.start, end: input.end }, today);
    return {
      ok: true,
      data: {
        start: q.period.start,
        end: q.period.end,
        orders: q.expected.orders,
        payoutOre: q.expected.payoutOre,
      },
    };
  } catch (error) {
    return failure(error);
  }
}

const reviewSchema = z.object({
  start: isoDate,
  end: isoDate,
  key: z.string().trim().min(1).max(300),
  action: z.enum(["investigated", "reopened"]),
  note: z
    .string()
    .trim()
    .max(2000, "Anteckningen får vara högst 2 000 tecken.")
    .nullable()
    .optional(),
});

/** Markerar en avvikelse som utredd, eller öppnar den igen. */
export async function reviewDeviation(raw: unknown): Promise<ActionResult<{ id: string }>> {
  try {
    const viewer = await operator();
    const input = reviewSchema.parse(raw);
    if (input.end < input.start) return { ok: false, error: "Ogiltig period." };
    const data = await reviewDeviationFor(viewer, {
      period: { start: input.start, end: input.end },
      key: input.key,
      action: input.action,
      note: input.note ?? null,
    });
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/** Skickar en avslutad månads verifikationer till bokföringsprogrammet (en gång, loggas). */
export async function deliverVouchers(
  raw: unknown,
): Promise<ActionResult<{ count: number; firstNumber: number; lastNumber: number }>> {
  try {
    const viewer = await operator();
    const { month } = z.object({ month: monthSchema }).parse(raw);
    const today = businessToday(new Date(), viewer.organization.timezone);
    const result = await deliverVouchersFor(viewer, month, today);
    await revalidateAppData();
    return {
      ok: true,
      data: {
        count: result.count,
        firstNumber: result.firstNumber,
        lastNumber: result.lastNumber,
      },
    };
  } catch (error) {
    return failure(error);
  }
}

/** Arkiverar en felaktig utbetalning (med anteckning), så att en rättad kan importeras. */
export async function archivePayout(raw: unknown): Promise<ActionResult<{ reference: string }>> {
  try {
    const viewer = await operator();
    const input = z
      .object({
        id: z.uuid(),
        note: z
          .string()
          .trim()
          .min(1, "Skriv varför utbetalningen arkiveras.")
          .max(2000, "Anteckningen får vara högst 2 000 tecken."),
      })
      .parse(raw);
    const data = await archivePayoutFor(viewer, input);
    await recomputeAfterPayoutChangeFor(viewer);
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/** Skapar eller ändrar en fast kostnad. */
export async function saveFixedCost(raw: unknown): Promise<ActionResult<{ id: string }>> {
  try {
    const viewer = await operator();
    const input = fixedCostSchema.parse(raw);
    const data = await saveFixedCostFor(viewer, input);
    await revalidateAppData();
    return { ok: true, data };
  } catch (error) {
    return failure(error);
  }
}

/** Arkiverar eller återställer en fast kostnad. */
export async function archiveFixedCost(raw: unknown): Promise<ActionResult> {
  try {
    const viewer = await operator();
    const input = z.object({ id: z.uuid(), archived: z.boolean() }).parse(raw);
    await archiveFixedCostFor(viewer, input);
    await revalidateAppData();
    return { ok: true, data: undefined };
  } catch (error) {
    return failure(error);
  }
}
