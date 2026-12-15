/**
 * Daglig kontroll för en organisation: kör de sju kontrollerna, sparar resultatet
 * (public.self_check_runs) och synkar larmen (./alerts.ts).
 *
 * Kontrollerna läser bara: sidornas laddare under RLS som en ägare eller admin
 * (kontroll 1 och 5, så att talen är exakt de hen ser) och select-frågor som systemrollen
 * med organisationens id (./queries.ts). Det enda som skrivs är resultatraden och larmen.
 * Ett fel i en kontroll stoppar inte de andra: kontrollen blir "kunde inte köras" (fel).
 * En kontroll som bara inte hann bli klar blir en varning, och ett fel om den inte heller
 * gick att köra förra gången (escalateTimeouts). Kontrollerna körs en i taget, se runChecks.
 * Kontroll 1 läses om en gång när den hittar en skillnad (se runChecks).
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import {
  awishStockCheck,
  crashed,
  escalateTimeouts,
  parseChecks,
  hygieneCheck,
  profitConsistency,
  refillPushCheck,
  settingsCheck,
  settlementCheck,
  summarize,
  syncFreshnessCheck,
  timedOut,
  type CheckResult,
  type RunStatus,
  type SelfCheckId,
  type PaidSettlementRow,
  type SettlementRow,
} from "@/analytics/self-check";
import { monthName } from "@/analytics/todos/text";
import { getServiceDb, openOwnServiceDb, type Db, type OwnDb } from "@/db/client";
import type { SelfCheckTrigger } from "@/db/schema";
import { addDays, addMonths, monthOf, monthStart, type IsoMonth } from "@/domain";
import { withUserDbFor, type OrganizationMembership } from "@/server/access";
import { businessToday, type Viewer } from "@/server/data/core/loaders";
import { recordJobOutcome } from "@/server/monitoring/failures";
import { errorText } from "@/server/monitoring/system-alerts";
import { settledAdjustment } from "@/server/settlements/advance";
import { queryAdvanceParts } from "@/server/settlements/advances-db";
import { liveFor } from "@/server/settlements/live";

import { syncSelfCheckAlerts, type AlertOutcome } from "./alerts";
import { gatherProfit, monthStoreShares, unpricedTitlesFor, type UnpricedTitle } from "./profit";
import {
  queryAgreementGaps,
  queryAwishReads,
  queryHygiene,
  queryRefillPushes,
  querySettingsFacts,
  querySyncSources,
  queryPaidSince,
  queryUnpaidClosed,
} from "./queries";

export interface SelfCheckRunResult {
  readonly id: string | null;
  readonly organizationId: string;
  readonly status: RunStatus;
  readonly failed: number;
  readonly warnings: number;
  readonly durationMs: number;
  readonly checks: CheckResult[];
  readonly alerts: AlertOutcome | null;
  readonly error?: string;
}

/**
 * En kontroll som inte är klar efter så här länge avbryts (timedOut). Kontrollerna körs en
 * i taget och tar normalt under tre sekunder: sju gånger gränsen ryms i RUN_TIMEOUT_MS, så
 * att en kontroll som hänger inte tar de andras resultat med sig.
 */
export const CHECK_TIMEOUT_MS = 20_000;
/**
 * Hela körningen för en organisation. Går tiden ut sparas körningen som ett fel: en
 * kontroll som hänger ska synas som "kunde inte köras", inte försvinna när funktionen
 * dödas (300 s) utan att något har sparats.
 */
export const RUN_TIMEOUT_MS = 150_000;

/**
 * "Kör kontrollen nu" körs i sidans server action, och sidan (installningar/kontroll) har
 * maxDuration 60 s. Med de schemalagda gränserna kan sju kontroller som hänger ta 140 s,
 * och då dödas funktionen innan något har sparats. För hand får varje kontroll därför
 * 4,5 s (sju ryms i 35 s), så att körningen, förra resultatet och raden ryms i 60 s med
 * marginal (se run.test.ts). Normalt tar en kontroll under tre sekunder.
 */
export const MANUAL_CHECK_TIMEOUT_MS = 4_500;
export const MANUAL_RUN_TIMEOUT_MS = 35_000;
/**
 * Förra körningens resultat (escalateTimeouts). Läses bara när något inte hann bli klart,
 * dvs. just när poolen kan vara full av frågor som hänger: svarar den inte inom gränsen
 * räknas det som att ingen förra körning finns (en varning i stället för ett fel).
 */
