/**
 * Awish-synken: GET /api/cron/awish med `Authorization: Bearer <CRON_SECRET>`.
 *
 * Hämtar nya order från Awish officiella gRPC-API för alla aktiva datakällor av typen
 * awish_grpc (src/server/awish/sync.ts). Schemaläggs var femte minut av pg_cron i
 * Supabase (migreringarna 20261103090000_awish_api.sql och
 * 20261112000000_awish_synk_var_femte_minut.sql, private.awish_cron_tick), eftersom
 * Vercel Hobby bara tillåter en körning om dagen. Samma CRON_SECRET och samma kontroll
 * som de andra cron-routerna.
 *
 * Kör som systemroll (getServiceDb): organisation och datakälla kommer ur databasen,
 * aldrig ur anropet. Utan CRON_SECRET svarar routen 503 och gör ingenting.
 */

import { freshServiceDb, getServiceDb } from "@/db/client";
import { getServerEnv } from "@/lib/env";
import { cronAuthorized } from "@/server/alerts/cron-auth";
import { runOfflineAlerts } from "@/server/awish/offline-alerts";
import { resolveAppBaseUrl } from "@/server/request-info";
import { syncAllAwishSources, TIME_BUDGET_MS } from "@/server/awish/sync";
import {
  pushRefillToAwish,
  refillPushBypassesWebBreaker,
} from "@/server/awish/control/refill-push";
import { retryPendingAwishPushesForAll } from "@/server/awish/web-service";
import { publishAllDueCampaigns } from "@/server/campaigns/service";
import { runSaleNotifications, SALE_PUSH_BUDGET_MS } from "@/server/sales-push/job";
import { runReminderPushes } from "@/server/assistant/reminders";
import { CRON_JOBS, withCronMonitor } from "@/server/monitoring/cron-monitor";
import { syncWatchAlertsForAll } from "@/server/monitoring/watch";
import { invalidateUnpaidSettlements } from "@/server/settlements/cache";
import { expireAppData } from "@/server/data/core";
import { pollAllNayaxLoginSources } from "@/server/nayax/login-sync";
import { NAYAX_POLL_BUDGET_MS, pollAllNayaxSources } from "@/server/nayax/lynx-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
/** Försäljningsnotiserna slutar ta om hand nya köp så här långt in i körningen (av 60 s). */
const SALE_PUSH_STOP_MS = 54_000;
/** Nya försök med väntande sändningar till Awish: högst så här länge … */
const AWISH_PUSH_RETRY_BUDGET_MS = 20_000;
/**
 * … och aldrig efter så här långt in i körningen (av 60 s). Körs direkt efter synken (högst
 * 40 s), så att det alltid finns tid kvar även när Open API är långsamt; varje anrop till
 * webbpanelen kortas till tidsgränsen.
 */
const AWISH_PUSH_RETRY_STOP_MS = 50_000;
/** Kampanjerna: inget anrop till Awish efter så här långt in i körningen (av 60 s). */
const CAMPAIGNS_STOP_MS = 57_000;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function appBaseUrl(request: Request): string | null {
  try {
    return resolveAppBaseUrl(getServerEnv(), request.headers);
  } catch {
    return null;
  }
}

/**
 * Notis vid varje försäljning (src/server/sales-push/job.ts), sist i körningen: orderna är
 * redan sparade. Högst SALE_PUSH_BUDGET_MS och aldrig efter SALE_PUSH_STOP_MS från
 * körningens start (det som inte hinns med tas om hand nästa körning). Kastar aldrig och
 * stoppar inget; ett fel loggas och svaret blir null.
 */
async function runSaleNotificationsAfterSync(startedAt: number) {
  try {
    const deadline = Math.min(Date.now() + SALE_PUSH_BUDGET_MS, startedAt + SALE_PUSH_STOP_MS);
    const run = await runSaleNotifications(getServiceDb(), { deadline });
    return {
      orders: run.organizations.reduce((n, o) => n + o.orders, 0),
      sent: run.organizations.reduce((n, o) => n + o.sent, 0),
    };
  } catch (error) {
    console.error("[awish] försäljningsnotiser", error instanceof Error ? error.message : "fel");
    return null;
  }
}

/**
 * Påfyllningar som inte nådde Awish (web-service.ts retryPendingAwishPushesForAll): ett nytt
 * försök per organisation med väntetid 5, 10, 20, 40 och 60 min. Påfyllningen är redan sparad
 * i Binderlab. Kastar aldrig; ett fel loggas och svaret blir null.
 */
