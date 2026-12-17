/**
 * Vakten (@/analytics/watch) mot databasen.
 *
 *   loadWatchFor(viewer)     raderna som visas på Hem och Drift (ägare och admin). Räknas
 *                            ur databasen varje gång sidan öppnas, så raden kommer fram även
 *                            när inget schemalagt jobb körs.
 *   syncWatchAlerts(db, …)   samma rader som larm (public.alerts, nyckel `watch:<rad>`):
 *                            skapas när raden finns, stängs när den är borta. Anropas av de
 *                            jobb som går (Awish-synken var femte minut, vakten var 15:e
 *                            minut från GitHub Actions, larmjobbet varje dygn), så ett jobb
 *                            som har stannat larmas av ett annat.
 *
 * Läses som systemroll med organisationen ur en kontrollerad session eller ett systemjobb,
 * aldrig ur indata: vem som nås av larm kräver andras prenumerationer och enheter, som
 * ingen användare får läsa under RLS. Raderna innehåller inga adresser eller namn.
 * Inget här kastar: vakten får aldrig stoppa sidan eller jobbet.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { cache } from "@/server/request-cache";

import {
  AWISH_CRON_MAX_FAILURES,
  AWISH_WATCH_KEYS,
  OLDER_WATCH_KEY,
  SCHEDULED_JOB_NAMES,
  SCHEDULED_JOBS,
  awishFreshnessText,
  awishStatusLines,
  machineAges,
  ordersBannerText,
  scheduledJobKey,
  syncBroken,
  watchLines,
  type AwishPathFacts,
  type AwishPathName,
  type AwishRouteName,
  type AwishStatusLine,
  type AwishWatchFacts,
  type ChannelsWorking,
  type CronAnswer,
  type MachineAge,
  type NayaxChannelFacts,
  type NayaxSourceFacts,
  type ReachMember,
  type ScheduledJobFacts,
  type ScheduledJobName,
  type SyncSourceFacts,
  type VndySourceFacts,
  type WatchFacts,
  type WatchLine,
} from "@/analytics/watch";
import { syncFactsOf, type SyncSourceRow } from "@/analytics/watch/data-status";
import { wallClockIn } from "@/components/shell/period-state";
import { getServiceDb, type Db } from "@/db/client";
import { formatDateTime, formatTime } from "@/lib/format";
import type { Viewer } from "@/server/data/core/loaders";
import { mailCanSend } from "@/server/mail/can-send";
import { pushStatus } from "@/server/notify/push";
import { smsStatus } from "@/server/notify/sms";

import { raiseAndNotify, safely } from "./failures";
import { notifySystemAlert } from "./notify";
import { resolveSystemAlert } from "./system-alerts";

type Env = Readonly<Record<string, string | undefined>>;

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** Vilka kanaler som går att skicka i från den här miljön. */
export async function channelsWorking(env: Env = process.env): Promise<ChannelsWorking> {
  const push = await pushStatus(env).catch(() => ({ configured: false }));
  return { email: mailCanSend(env), push: push.configured, sms: smsStatus(env).configured };
}

/** Ägare och admin med sina kanaler och enheter. Utan sparad rad gäller standarden. */
export async function loadReachMembers(db: Db, orgId: string): Promise<ReachMember[]> {
  const rows = Array.from(
    await db.execute(
      sql`select coalesce(a.active, true) as active,
                 coalesce(a.channels, array['push', 'email']::text[]) as channels,
                 (u.email is not null and u.email <> '') as has_email,
                 (a.phone is not null) as has_phone,
                 (select count(*)::int from public.push_subscriptions p
                   where p.organization_id = m.organization_id and p.user_id = m.user_id
                     and p.disabled_at is null) as devices
          from public.memberships m
          join auth.users u on u.id = m.user_id
          left join public.alert_subscriptions a
            on a.organization_id = m.organization_id and a.user_id = m.user_id
          where m.organization_id = ${orgId}::uuid and m.role in ('owner', 'admin')`,
    ),
  ) as {
    active: boolean;
    channels: string[];
    has_email: boolean;
    has_phone: boolean;
    devices: number;
  }[];
  return rows.map((r) => ({
    active: Boolean(r.active),
    channels: r.channels ?? [],
    hasEmail: Boolean(r.has_email),
    hasPhone: Boolean(r.has_phone),
    devices: Number(r.devices),
  }));
}

/** Awish-källorna som hämtas enligt schema: aktiva, med inloggning och minst en automat. */
export async function loadSyncFacts(db: Db, orgId: string): Promise<SyncSourceFacts[]> {
  const rows = Array.from(
    await db.execute(
      sql`select ds.id::text as id, ds.name, ds.cursor, ds.created_at
          from public.data_sources ds
          where ds.organization_id = ${orgId}::uuid and ds.provider = 'awish_grpc'
            and ds.archived_at is null and ds.status = 'active' and ds.secret_ref is not null
          order by ds.created_at`,
    ),
  ) as SyncSourceRow[];
  return rows.map(syncFactsOf);
}

/**
 * De senaste anropen från pg_cron till jobbet och svaren (private.cron_calls), nyast först.
 * Bara anrop som är äldre än tolv minuter (ett anrop får ta fem minuter, och svaret läses vid
 * nästa tick), och anrop som aldrig gick iväg (adress eller hemlighet saknas: raden har
 * felet direkt, 20270105004100_b4_cron_call_orsak.sql). Tomt utan tabellen eller utan anrop
 * (lokalt och i tester finns inget pg_cron).
 */