export const PREVIOUS_TIMEOUT_MS = 3_000;
/**
 * Så länge resultatraden väntar på den delade poolen. Hänger poolens alla anslutningar
 * (frågor som aldrig får svar) sparas raden i stället på en egen anslutning, som får
 * SAVE_OWN_TIMEOUT_MS (anslutningen tar upp till 10 s att öppna, connect_timeout).
 */
export const SAVE_POOL_TIMEOUT_MS = 4_000;
export const SAVE_OWN_TIMEOUT_MS = 12_000;

export interface SelfCheckDeps {
  /** Systemrollens databas. Standard: getServiceDb(). */
  readonly db?: Db;
  readonly now?: Date;
  /** Tidsgränser (tester). */
  readonly checkTimeoutMs?: number;
  readonly runTimeoutMs?: number;
  readonly previousTimeoutMs?: number;
  readonly savePoolTimeoutMs?: number;
  /** Egen anslutning när poolen inte svarar (tester). Standard: openOwnServiceDb. */
  readonly openOwnDb?: () => OwnDb;
  /** Själva kontrollerna (tester). Standard: runChecks. */
  readonly checks?: (
    db: Db,
    viewer: Viewer,
    now: Date,
    options?: { readonly checkTimeoutMs?: number },
  ) => Promise<CheckResult[]>;
}

/** Felet från withTimeout: tiden gick ut (inget annat gick fel). */
export class TimeoutError extends Error {}

/** `promise`, eller ett fel med `message` när tiden går ut. Väntar inte på det som hänger. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms);
  });
  // Det som hänger får inte bli ett ohanterat fel om det till slut kastar.
  promise.catch(() => {});
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} sekunder`;
}

interface OrgRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly timezone: string;
  readonly is_demo: boolean;
}

async function orgOf(db: Db, orgId: string): Promise<OrgRow | null> {
  const [row] = Array.from(
    await db.execute(
      sql`select id, name, slug, timezone, is_demo from public.organizations
          where id = ${orgId}::uuid and archived_at is null`,
    ),
  ) as unknown as OrgRow[];
  return row ?? null;
}

/**
 * Ägaren (annars en admin) som kontrollen läser sidorna som i det schemalagda jobbet:
 * samma tal som hen ser. null om organisationen saknar ägare och admin.
 */
export async function checkViewerFor(db: Db, orgId: string): Promise<Viewer | null> {
  const [row] = Array.from(
    await db.execute(
      sql`select m.user_id::text as user_id, u.email::text as email, m.role::text as role,
                 o.name, o.slug, o.timezone
          from public.memberships m
          join auth.users u on u.id = m.user_id
          join public.organizations o on o.id = m.organization_id
          where m.organization_id = ${orgId}::uuid and m.role in ('owner', 'admin')
            and o.archived_at is null and u.email is not null
          order by (m.role = 'owner') desc, m.created_at asc
          limit 1`,
    ),
  ) as unknown as {
    user_id: string;
    email: string;
    role: string;
    name: string;
    slug: string;
    timezone: string;
  }[];
  if (!row) return null;
  const organization: OrganizationMembership = {
    id: orgId,
    name: row.name,
    slug: row.slug,
    timezone: row.timezone,
    role: row.role as OrganizationMembership["role"],
  };
  return { user: { userId: row.user_id, email: row.email }, organization };
}

async function timed(
  id: SelfCheckId,
  fn: () => Promise<CheckResult>,
  timeoutMs: number = CHECK_TIMEOUT_MS,
): Promise<CheckResult> {
  const start = Date.now();
  let result: CheckResult;
  try {
    result = await withTimeout(fn(), timeoutMs, `Blev inte klar på ${seconds(timeoutMs)}.`);
  } catch (error) {
    console.error(`[self-check] ${id}`, error instanceof Error ? error.message : error);
    result =
      error instanceof TimeoutError
        ? timedOut(id, error.message)
        : crashed(id, errorText(error, 200));
  }
  return { ...result, durationMs: Date.now() - start };
}

function monthLabel(month: string): string {
  return `${monthName(month.slice(0, 7) as IsoMonth)} ${month.slice(0, 4)}`;
}