async function retryAwishPushesAfterSync(startedAt: number) {
  const deadline = Math.min(
    Date.now() + AWISH_PUSH_RETRY_BUDGET_MS,
    startedAt + AWISH_PUSH_RETRY_STOP_MS,
  );
  if (deadline <= Date.now()) return null;
  try {
    const r = await retryPendingAwishPushesForAll(getServiceDb(), {
      deadline,
      push: pushRefillToAwish,
      // Nekad inloggning i webbpanelen: väntande sändningar går via API:t (ingen inloggning).
      bypassWebBreaker: (orgId) => refillPushBypassesWebBreaker(orgId),
    });
    return { organizations: r.organizations, tried: r.tried, cleared: r.cleared };
  } catch (error) {
    console.error("[awish] nya försök till Awish", error instanceof Error ? error.name : "fel");
    return null;
  }
}

async function runOfflineAlertsAfterSync(
  request: Request,
  orgIds: string[],
  stockOrgIds: string[],
) {
  // Utan adress köas utskicken; larmjobbet skickar dem.
  const baseUrl = appBaseUrl(request);
  try {
    return await runOfflineAlerts(getServiceDb(), orgIds, { baseUrl, stockOrgIds });
  } catch (error) {
    console.error("[awish] offlinelarm", error instanceof Error ? error.message : "fel");
    return null;
  }
}

