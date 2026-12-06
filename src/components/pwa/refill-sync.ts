/**
 * Kön för påfyllningar, utan React (testbar): hur ett svar från syncRefills fördelas på
 * sparat, avvisat och "försök igen", hur länge ett tillfälligt fel väntar, och vad ett kastat
 * fel betyder (inget nät, eller servern svarade fel). Används av ./use-refill-queue.
 */

import type { QueuedRefill } from "./refill-queue";

/** Ett svar per påfyllning (samma som RefillSyncResult på servern). */
export interface SyncItemResult {
  readonly clientId: string;
  readonly status: "saved" | "duplicate" | "rejected" | "retry";
  readonly error?: string;
}

/** Väntan före nytt försök efter ett tillfälligt fel: 15 s, 30 s, 1, 2 och sedan 5 min. */
export const RETRY_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

export function retryDelayMs(attempts: number): number {
  const i = Math.max(0, Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1));
  return RETRY_BACKOFF_MS[i] ?? 300_000;
}

/** Får påfyllningen skickas nu (inte avvisad, och ingen väntan efter ett tillfälligt fel)? */
export function dueNow(item: QueuedRefill, now: number): boolean {
  return item.status === "queued" && (item.retryAt === undefined || item.retryAt <= now);
}

export interface Distributed {
  /** Sparade nu (inte dubbletter). */
  readonly saved: QueuedRefill[];
  /** Klart i kön: sparade och dubbletter (tas bort ur kön). */
  readonly done: string[];
  /** Avvisade: stannar i kön med texten, tills användaren försöker igen eller tar bort. */
  readonly rejected: QueuedRefill[];
  /** Tillfälligt fel: stannar i kön och skickas igen efter väntan. */
  readonly retry: QueuedRefill[];
  readonly rejectedResults: SyncItemResult[];
}

/** Fördelar serverns svar på påfyllningarna som skickades. */
export function distribute(
  items: readonly QueuedRefill[],
  results: readonly SyncItemResult[],
  now: number,
): Distributed {
  const byId = new Map(items.map((q) => [q.clientId, q]));
  const out = {
    saved: [] as QueuedRefill[],
    done: [] as string[],
    rejected: [] as QueuedRefill[],
    retry: [] as QueuedRefill[],
    rejectedResults: [] as SyncItemResult[],
  };
  for (const r of results) {
    const item = byId.get(r.clientId);
    if (r.status === "saved" || r.status === "duplicate") {
      out.done.push(r.clientId);
      if (r.status === "saved" && item) out.saved.push(item);
    } else if (r.status === "retry") {
      if (!item) continue;
      const attempts = item.attempts + 1;
      out.retry.push({
        ...item,
        status: "queued",
        attempts,
        retryAt: now + retryDelayMs(attempts),
        ...(r.error ? { error: r.error } : {}),
      });
    } else {
      out.rejectedResults.push(r);
      if (item) {
        out.rejected.push({
          ...item,
          status: "rejected",
          error: r.error ?? "Påfyllningen avvisades.",
          attempts: item.attempts + 1,
        });
      }
    }
  }
  return out;
}

/** En avvisad påfyllning tillbaka i kön ("Försök igen"): skickas direkt. */
export function requeued(item: QueuedRefill): QueuedRefill {
  const rest: { -readonly [K in keyof QueuedRefill]?: QueuedRefill[K] } = { ...item };
  delete rest.error;
  delete rest.retryAt;
  return { ...(rest as QueuedRefill), status: "queued" };
}

/**
 * Vad ett kastat fel från ett serveranrop betyder. "offline": telefonen har inget nät, eller
 * anropet nådde aldrig servern (fetch kastar TypeError). Allt annat ("server"): servern
 * svarade, men inte som väntat (tidsgräns, 5xx, omdirigering till inloggningen). Det är inte
 * "Inget nät", och påfyllningen ligger kvar.
 */
export function classifyThrown(error: unknown, onLine: boolean | undefined): "offline" | "server" {
  if (onLine === false) return "offline";
  if (error instanceof TypeError) return "offline";
  return "server";
}

/**
 * Har inloggningen gått ut? Proxyn svarar ett anrop utan giltig session med en omdirigering
 * till /logga-in, och då kastar serveråtgärden "An unexpected response …" i stället för att
 * svara "auth". En liten fråga utan omdirigering avgör det: /api/klientfel tar bara POST, så
 * inloggad ger 405 (inget sparas), utloggad ger omdirigeringen. Inget nät: false.
 */
export async function sessionGone(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response> = (i, init) => fetch(i, init),
): Promise<boolean> {
  try {
    const res = await fetchImpl("/api/klientfel", {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      credentials: "same-origin",
    });
    return (
      res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || res.status === 401
    );
  } catch {
    return false;
  }
}
