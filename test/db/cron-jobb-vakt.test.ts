/**
 * De långa schemalagda jobben svarar 202 och kör efter svaret, och vakten larmar när ett jobb
 * inte går igenom (src/server/monitoring/cron-runs.ts, src/analytics/watch/jobs.ts):
 *
 * - En körning sparas i private.cron_calls som `<jobb>:run` (start, klar, 200/500, felet),
 *   utan att störa schemats egna rader (cron_collect, loadCronAnswers).
 * - Ett dagligt jobb utan lyckad körning på 48 timmar larmar (watch:jobb:<jobb>); ett 202
 *   från schemat räknas inte som en körning. Larmet stängs när jobbet går igenom igen.
 * - Veckojobbet larmar först efter åtta dygn. Awish-synken bara för en organisation med en
 *   Awish-källa.
 * - En orsak ger ett larm: medan schemats äldre rad för Awish (eller kontrollens) visas,
 *   visas inte jobbets rad.
 */

import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {} }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_noStore: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));
vi.mock("next/server", () => ({ after: () => {} }));

import type { Db } from "@/db/client";
import { runRecorded } from "@/server/monitoring/cron-runs";
import { loadCronAnswer, syncWatchAlerts, watchFor } from "@/server/monitoring/watch";

import { asPostgres, createOrg, createUser, rows, uniqueSuffix } from "./helpers";

class Rollback extends Error {}

// Vakten räknar med en e-post som fungerar, så att bara jobbens rader är i fokus.
const ENV = { MAIL_PROVIDER: "outbox" } as const;