export async function loadCronAnswers(db: Db, job: string, limit: number): Promise<CronAnswer[]> {
  return safely(
    "schemats svar",
    async () => {
      const [exists] = Array.from(
        await db.execute(sql`select to_regclass('private.cron_calls') is not null as ok`),
      ) as { ok: boolean }[];
      if (!exists?.ok) return [];
      const found = Array.from(
        await db.execute(
          sql`select called_at, status_code, coalesce(timed_out, false) as timed_out,
                     request_id is not null as sent, error
              from private.cron_calls
              where job = ${job}
                and (called_at < now() - interval '12 minutes'
                     or (request_id is null and error is not null))
              order by called_at desc, id desc limit ${limit}`,
        ),
      ) as {
        called_at: unknown;
        status_code: number | null;
        timed_out: boolean;
        sent: boolean;
        error: string | null;
      }[];
      return found.flatMap((row) => {
        const calledAt = iso(row.called_at);
        if (!calledAt) return [];
        return [
          {
            calledAt,
            statusCode: row.status_code === null ? null : Number(row.status_code),
            timedOut: Boolean(row.timed_out),
            ...(row.sent ? {} : { sent: false }),
            error: row.error ? row.error.slice(0, 200) : null,
          },
        ];
      });
    },
    [],
  );
}

/** Senaste anropet från pg_cron till jobbet och svaret, null utan anrop. */
export async function loadCronAnswer(db: Db, job: string): Promise<CronAnswer | null> {
  return (await loadCronAnswers(db, job, 1))[0] ?? null;
}

/**
 * När varje schemalagt jobb senast gick igenom (@/analytics/watch/jobs), ur
 * private.cron_calls: körningarna som sparats (`<jobb>:run`, src/server/monitoring/cron-runs.ts)
 * och schemats anrop med svaret. Ett svar 2xx utom 202 är en körning som gick igenom; för
 * Awish-synken också 500 (synken körde, men Awish svarade inte: det larmar synkens egen
 * rad). En körning som inte är klar räknas som pågående i en kvart (maxDuration är fem
 * minuter). Jobb utan anrop saknas i listan. Tomt utan tabellen. Kastar inte.
 */
