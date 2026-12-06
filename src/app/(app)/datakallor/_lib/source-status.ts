/**
 * Läget per källa på Datakällor: kortet är rött när schemat har slutat köra, inte bara när
 * senaste körningen misslyckades. Hämtningen går var femte minut; efter
 * SCHEDULE_MAX_AGE_MINUTES (15) utan hämtning: "Har inte hämtat sedan 08:12 – schemat går
 * inte". Den gröna pricken högst upp bygger på Awish-källans egen senaste hämtning, inte på
 * den nyaste ordern från någon källa. Ren och klientsäker.
 */

import { scheduleStopped } from "@/analytics/watch/data-status";
import type { Status } from "@/components/ui/status-tag";
import { syncStamp } from "@/components/shell/sync-stamp";
import { formatInt } from "@/lib/format";

/** Det Awish-kortet vet om källan (AwishCardSource utan webbpanelen). */
export interface AwishStatusSource {
  readonly orders: number;
  /** Senaste lyckade hämtningen (sätts bara när en körning lyckas). */
  readonly lastSyncedAt: string | null;
  readonly credentials: unknown;
  readonly lastRun: { at: string; ok: boolean; message: string | null } | null;
  readonly historyDone: boolean;
}

/** Kortets statusrad: senaste hämtning, fel eller stoppat schema, och antal order. */
export function awishCardStatus(
  source: AwishStatusSource | null,
  timeZone: string,
  now: Date,
): { status: Status; text: string } {
  if (!source?.credentials) return { status: "neutral", text: "Inte kopplad." };
  const orders = `${formatInt(source.orders)} order`;
  const stamp = source.lastSyncedAt ? syncStamp(source.lastSyncedAt, now, timeZone) : null;
  const synced = stamp ? `Hämtat ${stamp}` : "Inte hämtat än";
  if (source.lastRun && !source.lastRun.ok) {
    return {
      status: "critical",
      text: `${source.lastRun.message ?? "Hämtningen misslyckades."} ${synced}.`,
    };
  }
  if (stamp && scheduleStopped(source.lastSyncedAt, now)) {
    return {
      status: "critical",
      text: `Har inte hämtat sedan ${stamp} – schemat går inte. ${orders}.`,
    };
  }
  if (!stamp) return { status: "neutral", text: `${synced} · ${orders}.` };
  return {
    status: "ok",
    text: `${synced} · ${orders}${source.historyDone ? "" : " · läser historiken"}.`,
  };
}

/** Den gröna pricken: Awish är kopplat, senaste körningen lyckades och den är färsk. */
export function awishLiveOf(source: AwishStatusSource | null, now: Date): boolean {
  if (!source?.credentials || !source.lastSyncedAt) return false;
  if (source.lastRun && !source.lastRun.ok) return false;
  return !scheduleStopped(source.lastSyncedAt, now);
}

export type NayaxFetchState = "ok" | "stopped" | "error" | "none";

/**
 * Nayax-hämtningen (Lynx API eller inloggningen), bara ur dess eget läge: ett nyare fel än
 * senaste lyckade, ingen hämtning på 15 min (schemat går inte), annars ok.
 */
export function nayaxFetchStatus(
  s: { readonly lastOkAt: string | null; readonly lastErrorAt: string | null },
  now: Date,
): NayaxFetchState {
  if (s.lastErrorAt && (!s.lastOkAt || s.lastErrorAt > s.lastOkAt)) return "error";
  if (!s.lastOkAt) return "none";
  return scheduleStopped(s.lastOkAt, now) ? "stopped" : "ok";
}
