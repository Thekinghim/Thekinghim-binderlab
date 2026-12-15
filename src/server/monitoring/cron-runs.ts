/**
 * Långa schemalagda jobb körs efter svaret, och utfallet sparas.
 *
 * pg_cron anropar jobben genom pg_net (private.cron_call). Anropen till bokföringen,
 * kontrollen, veckosammanfattningen och AI-rådgivaren klipptes efter ungefär tre minuter
 * ("Error in the HTTP2 framing layer") medan jobbet fortfarande körde: schemat fick aldrig
 * något svar, och pg_cron visade ändå "succeeded". Därför svarar de här routerna 202 direkt
 * när anropet är behörigt och gör jobbet i `after` (next/server), som Vercel låter köra
 * klart inom routens maxDuration efter att svaret har skickats.
 *
 * Eftersom svaret (202) inte längre säger något om jobbet sparas varje riktig körning som
 * en egen rad i private.cron_calls med jobbet `<jobb>:run`: called_at = start,
 * answered_at = klar (null = blev aldrig klar, t.ex. dödad vid maxDuration), status_code
 * 200 eller 500 och felet. request_id är null, så private.cron_collect rör inte raden, och
 * vakten (loadCronAnswers) läser bara jobbets exakta namn. Vakten
 * (@/analytics/watch/jobs) larmar när ett jobb inte har gått igenom på för länge.
 *
 * `?vanta=1` kör jobbet medan anropet väntar och svarar med utfallet, som förut (för
 * e2e-testerna och för den som kör ett jobb för hand). Kastar aldrig för fel i loggningen.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { after } from "next/server";

import { getServiceDb, type Db } from "@/db/client";

import { safely } from "./failures";
import { errorText } from "./system-alerts";

/** Jobben som körs efter svaret (namnet är jobbets namn i private.cron_calls). */
export type DeferredCronJob = "ai" | "bokforing" | "kontroll" | "vecka";

/** Jobbets namn för körningarna i private.cron_calls. */
export function cronRunJob(job: string): string {
  return `${job}:run`;
}

/** Vad jobbet gav: svaret som det skulle ha skickats, och om körningen gick igenom. */
export interface CronWorkResult {
  readonly status: number;
  readonly body: unknown;
}

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Sparar att körningen startade. Ger radens id, null när det inte gick. Kastar inte. */
export async function startCronRun(db: Db, job: string, at: Date): Promise<number | null> {
  return safely(
    "jobbets körning (start)",
    async () => {
      const [row] = Array.from(
        await db.execute(
          sql`insert into private.cron_calls (job, request_id, called_at)
              values (${cronRunJob(job)}, null, ${at.toISOString()}::timestamptz)
              returning id`,
        ),
      ) as { id: number | string }[];
      return row ? Number(row.id) : null;
    },
    null,
  );
}

/**
 * Sparar hur körningen gick (200 eller 500 och felet). Utan rad från starten sparas en ny.
 * Kastar inte.
 */
export async function finishCronRun(
  db: Db,
  job: string,
  id: number | null,
  startedAt: Date,
  ok: boolean,
  error: string | null,
  at: Date = new Date(),
): Promise<void> {
  const status = ok ? 200 : 500;
  const reason = error ? error.slice(0, 500) : null;
  await safely(
    "jobbets körning (klar)",
    async () => {
      if (id !== null) {
        const updated = Array.from(
          await db.execute(
            sql`update private.cron_calls
                set answered_at = ${at.toISOString()}::timestamptz, status_code = ${status},
                    timed_out = false, error = ${reason}
                where id = ${id} and job = ${cronRunJob(job)}
                returning id`,
          ),
        );
        if (updated.length > 0) return;
      }
      await db.execute(
        sql`insert into private.cron_calls
              (job, request_id, called_at, answered_at, status_code, timed_out, error)
            values (${cronRunJob(job)}, null, ${startedAt.toISOString()}::timestamptz,
                    ${at.toISOString()}::timestamptz, ${status}, false, ${reason})`,
      );
    },
    undefined,
  );
}

/**
 * Kör jobbet och sparar körningen. Ett svar på 500 eller högre, eller ett kastat fel, är en
 * misslyckad körning. Kastar aldrig: ett kastat fel blir svaret 500.
 */
export async function runRecorded(
  job: DeferredCronJob,
  work: () => Promise<CronWorkResult>,
  db: () => Db = getServiceDb,
  now: () => Date = () => new Date(),
): Promise<CronWorkResult> {
  const startedAt = now();
  const id = await startCronRun(db(), job, startedAt);
  let result: CronWorkResult;
  let error: string | null = null;
  try {
    result = await work();
    if (result.status >= 500) error = errorText(JSON.stringify(result.body ?? null), 500);
  } catch (thrown) {
    console.error(`[cron] ${job} misslyckades`, thrown);
    error = errorText(thrown, 500);
    result = { status: 500, body: { error: "Jobbet misslyckades." } };
  }
  await finishCronRun(db(), job, id, startedAt, error === null, error, now());
  return result;
}

/**
 * Svaret till ett behörigt anrop: 202 direkt och jobbet i `after`, eller (med `?vanta=1`)
 * jobbets eget svar när det är klart. Körningen sparas i båda fallen.
 */
export async function deferredCronResponse(
  request: Request,
  job: DeferredCronJob,
  work: () => Promise<CronWorkResult>,
  schedule: (task: () => Promise<unknown>) => void = after,
): Promise<Response> {
  if (new URL(request.url).searchParams.get("vanta") === "1") {
    const result = await runRecorded(job, work);
    return json(result.body, result.status);
  }
  schedule(() => runRecorded(job, work));
  return json({ accepted: true, job }, 202);
}