/**
 * De sju kontrollerna för organisationen, en i taget. Läser bara.
 *
 * En i taget: poolen har bara några få anslutningar (DATABASE_POOL_MAX), och sidornas
 * laddare (kontroll 1, i bakgrunden från början) tar dem också. När alla kontroller körde
 * samtidigt köade eller staplades frågorna på samma anslutningar, och samma kontroller blev
 * "inte klar på 60 sekunder" varje morgon fast frågorna tar millisekunder. Var och en får
 * sin tidsgräns från när den själv börjar.
 */
export async function runChecks(
  db: Db,
  viewer: Viewer,
  now: Date,
  options: { readonly checkTimeoutMs?: number } = {},
): Promise<CheckResult[]> {
  const limit = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  // Kontrollen startar först när den står på tur (se loopen nedan).
  const check = (id: SelfCheckId, fn: () => Promise<CheckResult>) => () => timed(id, fn, limit);
  const orgId = viewer.organization.id;
  const tz = viewer.organization.timezone;
  const today = businessToday(now, tz);
  const from30 = addDays(today, -29);
  const thisMonthStart = monthStart(monthOf(today));

  const profitP = gatherProfit(viewer, now);
  profitP.catch(() => {});
  const unpricedP: Promise<UnpricedTitle[]> = profitP
    .then((p) => p.unpricedTitles)
    .catch(() => unpricedTitlesFor(viewer, from30, today, now));

  const queue = [
    check("samma_vinst", async () => {
      const first = profitConsistency((await profitP).periods);
      if (first.status !== "fail") return first;
      // Sidorna läses i flera transaktioner: en order som synkas (var femte minut) mellan
      // två läsningar ger en skillnad som inte finns på sidorna. Ett riktigt fel räknas
      // likadant varje gång, så det läses en gång till och bara det som består är fel.
      return profitConsistency((await gatherProfit(viewer, now)).periods);
    }),
    check("awish_appen", async () =>
      awishStockCheck({ machines: await queryAwishReads(db, orgId), now }),
    ),
    check("pafyllning_awish", async () => {
      const data = await queryRefillPushes(db, orgId, now);
      return refillPushCheck({ ...data, now });
    }),
    check("synk", async () =>
      syncFreshnessCheck({ sources: await querySyncSources(db, orgId, tz, now), now }),
    ),
    check("avrakningar", async () => {
      const [unpaid, paid] = await Promise.all([
        queryUnpaidClosed(db, orgId, thisMonthStart),
        // Betalda de senaste tolv månaderna: betalt mot dagens uträkning.
        queryPaidSince(db, orgId, `${addMonths(thisMonthStart.slice(0, 7) as IsoMonth, -12)}-01`),
      ]);
      if (unpaid.length === 0 && paid.length === 0) return settlementCheck([]);
      const [live, advanceParts] = await withUserDbFor(viewer.user, (tx) =>
        Promise.all([
          liveFor(tx, orgId, [...unpaid, ...paid], now),
          // Slutreglerade betalningar räknas som det de täcker (settlements/advance.ts).
          queryAdvanceParts(tx, orgId, null, now),
        ]),
      );
      const paidRows: PaidSettlementRow[] = paid.map((p) => {
        const l = live.get(p.id);
        return {
          storeName: p.storeName,
          monthLabel: monthLabel(p.month),
          paidOre:
            p.paidOre + settledAdjustment(advanceParts, p.storeId, p.month.slice(0, 7) as IsoMonth),
          liveOre: l?.ok ? l.computed.amountOre : null,
          correctedOre: p.correctedOre,
        };
      });
      const months = [...new Set(unpaid.map((u) => u.month.slice(0, 7) as IsoMonth))];
      const shares = new Map<string, Map<string, number>>();
      for (const m of months) shares.set(m, await monthStoreShares(viewer, m, now));
      const rows: SettlementRow[] = unpaid.map((u) => {
        const l = live.get(u.id);
        return {
          storeName: u.storeName,
          monthLabel: monthLabel(u.month),
          storedOre: u.amountOre,
          live: !l
            ? { ok: false, message: "Avräkningen kunde inte räknas." }
            : l.ok
              ? { ok: true, amountOre: l.computed.amountOre }
              : { ok: false, message: l.message },
          pageShareOre: shares.get(u.month.slice(0, 7))?.get(u.storeId) ?? 0,
          correctionsOre: l?.ok ? l.computed.correctionsOre : 0,
        };
      });
      return settlementCheck(rows, paidRows);
    }),
    check("datahygien", async () => {
      const [base, unpricedTitles, agreementGaps] = await Promise.all([
        queryHygiene(db, orgId, from30),
        unpricedP,
        // Butiker med automat men utan avtal (räknas som 0 %), senaste 30 dagarna.
        queryAgreementGaps(db, orgId, { start: from30, end: today }),
      ]);
      return hygieneCheck({ ...base, unpricedTitles, agreementGaps });
    }),
    // Bara varningar: kortavgift 0 % trots kortköp, moms 0 % nära momsgränsen.
    check("installningar", async () => settingsCheck(await querySettingsFacts(db, orgId, today))),
  ];
  const results: CheckResult[] = [];
  for (const run of queue) results.push(await run());
  return results;
}

