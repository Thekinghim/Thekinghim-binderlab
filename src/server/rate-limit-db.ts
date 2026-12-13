/**
 * Gränser som alla serverinstanser delar: räknaren ligger i databasen
 * (`private.rate_limit_consume`, migreringen 20270109000100_gransraknare.sql).
 *
 * - Samma semantik som minnesräknaren (`createRateLimiter`): fast fönster per
 *   nyckel, alla nycklar kontrolleras och räknas i ett steg, en lägre gräns
 *   vinner, och en nyckel kan ha egen gräns, eget fönster och en kostnad.
 * - Nycklarna får limiterns namn som prefix (`login:`, `assistent:` …), så att
 *   två limiters aldrig delar räknare av misstag.
 * - Svarar databasen inte räknas försöket i den här instansens minne i stället
 *   (samma gräns), och felet loggas. Inloggning och utskick ska inte stoppas
 *   helt för att räknaren är nere, men de ska heller aldrig vara obegränsade.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";

import {
  createRateLimiter,
  type RateLimitDecision,
  type RateLimitEntry,
  type RateLimiter,
} from "./rate-limit";

export interface SharedRateLimiterOptions {
  /** Prefix för nycklarna i databasen, t.ex. "login". Bokstäver, siffror och bindestreck. */
  name: string;
  /** Standardgräns per fönster. */
  limit: number;
  /** Standardfönster. */
  windowMs: number;
  /** Databasen (standard: serverns anslutning). Tester skickar sin egen. */
  db?: () => Db;
}

const NAME = /^[a-z0-9-]+$/;

/** Rad för rad till de fyra listorna som SQL-funktionen tar. */
function toArrays(
  name: string,
  entries: readonly RateLimitEntry[],
  defaults: { limit: number; windowMs: number },
) {
  const keys: string[] = [];
  const limits: number[] = [];
  const costs: number[] = [];
  const windows: number[] = [];
  for (const e of entries) {
    keys.push(`${name}:${e.key}`.slice(0, 512));
    limits.push(Math.max(1, Math.floor(e.limit ?? defaults.limit)));
    costs.push(Math.max(1, Math.floor(e.cost ?? 1)));
    windows.push(Math.max(1, Math.floor(e.windowMs ?? defaults.windowMs)));
  }
  return { keys, limits, costs, windows };
}

// Drizzle gör en JS-lista till en kommaseparerad parameterlista, så listan byggs uttryckligen.
function pgTextArray(values: readonly string[]) {
  return sql`array[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;
}

function pgIntArray(values: readonly number[]) {
  return sql`array[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::integer[]`;
}

export function createSharedRateLimiter(options: SharedRateLimiterOptions): RateLimiter {
  const { name, limit, windowMs } = options;
  if (!NAME.test(name)) throw new Error(`Ogiltigt namn på gränsräknare: ${name}`);
  const db = options.db ?? (() => getServiceDb());
  // Reserv när databasen inte svarar: samma gränser, men bara i den här instansen.
  const fallback = createRateLimiter({ limit, windowMs });

  return {
    async consume(entries): Promise<RateLimitDecision> {
      if (entries.length === 0) return { allowed: true, retryAfterMs: 0 };
      const { keys, limits, costs, windows } = toArrays(name, entries, { limit, windowMs });
      try {
        const rows = await db().execute(
          sql`select private.rate_limit_consume(
                ${pgTextArray(keys)}, ${pgIntArray(limits)}, ${pgIntArray(costs)}, ${pgIntArray(windows)}
              ) as retry_ms`,
        );
        const retry = Number((Array.from(rows)[0] as { retry_ms?: unknown } | undefined)?.retry_ms);
        if (!Number.isFinite(retry)) throw new Error("rate_limit_consume gav inget svar.");
        return retry > 0
          ? { allowed: false, retryAfterMs: retry }
          : { allowed: true, retryAfterMs: 0 };
      } catch (error) {
        console.error(
          `[gräns:${name}] databasen svarade inte, räknar i minnet`,
          safeErrorForLog(error),
        );
        return fallback.consume(entries);
      }
    },
    async reset(key): Promise<void> {
      fallback.reset(key);
      try {
        await db().execute(sql`select private.rate_limit_reset(${`${name}:${key}`.slice(0, 512)})`);
      } catch (error) {
        console.error(`[gräns:${name}] kunde inte nollställas`, safeErrorForLog(error));
      }
    },
  };
}

/** Tar bort fönster som gått ut. Körs av larmjobbet. Antal borttagna rader. */
export async function purgeRateLimits(db?: Db): Promise<number> {
  db ??= getServiceDb();
  const rows = await db.execute(sql`select private.rate_limit_purge() as n`);
  return Number((Array.from(rows)[0] as { n?: unknown } | undefined)?.n ?? 0);
}

/** Inbjudningar (gränserna står i inviteLimitEntries i auth/flows.ts). */
export const inviteLimiter: RateLimiter = createSharedRateLimiter({
  name: "invite",
  limit: 20,
  windowMs: 60 * 60 * 1000,
});

/** Rapportutskick (gränserna står i reportMailLimitEntries i reports/service.ts). */
export const reportMailLimiter: RateLimiter = createSharedRateLimiter({
  name: "report-mail",
  limit: 100,
  windowMs: 60 * 60 * 1000,
});
