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
 * Samma körning hämtar också Nayax och Vndy (src/server/vndy/sync.ts: köp, fack och hälsa,
 * högst VNDY_POLL_BUDGET_MS) och försöker igen med sändningar till Vndy som inte gick fram
 * (src/server/vndy/push.ts), inom samma tidsbudget.
 *
 * Kör som systemroll (getServiceDb): organisation och datakälla kommer ur databasen,
 * aldrig ur anropet. Utan CRON_SECRET svarar routen 503 och gör ingenting.
 *
 * Ordningen och tiden (./budget.ts): en gemensam tidsgräns (AWISH_CRON_DEADLINE_MS från
 * start). Nayax (med avbrott när dess del är slut), Awish-synken, sedan DIREKT vakten och
 * utskicken av larm, så att "något är fel"-pushen går ut även när Awish eller Nayax är
 * långsamt. Därefter det valfria i tur och ordning så länge tiden räcker: nya försök till
 * Awish, försäljningsnotiser, påminnelser och kampanjer. Svaret har tiden per steg (timings,
 * null = hoppades över).
 */

import { freshServiceDb, getServiceDb } from "@/db/client";
import { getServerEnv } from "@/lib/env";
import { cronAuthorized } from "@/server/alerts/cron-auth";
import { runOfflineAlerts } from "@/server/awish/offline-alerts";
import { kioskOrgIds, markStaleKioskOffline } from "@/server/kiosk/connectivity";
import { projectPendingKioskEvents } from "@/server/kiosk/events";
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
import { retryPendingVndyPushes } from "@/server/vndy/push";
import { pollAllVndySources, VNDY_POLL_BUDGET_MS } from "@/server/vndy/sync";

import { AWISH_CRON_DEADLINE_MS, AWISH_MIN_BUDGET_MS, WATCH_RESERVE_MS } from "./budget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
/** Nya försök med väntande sändningar till Awish: högst så här länge (och inom tidsgränsen). */
const AWISH_PUSH_RETRY_BUDGET_MS = 20_000;
/**
 * Nayax-anropen avbryts så här länge efter Nayax-delen (NAYAX_POLL_BUDGET_MS): ett anrop som
 * började strax före får avslutas, men inte äta Awish-synkens tid.
 */
const NAYAX_ABORT_GRACE_MS = 5_000;
/** Nya försök med sändningar till Vndy (bara när sändningen är påslagen): högst så här länge. */
const VNDY_RETRY_BUDGET_MS = 6_000;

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

/** Tiden per steg i ms (null = steget hoppades över för att tiden var slut). */
type Timings = Record<string, number | null>;

/**
 * Kör ett steg och mäter tiden. Med `optional` hoppas steget över när den gemensamma
 * tidsgränsen har passerat (svaret blir null). Kastar aldrig: ett fel loggas och svaret blir
 * null, så att ett steg aldrig stoppar resten av körningen.
 */
async function step<T>(
  timings: Timings,
  name: string,
  run: () => Promise<T>,
  options: { optional?: { deadlineAt: number }; log?: string } = {},
): Promise<T | null> {
  if (options.optional && Date.now() >= options.optional.deadlineAt) {
    timings[name] = null;
    return null;
  }
  const started = Date.now();
  try {
    return await run();
  } catch (error) {
    console.error(`[awish] ${options.log ?? name}`, error instanceof Error ? error.name : "fel");
    return null;
  } finally {
    timings[name] = Date.now() - started;
  }
}