/**
 * Kontrollerna i organisationens senaste körning som kom fram till kontrollerna (null om
 * ingen finns). En körning som inte gick att köra (status 'error') eller saknar kontroller
 * säger ingenting om hur kontrollerna gick, och hoppas över: annars skulle en tidsgräns
 * efter en sådan körning aldrig jämföras med den senaste riktiga.
 */
async function previousChecks(db: Db, orgId: string): Promise<CheckResult[] | null> {
  const [row] = Array.from(
    await db.execute(
      sql`select checks from public.self_check_runs
          where organization_id = ${orgId}::uuid
            and status <> 'error'
            and (case when jsonb_typeof(checks) = 'array' then jsonb_array_length(checks)
                      else 0 end) > 0
          order by ran_at desc, created_at desc
          limit 1`,
    ),
  ) as unknown as { checks: unknown }[];
  return row ? parseChecks(row.checks) : null;
}

/** previousChecks inom tidsgränsen; null när poolen inte svarar (se PREVIOUS_TIMEOUT_MS). */
async function previousChecksWithin(
  db: Db,
  orgId: string,
  ms: number,
): Promise<CheckResult[] | null> {
  try {
    return await withTimeout(previousChecks(db, orgId), ms, "Förra körningen gick inte att läsa.");
  } catch (error) {
    console.error("[self-check] förra körningen", error instanceof Error ? error.message : error);
    return null;
  }
}

interface RunRow {
  readonly id: string;
  readonly organizationId: string;
  readonly ranAt: Date;
  readonly trigger: SelfCheckTrigger;
  readonly status: RunStatus;
  readonly failed: number;
  readonly warnings: number;
  readonly durationMs: number;
  readonly checks: readonly CheckResult[];
  readonly error: string | null;
  readonly createdBy: string | null;
}

/**
 * Sparar raden. Idet sätts här och `on conflict do nothing`: om insättningen på poolen till
 * slut går igenom efter att raden redan sparats på den egna anslutningen blir det ingen
 * dubblett.
 */
async function insertRun(db: Db, r: RunRow): Promise<void> {
  await db.execute(
    sql`insert into public.self_check_runs
          (id, organization_id, ran_at, trigger, status, failed, warnings, duration_ms, checks,
           error, created_by)
        values (${r.id}::uuid, ${r.organizationId}::uuid, ${r.ranAt.toISOString()}::timestamptz,
                ${r.trigger}, ${r.status}, ${r.failed}, ${r.warnings}, ${r.durationMs},
                ${JSON.stringify(r.checks)}::jsonb, ${r.error}, ${r.createdBy}::uuid)
        on conflict (id) do nothing`,
  );
}

/**
 * Sparar raden på poolen, eller på en egen anslutning när poolen inte svarar inom
 * `poolMs`. Ger anslutningen som svarade (det som följer, larmen, ska inte heller fastna i
 * en full pool) och, för en egen anslutning, hur den stängs.
 */
