/**
 * De långa jobben går fyra minuter efter Awish-synken (20270109000300_cron_tider_efter_awish.sql):
 * två minuter efter synken återanvände pg_net en anslutning som servern stängt, och anropet
 * nådde aldrig appen ("Error in the HTTP2 framing layer").
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { CRON_JOBS } from "@/server/monitoring/cron-monitor";

import { asPostgres, rows } from "./helpers";

class Rollback extends Error {}

const migration = readFileSync(
  fileURLToPath(
    new URL("../../supabase/migrations/20270109000300_cron_tider_efter_awish.sql", import.meta.url),
  ),
  "utf8",
);

/** Minuterna som Awish-synken anropas (*\/5). */
const AWISH_MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);

function minuteOf(schedule: string): number {
  return Number(schedule.split(" ")[0]);
}

describe("pg_cron: de långa jobben går fyra minuter efter Awish-synken", () => {
  it("flyttar kontrollen, bokföringen och veckan, och tål att köras två gånger", async () => {
    const block = /do \$\$[\s\S]*?\n\$\$;/.exec(migration)?.[0];
    expect(block).toBeTruthy();
    await asPostgres(async (tx) => {
      await tx.execute(sql`drop schema if exists cron cascade`);
      await tx.execute(sql`drop schema if exists net cascade`);
      // Lokalt och i CI: inget pg_cron, inget fel.
      await tx.execute(sql.raw(block!));

      await tx.execute(sql`create schema net`);
      await tx.execute(sql`create schema cron`);
      await tx.execute(sql`
        create table cron.job (jobid bigserial primary key, jobname text unique,
                               schedule text not null, command text not null)`);
      await tx.execute(sql`
        create function cron.schedule(job_name text, schedule text, command text)
        returns bigint language plpgsql as $$
        declare v bigint;
        begin
          insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
          on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
          returning jobid into v;
          return v;
        end $$`);
      await tx.execute(sql`
        create function cron.unschedule(job_name text) returns boolean language plpgsql as $$
        begin
          delete from cron.job where jobname = job_name;
          if not found then raise exception 'jobbet % finns inte', job_name; end if;
          return true;
        end $$`);
      await tx.execute(sql`
        insert into cron.job (jobname, schedule, command) values
          ('binderlab-kontroll', '52 3-9 * * *', 'select private.kontroll_cron_tick()'),
          ('binderlab-bokforing', '37 3,5 * * *', 'select private.bokforing_cron_tick()'),
          ('binderlab-vecka', '7 5,6,7 * * 1', 'select private.vecka_cron_tick()'),
          ('binderlab-awish-sync', '*/5 * * * *', 'select private.awish_cron_tick()')`);
      const jobs = () =>
        rows<{ jobname: string; schedule: string; command: string }>(
          tx,
          sql`select jobname, schedule, command from cron.job order by jobname`,
        );
      const expected = [
        {
          jobname: "binderlab-awish-sync",
          schedule: "*/5 * * * *",
          command: "select private.awish_cron_tick()",
        },
        {
          jobname: "binderlab-bokforing",
          schedule: "39 3,5 * * *",
          command: "select private.bokforing_cron_tick()",
        },
        {
          jobname: "binderlab-kontroll",
          schedule: "54 3-9 * * *",
          command: "select private.kontroll_cron_tick()",
        },
        {
          jobname: "binderlab-vecka",
          schedule: "9 5,6,7 * * 1",
          command: "select private.vecka_cron_tick()",
        },
      ];
      await tx.execute(sql.raw(block!));
      expect(await jobs()).toEqual(expected);
      await tx.execute(sql.raw(block!));
      expect(await jobs()).toEqual(expected);

      // Varje långt jobb ligger minst tre minuter efter närmast föregående synkanrop.
      for (const job of expected.filter((j) => j.jobname !== "binderlab-awish-sync")) {
        const minute = minuteOf(job.schedule);
        const since = Math.min(...AWISH_MINUTES.filter((m) => m <= minute).map((m) => minute - m));
        expect(since, job.jobname).toBeGreaterThanOrEqual(3);
      }
      throw new Rollback();
    }).catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  });

  it("Sentry-övervakningen har samma tider som pg_cron", () => {
    expect(CRON_JOBS.kontroll.schedule).toBe("54 3-9 * * *");
    expect(CRON_JOBS.vecka.schedule).toBe("9 5,6,7 * * 1");
  });
});