export async function GET(request: Request): Promise<Response> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + AWISH_CRON_DEADLINE_MS;
  const optional = { deadlineAt };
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
  const timings: Timings = {};
  const allFailed = (r: Awaited<ReturnType<typeof syncAllAwishSources>>) =>
    r.sources.length > 0 && r.sources.every((s) => !s.ok);
  const db = await freshServiceDb();
  // Nayax Lynx API (bara källor med en sparad token, docs/nayax.md): köpen från kortläsaren
  // före Awish-synken, så att saldoläsningen ser dem och inga preliminära order skapas för
  // köp som Nayax redan har. Med en egen del av tiden; anropen avbryts när den är slut (det
  // som inte hann hämtas tas nästa körning). Ett fel stoppar inte Awish-synken.
  const nayaxDeadline = startedAt + NAYAX_POLL_BUDGET_MS;
  const nayax = await step(
    timings,
    "nayax",
    () =>
      pollAllNayaxSources({
        db,
        deadlineAt: nayaxDeadline,
        signal: AbortSignal.timeout(Math.max(1, nayaxDeadline + NAYAX_ABORT_GRACE_MS - Date.now())),
      }),
    { log: "Nayax-hämtningen" },
  );
  // Nayax-inloggningen (ägarens användarnamn och lösenord, docs/nayax.md): inom samma
  // tidsgräns. Loggar in automatiskt bara enligt reglerna i login-sync.ts (aldrig efter ett fel).
  const nayaxLogin = await step(
    timings,
    "nayaxLogin",
    () => pollAllNayaxLoginSources({ db, deadlineAt: nayaxDeadline }),
    { log: "Nayax-inloggningen" },
  );
  // Vndy (automater, köp, fack och hälsa från Vndys API, docs/vndy-api.md): bara källor med en
  // sparad token, efter Nayax med en egen del av tiden räknad från nu (en långsam Nayax tar
  // inte Vndys tid), inom körningens gräns. Minst en automat per källa läses alltid. Ett fel
  // stoppar inte Awish-synken.
  const vndy = await step(
    timings,
    "vndy",
    () =>
      pollAllVndySources({
        db,
        deadlineAt: Math.min(
          Date.now() + VNDY_POLL_BUDGET_MS,
          startedAt + AWISH_CRON_DEADLINE_MS - WATCH_RESERVE_MS - AWISH_MIN_BUDGET_MS,
        ),
      }),
    { log: "Vndy-hämtningen" },
  );
  for (const r of vndy ?? []) {
    if (!r.ok || r.skipped !== null) continue;
    if ((r.summary?.ordersCreated ?? 0) + (r.summary?.refunded ?? 0) > 0) {
      invalidateUnpaidSettlements(r.organizationId);
    }
    expireAppData(r.organizationId);
  }
  for (const org of new Set(
    [...(nayax ?? []), ...(nayaxLogin ?? [])]
      .filter((r) => (r.summary?.created ?? 0) + (r.summary?.replacedGap ?? 0) > 0)
      .map((r) => r.organizationId),
  )) {
    invalidateUnpaidSettlements(org);
  }
  // Awish-synken: till sin egen gräns, och aldrig in i tiden som vakten och larmen behöver.
  const awishStarted = Date.now();
  const elapsed = awishStarted - startedAt;
  const result = await withCronMonitor(
    CRON_JOBS.awish,
    () =>
      syncAllAwishSources({
        db,
        timeBudgetMs: Math.max(
          AWISH_MIN_BUDGET_MS,
          Math.min(TIME_BUDGET_MS, AWISH_CRON_DEADLINE_MS - WATCH_RESERVE_MS) - elapsed,
        ),
      }),
    (r) => !allFailed(r),
  );
  timings.awish = Date.now() - awishStarted;
  // Vakten, direkt efter synken och före allt valfritt: hämtningen (Awish och Nayax) som har
  // stannat eller misslyckats, schemat som inte når synken, kontrollen eller larmjobbet som
  // inte har kört, påfyllningar som inte når Awish, och när ingen nås av larmen. Det här
  // jobbet går var femte minut och larmar därför om de jobb som bara går en gång per dygn.
  const watch = await step(timings, "watch", () => syncWatchAlertsForAll(db), { log: "vakten" });
  // Offlinelarmet och utskicken (deliverDue): larmjobbet körs bara en gång om dagen, så
  // organisationer med en automat som är offline (eller ett öppet offlinelarm) utvärderas här
  // (src/server/awish/offline-alerts.ts), och allt som ligger i kön skickas, också vaktens
  // nya larm. Utan adress köas utskicken; larmjobbet skickar dem.
  // Egen app (Binderlab Automat, docs/automat-api.md): automater vars enhet inte hörts av på
  // tio minuter blir offline (samma anslutning som Awish och Vndy), före offlinelarmet.
  const kioskOffline = await step(
    timings,
    "kioskOffline",
    async () => {
      const marked = await markStaleKioskOffline(db);
      return { marked, orgs: await kioskOrgIds(db) };
    },
    { log: "Egen app offline" },
  );
  const offline = await step(
    timings,
    "offlineAlerts",
    () =>
      runOfflineAlerts(
        getServiceDb(),
        // Även när orderna misslyckades: anslutningen sparas före orderna (sync.ts). Också
        // organisationer med Vndy (anslutningen står i source_machines som för Awish).
        [
          ...new Set([
            ...result.sources.filter((s) => s.skipped === null).map((s) => s.organizationId),
            ...(vndy ?? []).filter((r) => r.skipped === null).map((r) => r.organizationId),
            ...(kioskOffline?.orgs ?? []),
          ]),
        ],
        {
          baseUrl: appBaseUrl(request),
          // "Slut i automat" direkt: organisationerna där ett fack just blev tomt i den här
          // synken, eller vid Uppdatera i Fyll på sedan förra synken.
          stockOrgIds: result.sources
            .filter((s) => (s.stockDropped?.length ?? 0) > 0 || s.alertCheckDue === true)
            .map((s) => s.organizationId),
        },
      ),
    { log: "offlinelarm" },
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
  // Påfyllningar som inte nådde Awish (web-service.ts retryPendingAwishPushesForAll): ett nytt
  // försök per organisation med väntetid 5, 10, 20, 40 och 60 min. Påfyllningen är redan
  // sparad i Binderlab; ett larm som en lyckad sändning löser stängs i nästa körning.
  const pushRetry = await step(
    timings,
    "pushRetry",
    async () => {
      const r = await retryPendingAwishPushesForAll(getServiceDb(), {
        deadline: Math.min(Date.now() + AWISH_PUSH_RETRY_BUDGET_MS, deadlineAt),
        push: pushRefillToAwish,
        // Nekad inloggning i webbpanelen: väntande sändningar går via API:t (ingen inloggning).
        bypassWebBreaker: (orgId) => refillPushBypassesWebBreaker(orgId),
      });
      return { organizations: r.organizations, tried: r.tried, cleared: r.cleared };
    },
    { optional, log: "nya försök till Awish" },
  );
  // Sändningar till Vndy som inte gick fram (src/server/vndy/push.ts; påslaget om inte
  // VNDY_PUSH_ENABLED=false): nytt försök med väntetid, inom Vndys skrivgräns.
  const vndyRetry = await step(
    timings,
    "vndyRetry",
    () =>
      retryPendingVndyPushes({
        serviceDb: getServiceDb(),
        deadlineAt: Math.min(Date.now() + VNDY_RETRY_BUDGET_MS, deadlineAt),
      }),
    { optional, log: "nya försök till Vndy" },
  );
  // Notis vid varje försäljning (src/server/sales-push/job.ts) till dem som har slagit på den:
  // nya köp i den här synken (och i en Synka nu sedan förra körningen). Det som inte hinns med
  // tas om hand nästa körning.
  const salePush = await step(
    timings,
    "salePush",
    async () => {
      const run = await runSaleNotifications(getServiceDb(), {
        deadline: Math.min(Date.now() + SALE_PUSH_BUDGET_MS, deadlineAt),
      });
      return {
        orders: run.organizations.reduce((n, o) => n + o.orders, 0),
        sent: run.organizations.reduce((n, o) => n + o.sent, 0),
      };
    },
    { optional, log: "försäljningsnotiser" },
  );
  // Påminnelser som assistenten lade in (reminders): push när tiden passerat.
  const reminders = await step(timings, "reminders", () => runReminderPushes(getServiceDb()), {
    optional,
    log: "påminnelser",
  });
  // Kampanjer med en senare start som användaren redan har bekräftat (Kampanjer): de vars
  // starttid har passerat skickas till Awish nu. Sist: inget anrop till Awish går förbi
  // tidsgränsen (det som inte hinns med skickas nästa körning).
  const campaigns = await step(
    timings,
    "campaigns",
    () => publishAllDueCampaigns({ db: getServiceDb(), deadlineAt }),
    { optional, log: "schemalagda kampanjer" },
  );
  // Egen app: händelser som inte hann räknas in när enheten skickade dem (valfritt, inom tiden).
  const kioskProject = await step(
    timings,
    "kioskProject",
    () => projectPendingKioskEvents(getServiceDb(), { deadlineAt }),
    { optional, log: "Egen app händelser" },
  );
  timings.total = Date.now() - startedAt;
  // Inga hemligheter och inga order i svaret, bara räknare, felmeddelanden och tider.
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
      vndy: vndy
        ? vndy.map((r) => ({
            id: r.dataSourceId,
            ok: r.ok,
            skipped: r.skipped,
            machines: r.machines,
            fetched: r.fetched,
            new: r.summary?.ordersCreated ?? 0,
          }))
        : null,
      pushRetry,
      vndyRetry,
      watch,
      salePush,
      reminders,
      kiosk: {
        offline: kioskOffline ? kioskOffline.marked.length : null,
        projected: kioskProject ? kioskProject.projected : null,
        failed: kioskProject ? kioskProject.failed : null,
      },
      offlineAlerts: offline
        ? {
            organizations: offline.organizations.length,
            sent: offline.deliveries?.sent ?? 0,
          }
        : null,
      timings: {
        nayax: timings.nayax ?? null,
        nayaxLogin: timings.nayaxLogin ?? null,
        vndy: timings.vndy ?? null,
        vndyRetry: timings.vndyRetry ?? null,
        awish: timings.awish ?? null,
        watch: timings.watch ?? null,
        kioskOffline: timings.kioskOffline ?? null,
        offlineAlerts: timings.offlineAlerts ?? null,
        kioskProject: timings.kioskProject ?? null,
        pushRetry: timings.pushRetry ?? null,
        salePush: timings.salePush ?? null,
        reminders: timings.reminders ?? null,
        campaigns: timings.campaigns ?? null,
        total: timings.total ?? null,
      },
    },
    allFailed(result) ? 500 : 200,
  );
}
