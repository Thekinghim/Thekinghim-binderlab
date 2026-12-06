/**
 * Vakten för Vndy (automater, köp och fack från Vndys API, docs/vndy-api.md).
 *
 * Vndy är facit för köpen och antalen i Vndy-automaterna. Står hämtningen still saknas
 * köpen i försäljningen och saldot blir gammalt. Därför larmar vakten per Vndy-källa med
 * en sparad token (nyckel `vndy:<källa>`), som för Nayax:
 *
 *   fel efter senaste lyckade hämtningen, i 15 min      kritisk
 *   ingen lyckad hämtning på 30 min                     kritisk
 *
 * Och påfyllningar som inte har nått Vndy (sändningen felade, nyckel `vndy:push:<källa>`):
 *
 *   en automat väntar på Vndy i mer än 30 min           kritisk
 *
 * Rent: inga anrop, ingen klocka.
 */

import type { WatchLine, WhenText } from "./index";

export interface VndySourceFacts {
  readonly id: string;
  /** När källan skapades: räknas från den när inget annat finns. */
  readonly createdAt: string;
  /** När token sparades (ISO), null = okänt. */
  readonly savedAt: string | null;
  /** Senaste hämtningen där Vndy svarade (ISO), null = aldrig. */
  readonly lastOkAt: string | null;
  readonly lastErrorAt: string | null;
  /** Felet på svenska, utan hemligheter. */
  readonly lastError: string | null;
  /**
   * Automater vars antal inte har nått Vndy: när sändningen började fela (ISO), en per
   * automat. Saknas = inga.
   */
  readonly pushPendingSince?: readonly string[];
}

/** En påfyllning som har väntat på Vndy så här länge larmar (cron försöker var 5–60 min). */
export const VNDY_PUSH_MAX_MINUTES = 30;
/** Cron försöker så här länge (VNDY_RETRY_WINDOW_MS i src/server/vndy/push.ts). */
export const VNDY_PUSH_AUTO_RETRY_HOURS = 24;

/** Fel som har hållit i sig så här länge efter senaste lyckade hämtningen larmar. */
export const VNDY_ERROR_MINUTES = 15;
/** Ingen lyckad hämtning på så här länge larmar (cron går var femte minut). */
export const VNDY_STALE_MINUTES = 30;

const MINUTE_MS = 60_000;

function minutesSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / MINUTE_MS)) : null;
}

const CONSEQUENCE =
  "Köpen och antalen i Vndy-automaterna kommer inte in så länge. Det rättar sig när Vndy svarar igen.";

/** Raden för en Vndy-källa, eller null när hämtningen fungerar. */
export function vndyLine(f: VndySourceFacts, now: Date, when: WhenText): WatchLine | null {
  const minutes = minutesSince(f.lastOkAt ?? f.savedAt ?? f.createdAt, now);
  if (minutes === null) return null;
  const base = {
    key: `vndy:${f.id}`,
    level: "critical" as const,
    href: "/datakallor#vndy",
    action: "Öppna Datakällor",
    title: f.lastOkAt
      ? `Köpen har inte hämtats från Vndy sedan ${when(f.lastOkAt)}`
      : "Köpen har aldrig hämtats från Vndy",
  };
  const failing =
    f.lastErrorAt !== null &&
    (f.lastOkAt === null || Date.parse(f.lastErrorAt) > Date.parse(f.lastOkAt));
  if (failing && minutes > VNDY_ERROR_MINUTES) {
    return { ...base, detail: `Vndy svarar med fel: ${f.lastError ?? "okänt fel"} ${CONSEQUENCE}` };
  }
  if (minutes > VNDY_STALE_MINUTES) {
    return { ...base, detail: `Hämtningen körs inte just nu. ${CONSEQUENCE}` };
  }
  return null;
}

/** Raden för påfyllningar som inte har nått Vndy, eller null när inget väntar länge. */
export function vndyPushLine(f: VndySourceFacts, now: Date, when: WhenText): WatchLine | null {
  const waiting = (f.pushPendingSince ?? [])
    .map((at) => ({ at, minutes: minutesSince(at, now) }))
    .filter((p): p is { at: string; minutes: number } => p.minutes !== null);
  const late = waiting.filter((p) => p.minutes > VNDY_PUSH_MAX_MINUTES);
  if (late.length === 0) return null;
  const oldest = late.reduce((a, b) => (b.minutes > a.minutes ? b : a));
  const n = waiting.length;
  const stopped = oldest.minutes > VNDY_PUSH_AUTO_RETRY_HOURS * 60;
  return {
    key: `vndy:push:${f.id}`,
    level: "critical",
    href: "/datakallor#vndy",
    action: "Öppna Datakällor",
    title:
      n === 1
        ? "Påfyllningen i en automat har inte nått Vndy"
        : `Påfyllningarna i ${n} automater har inte nått Vndy`,
    detail: stopped
      ? `Sparat i Binderlab, väntar sedan ${when(oldest.at)}. Binderlab har slutat försöka själv (äldre än ett dygn). Kontrollera antalet och tryck Försök igen under Datakällor → Vndy, eller fyll i antalet i Vndy.`
      : `Sparat i Binderlab, väntar sedan ${when(oldest.at)}. Binderlab försöker igen själv. Tryck Försök igen under Datakällor → Vndy, eller fyll i antalet i Vndy.`,
  };
}

/** Vndy-raderna för organisationens källor. */
export function vndyLines(
  sources: readonly VndySourceFacts[],
  now: Date,
  when: WhenText,
): WatchLine[] {
  return sources
    .flatMap((s) => [vndyLine(s, now, when), vndyPushLine(s, now, when)])
    .filter((l): l is WatchLine => l !== null);
}
