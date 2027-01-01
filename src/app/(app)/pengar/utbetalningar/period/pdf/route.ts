/**
 * GET /pengar/utbetalningar/period/pdf?fran=ÅÅÅÅ-MM-DD&till=ÅÅÅÅ-MM-DD&sprak=en|sv
 * Underlaget till partnern som PDF (src/server/payouts/partner-document.ts). Räknas ur
 * databasen varje gång, inget sparas. Bara ägare och admin (laddaren kontrollerar rollen).
 */

import { AuthorizationError } from "@/server/access";
import { OPERATOR_ROLES, requireContextRole, requireViewer } from "@/server/data/core";
import { safeErrorForLog } from "@/server/errors";
import {
  documentFileName,
  partnerDocumentHtml,
  type DocumentLang,
} from "@/server/payouts/partner-document";
import { loadDocumentPartiesFor, loadPartnerDaysFor } from "@/server/payouts/partner-period";
import { getPdfRenderer } from "@/server/pdf/render";

import { validDay } from "../text";

export const runtime = "nodejs";
export const maxDuration = 60;

function problem(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function GET(request: Request): Promise<Response> {
  const q = new URL(request.url).searchParams;
  const start = q.get("fran") ?? "";
  const end = q.get("till") ?? "";
  const lang: DocumentLang = q.get("sprak") === "sv" ? "sv" : "en";
  try {
    await requireContextRole(OPERATOR_ROLES);
    if (!validDay(start) || !validDay(end)) return problem(400, "Dagarna är fel. Räkna ut igen.");
    const viewer = await requireViewer();
    const [period, parties] = await Promise.all([
      loadPartnerDaysFor(viewer, { start, end }, new Date()),
      loadDocumentPartiesFor(viewer),
    ]);
    if (!period) return problem(404, "Det går inte att göra ett underlag för de dagarna.");
    const pdf = await getPdfRenderer().renderHtml(partnerDocumentHtml(period, parties, lang));
    return new Response(Buffer.from(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${documentFileName(period, lang)}"`,
        "Content-Length": String(pdf.byteLength),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return problem(403, "Bara ägare och admin kan ladda ner underlaget.");
    }
    // redirect() från requireUser (utloggad) ska nå Next.
    if (error && typeof error === "object" && "digest" in error) throw error;
    console.error("[period/pdf]", safeErrorForLog(error));
    return problem(500, "PDF:en kunde inte skapas. Försök igen.");
  }
}
