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
}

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

/** Vndy-raderna för organisationens källor. */
export function vndyLines(
  sources: readonly VndySourceFacts[],
  now: Date,
  when: WhenText,
): WatchLine[] {
  return sources.map((s) => vndyLine(s, now, when)).filter((l): l is WatchLine => l !== null);
}
