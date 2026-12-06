/**
 * Vakten för Nayax (köpen från kortläsaren, docs/nayax.md).
 *
 * Nayax är facit för betalda köp. När hämtningen står still fylls försäljningen i från
 * Awishs saldo i stället (preliminärt), och det märks inte på sidorna. Därför larmar vakten
 * per Nayax-källa (nyckel `nayax:<källa>`), för varje sätt att hämta som är sparat:
 *
 *   inloggningen är stoppad (halted)                    kritisk direkt
 *   fel efter senaste lyckade hämtningen, i 15 min      kritisk
 *   ingen lyckad hämtning på 30 min                     kritisk
 *
 * "Lyckad" är en hämtning där Nayax svarade, också en som tidsgränsen kortade (de andra
 * automaterna tas i nästa körning). Rent: inga anrop, ingen klocka.
 */

import type { WatchLine, WhenText } from "./index";

/** Ett sätt att hämta köpen: Lynx-token eller ägarens inloggning. */
export interface NayaxChannelFacts {
  readonly kind: "lynx" | "login";
  /** När token eller inloggningen sparades (ISO), null = okänt. */
  readonly savedAt: string | null;
  /** Senaste hämtningen där Nayax svarade (ISO), null = aldrig. */
  readonly lastOkAt: string | null;
  readonly lastErrorAt: string | null;
  /** Felet på svenska, utan hemligheter. */
  readonly lastError: string | null;
  /** Inloggningen: stoppad tills ägaren testar den igen. */
  readonly halted: boolean;
  readonly haltedReason: string | null;
  /** Inloggningen: testad och godkänd (annars hämtar cron inget). Lynx: alltid sant. */
  readonly tested: boolean;
}

export interface NayaxSourceFacts {
  readonly id: string;
  /** När källan skapades: räknas från den när inget annat finns. */
  readonly createdAt: string;
  /** Bara de sätt som är sparade (token, inloggning). Tom = inget att vakta. */
  readonly channels: readonly NayaxChannelFacts[];
}

/** Fel som har hållit i sig så här länge efter senaste lyckade hämtningen larmar. */
export const NAYAX_ERROR_MINUTES = 15;
/** Ingen lyckad hämtning på så här länge larmar (cron går var femte minut). */
export const NAYAX_STALE_MINUTES = 30;

const MINUTE_MS = 60_000;

function minutesSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / MINUTE_MS)) : null;
}

const CONSEQUENCE =
  "Försäljningen räknas från Awish så länge och kan sakna köp med kort. Det rättar sig när Nayax svarar igen.";

function sinceTitle(lastOkAt: string | null, when: WhenText): string {
  return lastOkAt
    ? `Köpen har inte hämtats från Nayax sedan ${when(lastOkAt)}`
    : "Köpen har aldrig hämtats från Nayax";
}

function channelLine(
  id: string,
  c: NayaxChannelFacts,
  createdAt: string,
  now: Date,
  when: WhenText,
): WatchLine | null {
  const login = c.kind === "login";
  const action = login ? "Testa inloggningen" : "Öppna Datakällor";
  const base = {
    key: `nayax:${id}`,
    level: "critical" as const,
    href: "/datakallor#nayax",
    action,
  };
  if (login && c.halted) {
    const why = c.haltedReason ?? "Nayax godtog inte inloggningen.";
    return {
      ...base,
      title: "Hämtningen från Nayax är stoppad",
      detail: `${why} ${CONSEQUENCE} Testa inloggningen i Datakällor, så startar hämtningen igen.`,
    };
  }
  const minutes = minutesSince(c.lastOkAt ?? c.savedAt ?? createdAt, now);
  if (minutes === null) return null;
  const failing =
    c.lastErrorAt !== null &&
    (c.lastOkAt === null || Date.parse(c.lastErrorAt) > Date.parse(c.lastOkAt));
  if (failing && minutes > NAYAX_ERROR_MINUTES) {
    return {
      ...base,
      title: sinceTitle(c.lastOkAt, when),
      detail: `Nayax svarar med fel: ${c.lastError ?? "okänt fel"} ${CONSEQUENCE}`,
    };
  }
  if (minutes > NAYAX_STALE_MINUTES) {
    const why =
      login && !c.tested
        ? "Inloggningen är inte testad, så Binderlab hämtar inget."
        : "Hämtningen körs inte just nu.";
    return { ...base, title: sinceTitle(c.lastOkAt, when), detail: `${why} ${CONSEQUENCE}` };
  }
  return null;
}

/** Raden för en Nayax-källa, eller null när varje sparat sätt att hämta fungerar. */
export function nayaxLine(f: NayaxSourceFacts, now: Date, when: WhenText): WatchLine | null {
  // Stoppad inloggning först (den kräver ägaren), sedan det sätt som har stått längst.
  const ordered = [...f.channels].sort((a, b) => Number(b.halted) - Number(a.halted));
  for (const c of ordered) {
    const line = channelLine(f.id, c, f.createdAt, now, when);
    if (line) return line;
  }
  return null;
}

/** Nayax-raderna för organisationens källor. */
export function nayaxLines(
  sources: readonly NayaxSourceFacts[],
  now: Date,
  when: WhenText,
): WatchLine[] {
  return sources.map((s) => nayaxLine(s, now, when)).filter((l): l is WatchLine => l !== null);
}