async function inRollback(fn: (tx: Db) => Promise<void>): Promise<void> {
  await asPostgres(async (tx) => {
    await fn(tx as never);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
}

async function newOrg(): Promise<string> {
  const owner = await createUser(`cron-jobb-${uniqueSuffix()}@test.binderlab.se`);
  return createOrg(owner, `Exempelbutiken ${uniqueSuffix()}`);
}

async function openAlerts(tx: Db, org: string) {
  return rows<{ incident_key: string; title: string; severity: string }>(
    tx,
    sql`select incident_key, title, severity::text from public.alerts
        where organization_id = ${org}::uuid and status = 'open'
          and incident_key like 'watch:jobb:%'
        order by incident_key`,
  );
}

/** Schemats anrop som klipptes (som i produktionen): ett per dygn i `days` dygn. */
async function cutCalls(tx: Db, job: string, days: number) {
  await tx.execute(
    sql`insert into private.cron_calls (job, request_id, called_at, answered_at, timed_out, error)
        select ${job}, 1000 + g, now() - make_interval(days => g),
               now() - make_interval(days => g) + interval '3 minutes', false,
               'Error in the HTTP2 framing layer'
        from generate_series(1, ${days}) g`,
  );
}

describe("körningen sparas i private.cron_calls", () => {
  it("lyckad och misslyckad körning, utan att röra schemats egna rader", async () => {
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls`);
      await runRecorded(
        "bokforing",
        async () => ({ status: 200, body: { ok: true } }),
        () => tx,
      );
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await runRecorded(
        "ai",
        async () => {
          throw new Error("Nyckeln till AI-tjänsten är ogiltig");
        },
        () => tx,
      );
      spy.mockRestore();
      const saved = await rows<{
        job: string;
        request_id: number | null;
        done: boolean;
        status_code: number;
        error: string | null;
      }>(
        tx,
        sql`select job, request_id, answered_at is not null as done, status_code, error
            from private.cron_calls order by id`,
      );
      expect(saved).toEqual([
        { job: "bokforing:run", request_id: null, done: true, status_code: 200, error: null },
        {
          job: "ai:run",
          request_id: null,
          done: true,
          status_code: 500,
          error: "Nyckeln till AI-tjänsten är ogiltig",
        },
      ]);
      // cron_collect läser bara anrop med pg_net:s id, och vaktens svar per jobb bara jobbets
      // exakta namn.
      const collected = await rows<{ n: number }>(tx, sql`select private.cron_collect() as n`);
      expect(Number(collected[0]!.n)).toBe(0);
      expect(await loadCronAnswer(tx, "ai")).toBeNull();
    });
  });
});

describe("vakten för de schemalagda jobben", () => {
  it("bokföringen och AI: larmar efter 48 timmar utan lyckad körning och stängs när den går", async () => {
    const org = await newOrg();
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls`);
      await cutCalls(tx, "bokforing", 14);
      // AI svarade 500 varje dag (nyckeln ogiltig).
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out, error)
            select 'ai', 2000 + g, now() - make_interval(days => g),
                   now() - make_interval(days => g) + interval '2 minutes', 500, false, '{"ok":false}'
            from generate_series(1, 10) g`,
      );
      // Veckosammanfattningen svarade 202 (jobbet efter svaret): ingen körning sparad, men
      // bara i tre dygn: inget larm än.
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out)
            values ('vecka', 3001, now() - interval '3 days', now() - interval '3 days', 202, false)`,
      );
      const now = new Date();
      const lines = await watchFor(tx, org, now, ENV);
      const bok = lines.find((l) => l.key === "jobb:bokforing");
      expect(bok?.title.startsWith("Bokföringen har inte gått igenom sedan ")).toBe(true);
      expect(bok?.detail).toContain("men fick inget svar.");
      expect(lines.find((l) => l.key === "jobb:ai")?.detail).toContain("fel 500");
      expect(lines.map((l) => l.key)).not.toContain("jobb:vecka");

      await syncWatchAlerts(tx, org, now, ENV);
      expect((await openAlerts(tx, org)).map((a) => [a.incident_key, a.severity])).toEqual([
        ["watch:jobb:ai", "critical"],
        ["watch:jobb:bokforing", "critical"],
      ]);

      // Bokföringen går igenom (efter svaret): larmet stängs. AI misslyckas fortfarande.
      await runRecorded(
        "bokforing",
        async () => ({ status: 200, body: { ok: true } }),
        () => tx,
      );
      await runRecorded(
        "ai",
        async () => ({ status: 500, body: { ok: false } }),
        () => tx,
      );
      await syncWatchAlerts(tx, org, new Date(), ENV);
      const open = await openAlerts(tx, org);
      expect(open.map((a) => a.incident_key)).toEqual(["watch:jobb:ai"]);
      const ai = (await watchFor(tx, org, new Date(), ENV)).find((l) => l.key === "jobb:ai");
      expect(ai?.detail).toContain("misslyckades:");
    });
  });

  it("ett svar 200 från schemat (före 202) räknas som en körning; veckojobbet efter åtta dygn", async () => {
    const org = await newOrg();
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls`);
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out)
            values ('kontroll', 4001, now() - interval '20 hours', now() - interval '19 hours', 200, false),
                   ('kontroll', 4002, now() - interval '20 days', now() - interval '20 days', 200, false),
                   ('vecka', 4003, now() - interval '20 days', now() - interval '20 days', 200, false)`,
      );
      await cutCalls(tx, "vecka", 7);
      const now = new Date();
      const keys = (await watchFor(tx, org, now, ENV)).map((l) => l.key);
      expect(keys).not.toContain("jobb:kontroll");
      expect(keys).toContain("jobb:vecka");
      // Sju dygn efter det lyckade svaret är veckojobbet i tid.
      const early = new Date(Date.now() - 13 * 86_400_000);
      expect((await watchFor(tx, org, early, ENV)).map((l) => l.key)).not.toContain("jobb:vecka");
    });
  });

  it("Awish-synken larmar bara för en organisation med en Awish-källa", async () => {
    const org = await newOrg();
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls`);
      // Schemat anropade, och anropen togs emot (202), men synken gick aldrig igenom.
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out)
            select 'awish', 5000 + g, now() - make_interval(hours => g * 2),
                   now() - make_interval(hours => g * 2), 202, false
            from generate_series(1, 3) g`,
      );
      expect((await watchFor(tx, org, new Date(), ENV)).map((l) => l.key)).not.toContain(
        "jobb:awish",
      );
      await tx.execute(
        sql`insert into public.data_sources
              (organization_id, provider, name, source_timezone, status, secret_ref)
            values (${org}::uuid, 'awish_grpc', 'Awish', 'Asia/Shanghai', 'active', ${`${org}/awish:test`})`,
      );
      expect((await watchFor(tx, org, new Date(), ENV)).map((l) => l.key)).toContain("jobb:awish");
    });
  });

  it("en orsak ger ett larm: schemats rad för Awish ersätter jobbets, som stängs utan besked", async () => {
    const org = await newOrg();
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls`);
      await tx.execute(
        sql`insert into public.data_sources
              (organization_id, provider, name, source_timezone, status, secret_ref)
            values (${org}::uuid, 'awish_grpc', 'Awish', 'Asia/Shanghai', 'active', ${`${org}/awish:test`})`,
      );
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out)
            select 'awish', 6000 + g, now() - make_interval(hours => g * 2),
                   now() - make_interval(hours => g * 2), 202, false
            from generate_series(1, 3) g`,
      );
      await syncWatchAlerts(tx, org, new Date(), ENV);
      expect((await openAlerts(tx, org)).map((a) => a.incident_key)).toEqual(["watch:jobb:awish"]);

      // Nu klipps de senaste anropen också: schemats äldre rad larmar, och jobbets rad (samma
      // orsak) visas inte längre. Jobbets larm stängs, men Awish fungerar inte igen.
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, timed_out, error)
            select 'awish', 7000 + g, now() - make_interval(mins => 10 + g * 10),
                   now() - make_interval(mins => 10 + g * 10) + interval '3 minutes', false,
                   'Error in the HTTP2 framing layer'
            from generate_series(1, 3) g`,
      );
      const keys = (await watchFor(tx, org, new Date(), ENV)).map((l) => l.key);
      expect(keys).toContain("schema:awish");
      expect(keys).not.toContain("jobb:awish");
      await syncWatchAlerts(tx, org, new Date(), ENV);
      const open = await rows<{ incident_key: string }>(
        tx,
        sql`select incident_key from public.alerts
            where organization_id = ${org}::uuid and status = 'open'
              and incident_key in ('watch:jobb:awish', 'watch:schema:awish')`,
      );
      expect(open.map((a) => a.incident_key)).toEqual(["watch:schema:awish"]);
    });
  });
});