export async function loadScheduledJobFacts(db: Db): Promise<ScheduledJobFacts[]> {
  return safely(
    "de schemalagda jobben",
    async () => {
      const [exists] = Array.from(
        await db.execute(sql`select to_regclass('private.cron_calls') is not null as ok`),
      ) as { ok: boolean }[];
      if (!exists?.ok) return [];
      const jobs = [...SCHEDULED_JOB_NAMES];
      const runs = jobs.map((j) => `${j}:run`);
      const jobList = sql.join(
        jobs.map((j) => sql`${j}`),
        sql`, `,
      );
      const runList = sql.join(
        runs.map((j) => sql`${j}`),
        sql`, `,
      );
      const summary = Array.from(
        await db.execute(
          sql`select split_part(job, ':', 1) as job,
                     greatest(
                       max(answered_at) filter (
                         where job like '%:run' and status_code between 200 and 299),
                       max(called_at) filter (
                         where job not like '%:run'
                           and ((status_code between 200 and 299 and status_code <> 202)
                                or (job = 'awish' and status_code = 500)))
                     ) as last_ok,
                     min(called_at) filter (where job not like '%:run') as first_call
              from private.cron_calls
              where job in (${jobList}) or job in (${runList})
              group by 1`,
        ),
      ) as { job: string; last_ok: unknown; first_call: unknown }[];
      const lastRuns = Array.from(
        await db.execute(
          sql`select distinct on (job) split_part(job, ':', 1) as job, called_at, answered_at,
                     status_code, error
              from private.cron_calls
              where job in (${runList})
                and (answered_at is not null or called_at < now() - interval '15 minutes')
              order by job, called_at desc, id desc`,
        ),
      ) as {
        job: string;
        called_at: unknown;
        answered_at: unknown;
        status_code: number | null;
        error: string | null;
      }[];
      const calls = await Promise.all(jobs.map((j) => loadCronAnswer(db, j)));
      return summary.flatMap((row) => {
        const job = row.job as ScheduledJobName;
        if (!jobs.includes(job)) return [];
        const run = lastRuns.find((r) => r.job === job);
        const startedAt = run ? iso(run.called_at) : null;
        const finishedAt = run ? iso(run.answered_at) : null;
        return [
          {
            job,
            lastSuccessAt: iso(row.last_ok),
            firstCallAt: iso(row.first_call),
            lastRun:
              run && startedAt
                ? {
                    startedAt,
                    finishedAt,
                    ok:
                      finishedAt !== null &&
                      run.status_code !== null &&
                      Number(run.status_code) >= 200 &&
                      Number(run.status_code) < 300,
                    error: run.error,
                  }
                : null,
            lastCall: calls[jobs.indexOf(job)] ?? null,
          },
        ];
      });
    },
    [],
  );
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Den senare av två tider (ISO), null när båda saknas. */
function later(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Vndy-källorna med en sparad token och hur hämtningen går (data_sources.config.vndy, skrivs
 * av src/server/vndy/sync.ts). Pausade och arkiverade källor räknas inte. Inga hemligheter.
 */
export async function loadVndyFacts(db: Db, orgId: string): Promise<VndySourceFacts[]> {
  const found = Array.from(
    await db.execute(
      sql`select ds.id::text as id, ds.created_at, ds.config -> 'vndy' as vndy,
                 (
                   -- Automater vars senaste sändning till Vndy felade: när felen började.
                   select coalesce(jsonb_agg(w.since order by w.since), '[]'::jsonb)
                   from (
                     select min(p.created_at) as since
                     from public.vndy_pushes p
                     join public.machines m
                       on m.organization_id = p.organization_id and m.id = p.machine_id
                      and m.archived_at is null and not m.is_test
                     where p.organization_id = ds.organization_id and p.data_source_id = ds.id
                       and p.status = 'failed'
                       -- Bara automater som fortfarande är kopplade till källan (en
                       -- frånkopplad automat kan inte skickas, larmet skulle aldrig lösas).
                       and exists (
                             select 1 from public.source_machines sm
                             where sm.organization_id = p.organization_id
                               and sm.machine_id = p.machine_id and sm.data_source_id = ds.id)
                       and p.created_at > coalesce((
                             select max(q.created_at) from public.vndy_pushes q
                             where q.organization_id = p.organization_id
                               and q.machine_id = p.machine_id and q.status in ('ok', 'nothing')
                           ), '-infinity'::timestamptz)
                     group by p.machine_id
                   ) w
                 ) as push_pending
          from public.data_sources ds
          where ds.organization_id = ${orgId}::uuid and ds.provider = 'vndy'
            and ds.archived_at is null and ds.status <> 'paused' and ds.secret_ref is not null
          order by ds.created_at`,
    ),
  ) as { id: string; created_at: unknown; vndy: unknown; push_pending: unknown }[];
  return found.map((r) => {
    const v = (r.vndy && typeof r.vndy === "object" ? r.vndy : {}) as Record<string, unknown>;
    const token = (v.token && typeof v.token === "object" ? v.token : {}) as Record<
      string,
      unknown
    >;
    return {
      id: r.id,
      createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
      savedAt: str(token.savedAt),
      lastOkAt: str(v.lastOkAt),
      lastErrorAt: str(v.lastErrorAt),
      lastError: str(v.lastError)?.slice(0, 300) ?? null,
      pushPendingSince: (Array.isArray(r.push_pending)
        ? (r.push_pending as unknown[])
        : []
      ).flatMap((at) => {
        const t = iso(at);
        return t ? [t] : [];
      }),
    };
  });
}

/**
 * Nayax-källorna med en sparad token (Lynx) eller inloggning, och hur hämtningen går
 * (data_sources.config.nayax, skrivs av lynx-sync.ts och login-sync.ts). Pausade och
 * arkiverade källor räknas inte. Inga hemligheter läses.
 */
export async function loadNayaxFacts(db: Db, orgId: string): Promise<NayaxSourceFacts[]> {
  const found = Array.from(
    await db.execute(
      sql`select ds.id::text as id, ds.created_at, ds.secret_ref is not null as has_token,
                 ds.config -> 'nayax' as nayax
          from public.data_sources ds
          where ds.organization_id = ${orgId}::uuid and ds.provider = 'nayax'
            and ds.archived_at is null and ds.status <> 'paused'
          order by ds.created_at`,
    ),
  ) as { id: string; created_at: unknown; has_token: boolean; nayax: unknown }[];
  return found.map((r) => {
    const nayax = (r.nayax && typeof r.nayax === "object" ? r.nayax : {}) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    const channels: NayaxChannelFacts[] = [];
    if (r.has_token) {
      const l = nayax.lynx ?? {};
      channels.push({
        kind: "lynx",
        savedAt: str(nayax.token?.savedAt),
        // En hämtning som tidsgränsen kortade är också ett svar från Nayax.
        lastOkAt: later(str(l.lastOkAt), str(l.lastPartialAt)),
        lastErrorAt: str(l.lastErrorAt),
        lastError: str(l.lastError)?.slice(0, 300) ?? null,
        halted: false,
        haltedReason: null,
        tested: true,
      });
    }
    const login = nayax.login ?? {};
    if (str(login.username)) {
      channels.push({
        kind: "login",
        savedAt: str(login.savedAt),
        lastOkAt: later(str(login.lastOkAt), str(login.lastPartialAt)),
        lastErrorAt: str(login.lastErrorAt),
        lastError: str(login.lastError)?.slice(0, 300) ?? null,
        halted: login.halted === true,
        haltedReason: str(login.haltedReason)?.slice(0, 300) ?? null,
        tested: login.lastSignInOk === true,
      });
    }
    return {
      id: r.id,
      createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
      channels,
    };
  });
}

/**
 * Hälsan per Awish-väg för organisationens aktiva Awish-källor (public.awish_path_health)
 * och påfyllningarna som väntar på Awish. En pausad eller arkiverad källa räknas inte.
 */
export async function loadAwishWatchFacts(db: Db, orgId: string): Promise<AwishWatchFacts> {
  const rows = Array.from(
    await db.execute(
      sql`select h.data_source_id::text as source_id, h.path, h.active_route, h.last_success_at,
                 h.last_success_route, h.last_attempt_at, h.last_error_at, h.last_error_kind,
                 h.last_error_code, h.failing_since, h.breaker_route, h.breaker_open_until,
                 h.fallback_since
          from public.awish_path_health h
          join public.data_sources ds
            on ds.organization_id = h.organization_id and ds.id = h.data_source_id
          where h.organization_id = ${orgId}::uuid and ds.provider = 'awish_grpc'
            and ds.archived_at is null and ds.status = 'active'
          order by h.path, ds.created_at`,
    ),
  ) as Record<string, unknown>[];
  const paths: AwishPathFacts[] = rows.map((r) => ({
    sourceId: String(r.source_id),
    path: r.path as AwishPathName,
    activeRoute: r.active_route as AwishRouteName,
    lastSuccessAt: iso(r.last_success_at),
    lastSuccessRoute: (r.last_success_route as AwishRouteName | null) ?? null,
    lastAttemptAt: iso(r.last_attempt_at),
    lastErrorAt: iso(r.last_error_at),
    lastErrorKind: (r.last_error_kind as string | null) ?? null,
    lastErrorCode: r.last_error_code === null ? null : Number(r.last_error_code),
    failingSince: iso(r.failing_since),
    breakerRoute: (r.breaker_route as AwishRouteName | null) ?? null,
    breakerOpenUntil: iso(r.breaker_open_until),
    fallbackSince: iso(r.fallback_since),
  }));
  // Automater vars senaste sändning till Awish felade (samma regel som Fyll på:
  // public.awish_push_pending), utan arkiverade.
  const [push] = Array.from(
    await db.execute(
      sql`select count(*)::int as pending, min(l.occurred_at) as oldest,
                 coalesce(json_agg(l.occurred_at order by l.occurred_at), '[]'::json) as since
          from (
            select distinct on (a.machine_id) a.machine_id, a.kind, a.occurred_at
            from public.automation_log a
            where a.organization_id = ${orgId}::uuid and a.machine_id is not null
              and a.kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared')
            order by a.machine_id, a.occurred_at desc, a.created_at desc, a.id desc
          ) l
          join public.machines m on m.organization_id = ${orgId}::uuid and m.id = l.machine_id
          where l.kind = 'awish_push_failed' and m.archived_at is null and not m.is_test`,
    ),
  ) as { pending: number; oldest: unknown; since: unknown }[];
  // Påfyllningar som inget skickar till Awish (batch 1 loggar 'awish_push_manual'): senaste per
  // automat det senaste dygnet, utan automater som har fått en lyckad sändning efteråt (också
  // ett nytt försök som gick fram, 'awish_push_cleared').
  const manual = Array.from(
    await db.execute(
      sql`select max(a.occurred_at) as at
          from public.automation_log a
          join public.machines m on m.organization_id = a.organization_id and m.id = a.machine_id
          where a.organization_id = ${orgId}::uuid and a.kind = 'awish_push_manual'
            and a.machine_id is not null and m.archived_at is null and not m.is_test
            and a.occurred_at > now() - interval '2 days'
            and not exists (
              select 1 from public.automation_log p
              where p.organization_id = a.organization_id and p.machine_id = a.machine_id
                and p.kind in ('awish_push', 'awish_push_cleared')
                and p.occurred_at > a.occurred_at)
          group by a.machine_id`,
    ),
  ) as { at: unknown }[];
  // Kopplade automater vars fack inte har lästs på 30 min (en automat kan fela medan de andra
  // läses: då ser vägen frisk ut). Arkiverade och pausade källor räknas inte.
  const linked = Array.from(
    await db.execute(
      sql`select l.awish_synced_at as read_at, k.created_at as linked_at
          from (
            select distinct on (sm.machine_id) sm.machine_id, sm.created_at
            from public.source_machines sm
            join public.data_sources ds
              on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
            where sm.organization_id = ${orgId}::uuid and sm.machine_id is not null
              and ds.provider = 'awish_grpc' and ds.archived_at is null and ds.status = 'active'
              and sm.external_id ~ '^[0-9]{1,30}$'
            order by sm.machine_id, sm.created_at
          ) k
          join public.machines m on m.organization_id = ${orgId}::uuid and m.id = k.machine_id
          left join public.stock_locations l
            on l.organization_id = ${orgId}::uuid and l.machine_id = k.machine_id
           and l.kind = 'machine' and l.archived_at is null
          where m.archived_at is null and not m.is_test`,
    ),
  ) as { read_at: unknown; linked_at: unknown }[];
  return {
    paths,
    push: {
      pendingMachines: Number(push?.pending ?? 0),
      oldestAt: iso(push?.oldest ?? null),
      pendingSince: (Array.isArray(push?.since) ? (push.since as unknown[]) : []).flatMap((v) => {
        const t = iso(v);
        return t ? [t] : [];
      }),
    },
    manualAt: manual.flatMap((r) => {
      const t = iso(r.at);
      return t ? [t] : [];
    }),
    linkedStock: linked.flatMap((r) => {
      const linkedAt = iso(r.linked_at);
      return linkedAt ? [{ readAt: iso(r.read_at), linkedAt }] : [];
    }),
  };
}

/** Allt vakten behöver om organisationen. `null` = finns inte, är arkiverad eller en demo. */
export async function loadWatchFacts(
  db: Db,
  orgId: string,
  env: Env = process.env,
): Promise<{ facts: WatchFacts; timeZone: string } | null> {
  const [org] = Array.from(
    await db.execute(
      sql`select o.timezone, o.is_demo, o.created_at,
                 (select max(r.ran_at) from public.self_check_runs r
                   where r.organization_id = o.id and r.trigger = 'schedule') as check_at,
                 (select max(r.ran_at) from public.alert_runs r
                   where r.organization_id = o.id and r.status = 'ok') as alert_at
          from public.organizations o
          where o.id = ${orgId}::uuid and o.archived_at is null`,
    ),
  ) as {
    timezone: string;
    is_demo: boolean;
    created_at: unknown;
    check_at: unknown;
    alert_at: unknown;
  }[];
  // En demo skickar aldrig något och körs inte av larmjobbet: där finns inget att vakta.
  if (!org || org.is_demo) return null;
  const createdAt = iso(org.created_at) ?? new Date(0).toISOString();
  const [members, works, sync, lastCall, awish, nayax, awishCron, vndy, jobs] = await Promise.all([
    loadReachMembers(db, orgId),
    channelsWorking(env),
    loadSyncFacts(db, orgId),
    loadCronAnswer(db, "kontroll"),
    // Ett fel i hälsan stoppar inte resten av vakten.
    safely("Awish-hälsan", () => loadAwishWatchFacts(db, orgId), null),
    safely("Nayax-hämtningen", () => loadNayaxFacts(db, orgId), []),
    // Schemat är gemensamt: bara en organisation med en Awish-källa har något att sakna.
    loadCronAnswers(db, "awish", AWISH_CRON_MAX_FAILURES),
    safely("Vndy-hämtningen", () => loadVndyFacts(db, orgId), []),
    loadScheduledJobFacts(db),
  ]);
  return {
    timeZone: org.timezone,
    facts: {
      reach: { members, works },
      selfCheck: {
        lastScheduledAt: iso(org.check_at),
        organizationCreatedAt: createdAt,
        lastCall,
      },
      sync,
      alertRun: { lastRunAt: iso(org.alert_at), organizationCreatedAt: createdAt },
      awish,
      nayax,
      vndy,
      awishCron: sync.length > 0 ? awishCron : [],
      // Awish-synken saknas bara för en organisation med en Awish-källa (som schemat ovan).
      jobs: jobs.filter((j) => j.job !== "awish" || sync.length > 0),
    },
  };
}

function whenIn(timeZone: string, now: Date) {
  return (at: string) =>
    formatDateTime(wallClockIn(new Date(at), timeZone), { now: wallClockIn(now, timeZone) });
}

/** Raderna för organisationen just nu. */
export async function watchFor(
  db: Db,
  orgId: string,
  now: Date = new Date(),
  env: Env = process.env,
): Promise<WatchLine[]> {
  const loaded = await loadWatchFacts(db, orgId, env);
  if (!loaded) return [];
  return watchLines(loaded.facts, now, whenIn(loaded.timeZone, now));
}

/**
 * Raderna som den inloggade ser på Hem och Drift. Bara ägare och admin (det är de som kan
 * göra något åt det). Ett fel ger inga rader och skrivs i serverloggen.
 */
export async function loadWatchFor(viewer: Viewer, now: Date = new Date()): Promise<WatchLine[]> {
  const role = viewer.organization.role;
  if (role !== "owner" && role !== "admin") return [];
  return safely("vakten", () => watchFor(getServiceDb(), viewer.organization.id, now), []);
}

/** Datans ålder per kopplad automat (senast sedd i en hämtning från Awish). */
export async function loadMachineAges(
  db: Db,
  orgId: string,
  now: Date = new Date(),
): Promise<MachineAge[]> {
  const rows = Array.from(
    await db.execute(
      sql`select m.id::text as id, coalesce(nullif(m.code, ''), m.name) as label,
                 max(sm.awish_seen_at) as seen_at
          from public.source_machines sm
          join public.data_sources ds
            on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
          join public.machines m
            on m.organization_id = sm.organization_id and m.id = sm.machine_id
          where sm.organization_id = ${orgId}::uuid and ds.provider = 'awish_grpc'
            and ds.archived_at is null and ds.status = 'active'
            and m.archived_at is null and not m.is_test
          group by m.id, m.code, m.name
          order by coalesce(nullif(m.code, ''), m.name)`,
    ),
  ) as { id: string; label: string; seen_at: unknown }[];
  return machineAges(
    rows.map((r) => ({ machineId: r.id, label: r.label, seenAt: iso(r.seen_at) })),
    now,
  );
}

const WATCH_RULE =
  "Vakten: larmar när ett schemalagt jobb inte har körts eller gått igenom i tid, när hämtningen från Awish eller Nayax står still, när varken Open API eller webbpanelen fungerar på en väg, när påfyllningar inte når Awish, eller när ingen nås av larmen. Stängs när det fungerar igen.";

/** Nycklarna vakten kan larma med (utom per källa, som har källans id i nyckeln). */
const FIXED_KEYS = [
  "larm-nar-ingen",
  "kontroll",
  "larmjobb",
  "schema:awish",
  ...SCHEDULED_JOB_NAMES.map(scheduledJobKey),
  ...AWISH_WATCH_KEYS,
] as const;

/** Vägarna i public.awish_path_health som har en larmtid (alerted_at). */
const AWISH_HEALTH_KEYS: ReadonlySet<string> = new Set([
  "awish:stock",
  "awish:machines",
  "awish:push",
]);

/** Beskedet när en Awish-väg fungerar igen (en push, se resolveWithRecovery). */
const RECOVERY_TITLE: Readonly<Record<string, string>> = {
  "awish:stock": "Lagret läses från Awish igen",
  "awish:machines": "Automaternas status kommer från Awish igen",
  "awish:push": "Alla påfyllningar har nått Awish",
  "awish:push-stopped": "Alla påfyllningar har nått Awish",
  "schema:awish": "Schemat hämtar från Awish igen",
};

/**
 * Raderna som säger samma sak med olika ord (påfyllningar som väntar kortare eller längre än
 * ett dygn): stängs den ena medan den andra är öppen har inget löst sig, så inget besked.
 */
const SIBLINGS: Readonly<Record<string, string>> = {
  "awish:push": "awish:push-stopped",
  "awish:push-stopped": "awish:push",
  // Jobbets rad och den äldre raden för samma jobb (kontrollen, schemat för Awish).
  ...Object.fromEntries(
    SCHEDULED_JOB_NAMES.flatMap((job) => {
      const older = OLDER_WATCH_KEY[job];
      return older
        ? [
            [scheduledJobKey(job), older],
            [older, scheduledJobKey(job)],
          ]
        : [];
    }),
  ),
};

function recoveryTitle(key: string): string | null {
  if (key.startsWith("synk:")) return "Försäljningen hämtas från Awish igen";
  if (key.startsWith("nayax:")) return "Köpen hämtas från Nayax igen";
  if (key.startsWith("vndy:push:")) return "Alla påfyllningar har nått Vndy";
  if (key.startsWith("vndy:")) return "Köpen hämtas från Vndy igen";
  const job = scheduledJobOf(key);
  if (job) return `${SCHEDULED_JOBS[job].label} går igenom igen`;
  return RECOVERY_TITLE[key] ?? null;
}

/** Jobbet för en nyckel `jobb:<jobb>`, annars null. */
function scheduledJobOf(key: string): ScheduledJobName | null {
  if (!key.startsWith("jobb:")) return null;
  const job = key.slice("jobb:".length);
  return (SCHEDULED_JOB_NAMES as string[]).includes(job) ? (job as ScheduledJobName) : null;
}

function recoveryLink(key: string): string {
  const job = scheduledJobOf(key);
  if (job) return SCHEDULED_JOBS[job].href;
  if (key.startsWith("nayax:")) return "/datakallor#nayax";
  if (key.startsWith("vndy:")) return "/datakallor#vndy";
  if (key.startsWith("awish:push")) return "/fyll-pa";
  if (key === "schema:awish") return "/drift";
  return "/datakallor#awish-halsa";
}

/**
 * Stänger larmet och skickar EN push om att det fungerar igen, till ägare och admin, om
 * larmet hade aviserats (samma regel som larmjobbet: inget "löst" om inget sades). Bara för
 * Awish-, Nayax- och schemaraderna; de andra stängs tyst som förut. `quiet` stänger utan
 * besked. Ger antalet stängda.
 */
async function resolveWithRecovery(
  db: Db,
  orgId: string,
  key: string,
  now: Date,
  quiet = false,
): Promise<number> {
  const title = quiet ? null : recoveryTitle(key);
  if (!title) {
    const n = await resolveSystemAlert(db, orgId, `watch:${key}`, now);
    if (AWISH_HEALTH_KEYS.has(key)) await markAwishAlerted(db, orgId, key, null);
    return n;
  }
  const closed = Array.from(
    await db.execute(
      sql`update public.alerts
          set status = 'closed', closed_at = ${now.toISOString()}::timestamptz
          where organization_id = ${orgId}::uuid and incident_key = ${`watch:${key}`}
            and alert_group = 'system' and status = 'open'
          returning id::text as id, notify_count, severity::text as severity`,
    ),
  ) as { id: string; notify_count: number; severity: "critical" | "warning" | "info" }[];
  for (const c of closed) {
    if (Number(c.notify_count) === 0) continue;
    await safely(
      "push om att Awish fungerar igen",
      () =>
        notifySystemAlert(
          db,
          c.id,
          {
            organizationId: orgId,
            kind: "job_failed",
            key: `watch:${key}`,
            // Samma allvar som larmet: den som fick larmet får också beskedet.
            severity: c.severity,
            title,
            detail: key.startsWith("awish:push")
              ? "Påfyllningarna är skickade till Awish."
              : scheduledJobOf(key)
                ? "Det schemalagda jobbet har gått igenom igen."
                : "Det fungerar igen. Binderlab har hämtat det som saknades.",
            rule: WATCH_RULE,
            link: recoveryLink(key),
            now,
          },
          { reason: "resolved", roles: ["owner", "admin"] },
        ),
      0,
    );
  }
  if (AWISH_HEALTH_KEYS.has(key)) await markAwishAlerted(db, orgId, key, null);
  return closed.length;
}

/** alerted_at på hälsoraderna för vägen (null när larmet har stängts). Kastar inte. */
async function markAwishAlerted(
  db: Db,
  orgId: string,
  key: string,
  at: Date | null,
): Promise<void> {
  const path = key.slice("awish:".length);
  await safely(
    "Awish-hälsans larmtid",
    async () => {
      await db.execute(
        sql`update public.awish_path_health
            set alerted_at = ${at ? at.toISOString() : null}::timestamptz
            where organization_id = ${orgId}::uuid and path = ${path}
              and alerted_at is distinct from ${at ? at.toISOString() : null}::timestamptz
              and (${at === null}::boolean or alerted_at is null)`,
      );
    },
    undefined,
  );
}

export interface WatchAlertOutcome {
  readonly raised: number;
  readonly resolved: number;
}

/**
 * Larmar för raderna som finns och stänger larmen för dem som är borta. `only` begränsar
 * till vissa rader (Awish-synken larmar inte om sig själv när den just har gått bra, men
 * den larmar om kontrollen och larmjobbet). Kastar inte.
 */
export async function syncWatchAlerts(
  db: Db,
  orgId: string,
  now: Date = new Date(),
  env: Env = process.env,
): Promise<WatchAlertOutcome> {
  return safely(
    "vaktens larm",
    async () => {
      const loaded = await loadWatchFacts(db, orgId, env);
      if (!loaded) return { raised: 0, resolved: 0 };
      const lines = watchLines(loaded.facts, now, whenIn(loaded.timeZone, now));
      const open = new Set(lines.map((l) => l.key));
      let raised = 0;
      let resolved = 0;
      for (const line of lines) {
        if (AWISH_HEALTH_KEYS.has(line.key)) await markAwishAlerted(db, orgId, line.key, now);
        await raiseAndNotify(db, {
          organizationId: orgId,
          kind: "job_failed",
          key: `watch:${line.key}`,
          severity: line.level,
          title: line.title,
          detail: line.detail,
          rule: WATCH_RULE,
          link: line.href,
          now,
        });
        raised += 1;
      }
      const keys = new Set<string>([
        ...FIXED_KEYS,
        ...loaded.facts.sync.map((s) => `synk:${s.id}`),
        // Också Nayax-källor som har arkiverats, pausats eller fått token borttagen.
        ...(await openNayaxKeys(db, orgId)),
        ...(await openWatchKeys(db, orgId, "vndy")),
      ]);
      // Det som inte längre vaktas (Nayax-källan arkiverad, pausad eller utan token och
      // inloggning; ingen Awish-källa kvar för schemat) har inte börjat fungera: stängs utan
      // besked.
      const watchedNayax = new Set(
        (loaded.facts.nayax ?? []).filter((n) => n.channels.length > 0).map((n) => `nayax:${n.id}`),
      );
      const watchedVndy = new Set(
        (loaded.facts.vndy ?? []).flatMap((v) => [`vndy:${v.id}`, `vndy:push:${v.id}`]),
      );
      const unwatched = (key: string) =>
        (key.startsWith("nayax:") && !watchedNayax.has(key)) ||
        (key.startsWith("vndy:") && !watchedVndy.has(key)) ||
        ((key === "schema:awish" || key === scheduledJobKey("awish")) &&
          loaded.facts.sync.length === 0);
      for (const key of keys) {
        if (open.has(key)) continue;
        const sibling = SIBLINGS[key];
        resolved += await resolveWithRecovery(
          db,
          orgId,
          key,
          now,
          (sibling !== undefined && open.has(sibling)) || unwatched(key),
        );
      }
      return { raised, resolved };
    },
    { raised: 0, resolved: 0 },
  );
}

/** Öppna larm från vakten med ett prefix (`vndy:<källa>`). */
async function openWatchKeys(db: Db, orgId: string, prefix: "vndy"): Promise<string[]> {
  const found = Array.from(
    await db.execute(
      sql`select incident_key from public.alerts
          where organization_id = ${orgId}::uuid and alert_group = 'system' and status = 'open'
            and incident_key like ${`watch:${prefix}:%`}`,
    ),
  ) as { incident_key: string }[];
  return found.map((r) => r.incident_key.slice("watch:".length));
}

/** Öppna Nayax-larm från vakten (`nayax:<källa>`). */
async function openNayaxKeys(db: Db, orgId: string): Promise<string[]> {
  const found = Array.from(
    await db.execute(
      sql`select incident_key from public.alerts
          where organization_id = ${orgId}::uuid and alert_group = 'system' and status = 'open'
            and incident_key like 'watch:nayax:%'`,
    ),
  ) as { incident_key: string }[];
  return found.map((r) => r.incident_key.slice("watch:".length));
}

/** Vakten för alla organisationer som inte är arkiverade eller demos. Kastar inte. */
export async function syncWatchAlertsForAll(
  db: Db,
  now: Date = new Date(),
  env: Env = process.env,
): Promise<WatchAlertOutcome> {
  const orgs = await safely(
    "vaktens organisationer",
    async () =>
      Array.from(
        await db.execute(
          sql`select id::text as id from public.organizations
              where archived_at is null and is_demo = false order by created_at`,
        ),
      ) as { id: string }[],
    [],
  );
  let raised = 0;
  let resolved = 0;
  for (const o of orgs) {
    const r = await syncWatchAlerts(db, o.id, now, env);
    raised += r.raised;
    resolved += r.resolved;
  }
  return { raised, resolved };
}

// ---------------------------------------------------------------------------
// Hem och Drift: hur färsk datan från Awish är, och reservvägen
// ---------------------------------------------------------------------------

export interface AwishFreshness {
  /** "Försäljning 14:52 · Lager 14:50 (via webbpanelen)", null utan Awish-källa. */
  readonly text: string | null;
  /** Försäljningen har inte hämtats på 30 min (bannern på Hem), annars null. */
  readonly banner: string | null;
  /** Vägar där reservvägen fungerar just nu (ingen push, bara en rad). */
  readonly status: readonly AwishStatusLine[];
  /**
   * När lagret i automaterna senast lästes från Awish (ISO; den automat som lästes längst
   * sedan), för "Awish läst 14:50" på Lager och Automater. null utan Awish-automater.
   */
  readonly stockAt?: string | null;
}

/** "14:52" i dag, annars datum och tid (organisationens tidszon). */
function clockIn(timeZone: string, now: Date) {
  return (at: string) => {
    const a = wallClockIn(new Date(at), timeZone);
    const n = wallClockIn(now, timeZone);
    return a.toDateString() === n.toDateString() ? formatTime(a) : formatDateTime(a, { now: n });
  };
}

/** Färskheten för organisationen (systemrollen; organisationen ur sessionen). */
export async function awishFreshnessFor(
  db: Db,
  orgId: string,
  now: Date = new Date(),
): Promise<AwishFreshness> {
  const [org] = Array.from(
    await db.execute(
      sql`select o.timezone, o.is_demo,
                 -- Den automat som lästes längst sedan bestämmer: en automat som inte
                 -- läses får inte gömmas bakom de färska.
                 (select min(l.awish_synced_at) from public.stock_locations l
                   join public.machines m
                     on m.organization_id = l.organization_id and m.id = l.machine_id
                   where l.organization_id = o.id and l.machine_id is not null
                     and l.archived_at is null and m.archived_at is null and not m.is_test
                     and exists (
                       select 1 from public.source_machines sm
                       join public.data_sources ds
                         on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
                       where sm.organization_id = o.id and sm.machine_id = l.machine_id
                         and ds.provider = 'awish_grpc' and ds.archived_at is null)) as stock_at
          from public.organizations o where o.id = ${orgId}::uuid`,
    ),
  ) as { timezone: string; is_demo: boolean | null; stock_at: unknown }[];
  if (!org) return { text: null, banner: null, status: [] };
  // En demo hämtar aldrig från Awish (avstängt): ingen varning om gammal data.
  if (org.is_demo === true) return { text: null, banner: null, status: [] };
  const [sync, awish] = await Promise.all([
    loadSyncFacts(db, orgId),
    loadAwishWatchFacts(db, orgId),
  ]);
  if (sync.length === 0) return { text: null, banner: null, status: [] };
  const clock = clockIn(org.timezone, now);
  // Den källa som släpar mest bestämmer (oftast finns bara en).
  const ordersAt = sync.reduce<string | null>(
    (oldest, s) =>
      s.lastSuccessAt === null
        ? oldest
        : oldest === null || s.lastSuccessAt < oldest
          ? s.lastSuccessAt
          : oldest,
    null,
  );
  const stockRows = awish.paths.filter((p) => p.path === "stock");
  const stockHealthAt = stockRows.reduce<string | null>(
    (best, p) => (p.lastSuccessAt && (!best || p.lastSuccessAt > best) ? p.lastSuccessAt : best),
    null,
  );
  const stockAt = iso(org.stock_at) ?? stockHealthAt;
  const stockVia = stockRows.some((p) => p.activeRoute === "webbpanelen")
    ? "webbpanelen"
    : (stockRows[0]?.activeRoute ?? null);
  const broken = sync.find((s) => syncBroken(s, now));
  return {
    text: awishFreshnessText({ ordersAt, stockAt, stockVia }, clock),
    banner: broken ? ordersBannerText(broken.lastSuccessAt, clock) : null,
    status: awishStatusLines(awish, clock),
    stockAt,
  };
}

/**
 * Färskheten för den inloggade. Bannern och reservvägen bara för ägare och admin (de kan
 * göra något åt det). Ett fel ger null och skrivs i serverloggen.
 */
export async function loadAwishFreshnessFor(
  viewer: Viewer,
  now?: Date,
): Promise<AwishFreshness | null> {
  const role = viewer.organization.role;
  const operator = role === "owner" || role === "admin";
  // En gång per sidvisning (Hem läser den både för Live och bannern).
  if (now === undefined) return freshnessOnce(viewer.organization.id, operator);
  return loadFreshness(viewer.organization.id, operator, now);
}

function loadFreshness(
  orgId: string,
  operator: boolean,
  now: Date,
): Promise<AwishFreshness | null> {
  return safely(
    "Awish-färskheten",
    async () => {
      const f = await awishFreshnessFor(getServiceDb(), orgId, now);
      return operator ? f : { ...f, banner: null, status: [] };
    },
    null,
  );
}

const freshnessOnce = cache((orgId: string, operator: boolean) =>
  loadFreshness(orgId, operator, new Date()),
);