export async function GET(request: Request): Promise<Response> {
  const startedAt = Date.now();
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return json(
      { error: "CRON_SECRET är inte satt (minst 16 tecken). Awish-synken körs inte." },
      503,
    );
  }
  if (!cronAuthorized(request.headers.get("authorization"), secret)) {
    return json({ error: "Obehörig." }, 401);
  }
  const allFailed = (r: Awaited<ReturnType<typeof syncAllAwishSources>>) =>
    r.sources.length > 0 && r.sources.every((s) => !s.ok);
  const db = await freshServiceDb();
  // Nayax Lynx API (bara källor med en sparad token, docs/nayax.md): köpen från kortläsaren
  // före Awish-synken, så att saldoläsningen ser dem och inga preliminära order skapas för
  // köp som Nayax redan har. Med en egen tidsgräns; ett fel stoppar inte Awish-synken.
  const nayax = await pollAllNayaxSources({
    db,
    deadlineAt: startedAt + NAYAX_POLL_BUDGET_MS,
  }).catch((error: unknown) => {
    console.error("[nayax] hämtningen", error instanceof Error ? error.name : "fel");
    return null;
  });
  // Nayax-inloggningen (ägarens användarnamn och lösenord, docs/nayax.md): inom samma
  // tidsgräns. Loggar in automatiskt bara enligt reglerna i login-sync.ts (aldrig efter ett fel).
  const nayaxLogin = await pollAllNayaxLoginSources({
    db,
    deadlineAt: startedAt + NAYAX_POLL_BUDGET_MS,
  }).catch((error: unknown) => {
    console.error("[nayax] inloggningen", error instanceof Error ? error.name : "fel");
    return null;
  });
  for (const org of new Set(
    [...(nayax ?? []), ...(nayaxLogin ?? [])]
      .filter((r) => (r.summary?.created ?? 0) + (r.summary?.replacedGap ?? 0) > 0)
      .map((r) => r.organizationId),
  )) {
    invalidateUnpaidSettlements(org);
  }
  const result = await withCronMonitor(
    CRON_JOBS.awish,
    // Awishs tidsgräns räknas från körningens start (Nayax tog en del av den).
    () =>
      syncAllAwishSources({
        db,
        timeBudgetMs: Math.max(20_000, TIME_BUDGET_MS - (Date.now() - startedAt)),
      }),
    (r) => !allFailed(r),
  );
  // Vakten, före utskicken nedan så att ett nytt larm går ut i samma körning: hämtningen
  // som har stannat eller misslyckats flera gånger i rad, kontrollen eller larmjobbet som
  // inte har kört, och när ingen nås av larmen. Det här jobbet går var femte minut och
  // larmar därför om de jobb som bara går en gång per dygn. Ett fel här stoppar inget.
  // Påfyllningar som inte nådde Awish: nytt försök med väntetid per organisation, direkt
  // efter synken (före vakten, så att en sändning som just gick fram inte larmar), med en egen
  // tidsgräns. Ett fel här stoppar inte synken.
  const pushRetry = await retryAwishPushesAfterSync(startedAt);
  const watch = await syncWatchAlertsForAll(db);
  // Offlinelarmet: larmjobbet körs bara en gång om dagen, så organisationer med en automat
  // som är offline (eller ett öppet offlinelarm) utvärderas här direkt efter synken
  // (src/server/awish/offline-alerts.ts). Ett fel här stoppar inte synken.
  const offline = await runOfflineAlertsAfterSync(
    request,
    // Även när orderna misslyckades: anslutningen sparas före orderna (sync.ts).
    result.sources.filter((s) => s.skipped === null).map((s) => s.organizationId),
    // "Slut i automat" direkt: organisationerna där ett fack just blev tomt i den här
    // synken, eller vid Uppdatera i Fyll på sedan förra synken.
    result.sources
      .filter((s) => (s.stockDropped?.length ?? 0) > 0 || s.alertCheckDue === true)
      .map((s) => s.organizationId),
  );
  // Nya order ändrar obetalda avräkningar: menyns räknare, Hem och Att göra räknar om dem.
  for (const org of new Set(
    result.sources.filter((s) => (s.summary?.new ?? 0) > 0).map((s) => s.organizationId),
  )) {
    invalidateUnpaidSettlements(org);
  }
  // Det sparade läget på Hem (flottan, rutten, Att göra, Vårt lager; cachedViewState) gäller
  // fram till nästa hämtning: varje organisation som hämtades räknas om vid nästa sida (även
  // utan nya order kan en automat ha gått offline eller ett fack ändrats).
  for (const org of new Set(
    result.sources.filter((s) => s.skipped === null).map((s) => s.organizationId),
  )) {
    expireAppData(org);
  }
  // Notis vid varje försäljning till dem som har slagit på den: nya köp i den här synken (och
  // i en Synka nu sedan förra körningen). Med en egen tidsgräns. Ett fel här stoppar inte
  // synken.
  const salePush = await runSaleNotificationsAfterSync(startedAt);
  // Påminnelser som assistenten lade in (reminders): push när tiden passerat. Ett fel här
  // stoppar inte synken.
  const reminders = await runReminderPushes(getServiceDb()).catch((error: unknown) => {
    console.error("[påminnelser]", error instanceof Error ? error.message : "fel");
    return null;
  });
  // Kampanjer med en senare start som användaren redan har bekräftat (Kampanjer): de vars
  // starttid har passerat skickas till Awish nu. Sist, med en tidsgräns: inget anrop till
  // Awish går förbi CAMPAIGNS_STOP_MS (det som inte hinns med skickas nästa körning). Ett fel
  // här stoppar inte synken.
  const campaigns = await publishAllDueCampaigns({
    db: getServiceDb(),
    deadlineAt: startedAt + CAMPAIGNS_STOP_MS,
  }).catch((error: unknown) => {
    console.error("[kampanjer] schemalagda kampanjer", error instanceof Error ? error.name : "fel");
    return null;
  });
  // Inga hemligheter och inga order i svaret, bara räknare och felmeddelanden.
  return json(
    {
      ok: !allFailed(result),
      sources: result.sources.map((s) => ({
        id: s.dataSourceId,
        ok: s.ok,
        skipped: s.skipped,
        message: s.message,
        pages: s.pages,
        fetched: s.fetched,
        new: s.summary?.new ?? 0,
        historyDone: s.historyDone,
      })),
      campaigns: campaigns ? { shown: campaigns.shown, failed: campaigns.failed } : null,
      nayax: nayax
        ? nayax.map((r) => ({
            id: r.dataSourceId,
            ok: r.ok,
            skipped: r.skipped,
            fetched: r.fetched,
            new: (r.summary?.created ?? 0) + (r.summary?.replacedGap ?? 0),
          }))
        : null,
      nayaxLogin: nayaxLogin
        ? nayaxLogin.map((r) => ({
            id: r.dataSourceId,
            ok: r.ok,
            skipped: r.skipped,
            signedIn: r.signedIn,
            fetched: r.fetched,
            new: (r.summary?.created ?? 0) + (r.summary?.replacedGap ?? 0),
          }))
        : null,
      pushRetry,
      watch,
      salePush,
      reminders,
      offlineAlerts: offline
        ? {
            organizations: offline.organizations.length,
            sent: offline.deliveries?.sent ?? 0,
          }
        : null,
    },
    allFailed(result) ? 500 : 200,
  );
}