async function saveRun(
  db: Db,
  r: RunRow,
  options: { readonly poolMs: number; readonly openOwnDb: () => OwnDb },
): Promise<{ readonly db: Db; readonly close: () => void }> {
  try {
    await withTimeout(insertRun(db, r), options.poolMs, "Poolen svarade inte.");
    return { db, close: () => {} };
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    console.error("[self-check] resultatraden sparas på en egen anslutning:", error.message);
  }
  const own = options.openOwnDb();
  try {
    await withTimeout(
      insertRun(own.db, r),
      SAVE_OWN_TIMEOUT_MS,
      `Resultatet kunde inte sparas på ${seconds(SAVE_OWN_TIMEOUT_MS)}.`,
    );
  } catch (error) {
    own.close();
    throw error;
  }
  return own;
}

/**
 * Kör kontrollen för organisationen och sparar resultatet. `viewer` = den som tryckte
 * "Kör kontrollen nu" (rollen redan kontrollerad); annars läses sidorna som ägaren.
 */
export async function runSelfCheck(
  deps: SelfCheckDeps,
  input: {
    readonly organizationId: string;
    readonly trigger: SelfCheckTrigger;
    readonly viewer?: Viewer;
  },
): Promise<SelfCheckRunResult> {
  const db = deps.db ?? getServiceDb();
  const now = deps.now ?? new Date();
  const start = Date.now();
  const orgId = input.organizationId;
  const org = await orgOf(db, orgId);
  if (!org) throw new Error("Organisationen finns inte eller är arkiverad.");

  let checks: CheckResult[] = [];
  let error: string | undefined;
  try {
    const viewer = input.viewer ?? (await checkViewerFor(db, orgId));
    if (!viewer) throw new Error("Organisationen saknar ägare och admin.");
    // För hand kortare gränser: sidans server action har 60 s (MANUAL_CHECK_TIMEOUT_MS).
    const manual = input.trigger === "manual";
    const runLimit = deps.runTimeoutMs ?? (manual ? MANUAL_RUN_TIMEOUT_MS : RUN_TIMEOUT_MS);
    const checkTimeoutMs = deps.checkTimeoutMs ?? (manual ? MANUAL_CHECK_TIMEOUT_MS : undefined);
    checks = await withTimeout(
      (deps.checks ?? runChecks)(db, viewer, now, { checkTimeoutMs }),
      runLimit,
      `Kontrollen blev inte klar på ${seconds(runLimit)}.`,
    );
  } catch (e) {
    error = errorText(e, 500);
  }
  // En tidsgräns är en varning bara när kontrollen gick att köra förra gången.
  if (checks.some((c) => c.timedOut)) {
    const previous = await previousChecksWithin(
      db,
      orgId,
      deps.previousTimeoutMs ?? PREVIOUS_TIMEOUT_MS,
    );
    checks = escalateTimeouts(checks, previous);
  }
  const summary = summarize(checks);
  const status: RunStatus = error ? "error" : summary.status;
  const durationMs = Math.min(3_600_000, Date.now() - start);
  const id = randomUUID();
  const saved = await saveRun(
    db,
    {
      id,
      organizationId: orgId,
      ranAt: now,
      trigger: input.trigger,
      status,
      failed: summary.failed,
      warnings: summary.warnings,
      durationMs,
      checks,
      error: error ?? null,
      createdBy: input.trigger === "manual" ? (input.viewer?.user.userId ?? null) : null,
    },
    {
      poolMs: deps.savePoolTimeoutMs ?? SAVE_POOL_TIMEOUT_MS,
      openOwnDb: deps.openOwnDb ?? openOwnServiceDb,
    },
  );

  let alerts: AlertOutcome | null;
  try {
    // Larmen: ett per kontroll som inte gick igenom; inget utskick från en demo.
    alerts = error
      ? null
      : await syncSelfCheckAlerts(saved.db, orgId, checks, { now, notify: !org.is_demo });
    // En schemalagd körning som inte gick att köra ska höras (job:kontroll); en körning som
    // gick stänger larmet. "Kör kontrollen nu" visar sitt fel direkt för den som tryckte.
    if (!org.is_demo && (input.trigger === "schedule" || !error)) {
      await recordJobOutcome(
        { db: saved.db, now },
        { organizationId: orgId, job: "kontroll", error: error ? new Error(error) : null },
      );
    }
  } finally {
    saved.close();
  }

  return {
    id,
    organizationId: orgId,
    status,
    failed: summary.failed,
    warnings: summary.warnings,
    durationMs,
    checks,
    alerts,
    ...(error ? { error } : {}),
  };
}
