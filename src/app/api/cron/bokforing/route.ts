/**
 * Bokföringen: GET /api/cron/bokforing med `Authorization: Bearer <CRON_SECRET>`.
 *
 * Tar fram och sparar förra månadens paket för varje organisation med order, och en ny
 * version av ett sparat paket vars underlag ändrats (src/server/bokforing/stored.ts).
 * Schemaläggs en gång om dagen av pg_cron i Supabase (migreringen
 * 20261104130000_bokforing_paket.sql, private.bokforing_cron_tick). Samma underlag ger
 * inget nytt paket, så en andra körning samma dag gör ingenting.
 *
 * Har organisationen en adress till en SIE-import för Fortnox mejlas månadens SIE-fil dit
 * när paketet är klart, en gång per månad (src/server/bokforing/sie-mail.ts).
 *
 * Svarar 202 direkt och kör jobbet i `after`, så att schemats anrop (pg_net) aldrig väntar
 * på jobbet; körningen sparas i private.cron_calls ('bokforing:run') och vakten larmar när den
 * inte går igenom (src/server/monitoring/cron-runs.ts). `?vanta=1` väntar och svarar med
 * utfallet.
 *
 * Sist stängs passerade månader som är klara men aldrig stängts (closeDoneMonthsForAll i
 * src/server/periods/service.ts), med samma villkor som när det händer i appen. Det sker
 * också i `after`, inuti samma körning.
 *
 * Utan CRON_SECRET svarar routen 503 och gör ingenting.
 */

import { freshServiceDb } from "@/db/client";
import { cronAuthorized } from "@/server/alerts/cron-auth";
import { mailSieForMonth } from "@/server/bokforing/sie-mail";
import { runBokforingForAll } from "@/server/bokforing/stored";
import { deferredCronResponse, type CronWorkResult } from "@/server/monitoring/cron-runs";
import { closeDoneMonthsForAll } from "@/server/periods/service";
import { getPdfRenderer, pdfStatus } from "@/server/pdf/render";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return json(
      { error: "CRON_SECRET är inte satt (minst 16 tecken). Bokföringen körs inte." },
      503,
    );
  }
  if (!cronAuthorized(request.headers.get("authorization"), secret)) {
    return json({ error: "Obehörig." }, 401);
  }
  return deferredCronResponse(request, "bokforing", run);
}

async function run(): Promise<CronWorkResult> {
  // En anslutning som dött medan funktionen låg fryst byts ut (se freshServiceDb).
  await freshServiceDb();
  const renderPdf = pdfStatus().configured
    ? (html: string) => getPdfRenderer().renderHtml(html)
    : null;
  const result = await runBokforingForAll({
    renderPdf,
    mailSie: (org, month, today) => mailSieForMonth(org, month, today),
  });
  // Ett fel här får inte dölja paketens resultat.
  let closedMonths: Awaited<ReturnType<typeof closeDoneMonthsForAll>> | { error: string };
  try {
    closedMonths = await closeDoneMonthsForAll();
  } catch (error) {
    console.error("bokforing: månaderna kunde inte stängas", error);
    closedMonths = { error: error instanceof Error ? error.message.slice(0, 300) : "Okänt fel." };
  }
  const failed = result.organizations.filter((o) => o.status === "error").length;
  return {
    body: { ok: failed === 0, organizations: result.organizations, closedMonths },
    status: failed > 0 && failed === result.organizations.length ? 500 : 200,
  };
}
