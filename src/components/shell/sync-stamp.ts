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

/** Som syncStamp men med "i dag" för i dag: "i dag 09:39", "i går 23:10", "3 dec. 23:10". */
export function dayStamp(at: Date | string, now: Date, timeZone: string): string | null {
  const stamp = syncStamp(at, now, timeZone);
  return stamp && /^\d{1,2}:\d{2}$/.test(stamp) ? `i dag ${stamp}` : stamp;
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

/** Synkläget som skalet visar, med när servern läste det (ISO). */
export interface SyncSnapshot {
  readonly syncedAt?: string;
  readonly syncState?: SyncState;
  /** När servern läste läget (ISO); den senaste ögonblicksbilden vinner. */
  readonly checkedAt?: string;
}

/**
 * Den senast lästa av skalets läge och sidans ögonblicksbild. Skalet (layouten) ritas inte om
 * när man byter sida i appen, så utan sidans ögonblicksbild kunde chipet säga "Uppdaterad
 * 10:58" medan sidans banner sa att Awish står still.
 */
export function newerSync<T extends SyncSnapshot>(shell: T, live: SyncSnapshot | null): T {
  if (!live?.checkedAt) return shell;
  if (shell.checkedAt && shell.checkedAt >= live.checkedAt) return shell;
  return {
    ...shell,
    syncedAt: live.syncedAt,
    syncState: live.syncState,
    checkedAt: live.checkedAt,
  };
}
