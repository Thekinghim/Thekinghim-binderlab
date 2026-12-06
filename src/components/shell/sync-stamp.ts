/**
 * Synkstämpeln, samma text överallt (sidhuvudet, chipet på telefonen, Mer och sidomenyn):
 * "14:50" i dag, "i går 23:10", annars "3 dec. 23:10". Läget kommer från skalet
 * (SyncInfo.state, se src/analytics/watch/data-status.ts). Rena funktioner.
 */

import { formatDateTime, formatTime } from "@/lib/format";

import { wallClockIn } from "./period-state";
import type { SyncState } from "./side-nav";

/** "14:50" i dag, "i går 23:10", annars datum och tid (tidszonen). null för ogiltig tid. */
export function syncStamp(at: Date | string, now: Date, timeZone: string): string | null {
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const a = wallClockIn(d, timeZone);
  const n = wallClockIn(now, timeZone);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(n) - day(a)) / 86_400_000);
  if (days === 0) return formatTime(a);
  if (days === 1) return `i går ${formatTime(a)}`;
  return formatDateTime(a, { now: n });
}

export type SyncTone = "ok" | "warning" | "critical" | "neutral";

export interface SyncLabel {
  /** "Awish svarar inte · senast 14:10", "Gammal data · hämtat i går 23:10", "Hämtat 14:50". */
  readonly text: string;
  readonly tone: SyncTone;
  /** stale eller failed: något behöver göras. */
  readonly problem: boolean;
}

/** Texten och tonen för ett synkläge. */
export function syncLabel(
  state: SyncState | undefined,
  syncedAt: Date | string | undefined | null,
  now: Date,
  timeZone: string,
): SyncLabel {
  const when = syncedAt ? syncStamp(syncedAt, now, timeZone) : null;
  switch (state) {
    case "failed":
      return {
        text: `Awish svarar inte${when ? ` · senast ${when}` : ""}`,
        tone: "critical",
        problem: true,
      };
    case "stale":
      return { text: `Gammal data · hämtat ${when ?? "–"}`, tone: "warning", problem: true };
    case "no-orders":
      return { text: "Ansluten · inga order än", tone: "neutral", problem: false };
    default:
      return {
        text: when ? `Hämtat ${when}` : "Inget hämtat än",
        tone: when ? "ok" : "neutral",
        problem: false,
      };
  }
}
