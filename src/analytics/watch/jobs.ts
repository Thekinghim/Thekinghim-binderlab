/**
 * Vakten för de schemalagda jobben från pg_cron: "Bokföringen har inte gått igenom sedan …".
 *
 * pg_cron visar "succeeded" så fort anropet ligger i kö hos pg_net, och svaret säger inte
 * alltid något om jobbet (de långa jobben svarar 202 och kör efter svaret,
 * src/server/monitoring/cron-runs.ts). Vakten räknar därför från den senaste RIKTIGA
 * körningen som gick igenom:
 *
 *   - en körning som sparades som klar och lyckad (`<jobb>:run`, status 200), eller
 *   - ett svar 2xx på schemats anrop som inte är 202 (jobb som svarar med utfallet, och de
 *     långa jobben innan de började svara 202).
 *
 * Jobbet larmar när det har gått längre än gränsen (intervallet plus marginal) sedan dess.
 * Ett jobb utan anrop från schemat (lokalt, i CI, eller innan schemat finns) larmar inte:
 * gränsen räknas från första anropet. Raden försvinner (och larmet stängs) när jobbet går
 * igenom igen.
 *
 * Rent: inga anrop, ingen klocka.
 */

import { cronAnswerText, type CronAnswer, type WatchLine, type WhenText } from "./index";

export type ScheduledJobName = "awish" | "kontroll" | "bokforing" | "ai" | "vecka";

interface ScheduledJobInfo {
  /** Jobbets namn i texten, med stor bokstav. */
  readonly label: string;
  /** Timmar utan lyckad körning innan vakten larmar (intervallet plus marginal). */
  readonly maxHours: number;
  /** Vad det betyder för den som läser. */
  readonly consequence: string;
  readonly href: string;
  readonly action: string;
}

const DAILY = 48;
const WEEKLY = 8 * 24;

/** Jobben som vakten bevakar, i den ordning raderna visas. */
export const SCHEDULED_JOBS: Readonly<Record<ScheduledJobName, ScheduledJobInfo>> = {
  // Var femte minut: en timme utan lyckad körning är långt över intervallet.
  awish: {
    label: "Hämtningen från Awish",
    maxHours: 1,
    consequence: "Försäljning, lager och larm uppdateras inte av sig själva.",
    href: "/drift",
    action: "Öppna Drift",
  },
  // Varje morgon (flera tillfällen): två dygn = två missade morgnar.
  kontroll: {
    label: "Den schemalagda kontrollen",
    maxHours: DAILY,
    consequence: "Siffrorna jämförs inte av sig själva varje morgon.",
    href: "/installningar/kontroll",
    action: "Kör kontrollen nu",
  },
  bokforing: {
    label: "Bokföringen",
    maxHours: DAILY,
    consequence: "Månadens bokföringspaket tas inte fram av sig själv.",
    href: "/ekonomi",
    action: "Öppna Ekonomi",
  },
  ai: {
    label: "AI-rådgivaren",
    maxHours: DAILY,
    consequence: "Dagens förslag och morgonbriefen tas inte fram.",
    href: "/drift",
    action: "Öppna Drift",
  },
  // Måndagar: åtta dygn = en missad vecka.
  vecka: {
    label: "Veckosammanfattningen",
    maxHours: WEEKLY,
    consequence: "Måndagens notis om förra veckan skickas inte.",
    href: "/drift",
    action: "Öppna Drift",
  },
};

export const SCHEDULED_JOB_NAMES = Object.keys(SCHEDULED_JOBS) as ScheduledJobName[];

/** Larmets nyckel för jobbet (`watch:jobb:<jobb>`). */
export function scheduledJobKey(job: ScheduledJobName): string {
  return `jobb:${job}`;
}

/**
 * Jobb som vakten redan larmade om med en äldre rad: kontrollen ("Kontrollen har inte körts
 * sedan …", selfCheckLine) och schemat för Awish-synken ("Den schemalagda hämtningen från
 * Awish går inte igenom", awishCronLine). Samma orsak ska bara ge ett larm: medan den äldre
 * raden visas visas inte jobbets rad (watchLines), och stängs den ena medan den andra är
 * öppen kommer inget besked om att det fungerar igen (syskon i src/server/monitoring/watch.ts).
 */
export const OLDER_WATCH_KEY: Readonly<Partial<Record<ScheduledJobName, string>>> = {
  kontroll: "kontroll",
  awish: "schema:awish",
};

/** Tar bort jobbens rader när den äldre raden för samma jobb redan visas. */
export function withoutDuplicateJobLines<T extends { key: string }>(lines: readonly T[]): T[] {
  const keys = new Set(lines.map((l) => l.key));
  const hidden = new Set(
    SCHEDULED_JOB_NAMES.filter((job) => {
      const older = OLDER_WATCH_KEY[job];
      return older !== undefined && keys.has(older);
    }).map(scheduledJobKey),
  );
  return lines.filter((l) => !hidden.has(l.key));
}

/** En sparad körning (`<jobb>:run` i private.cron_calls). */
export interface ScheduledJobRun {
  readonly startedAt: string;
  /** null = blev aldrig klar (t.ex. stoppad vid tidsgränsen). */
  readonly finishedAt: string | null;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface ScheduledJobFacts {
  readonly job: ScheduledJobName;
  /** Senaste körningen som gick igenom (se överst). */
  readonly lastSuccessAt: string | null;
  /** Första anropet från schemat som finns sparat (30 dagar bakåt). */
  readonly firstCallAt: string | null;
  /** Senaste sparade körningen, om någon. */
  readonly lastRun?: ScheduledJobRun | null;
  /** Senaste anropet från schemat och svaret. */
  readonly lastCall?: CronAnswer | null;
}

const HOUR_MS = 3_600_000;

function ageMs(iso: string, now: Date): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? now.getTime() - t : Number.POSITIVE_INFINITY;
}

/** Varför jobbet inte gick igenom, så långt det går att se. */
function reasonText(f: ScheduledJobFacts, when: WhenText): string {
  const run = f.lastRun;
  if (run && !run.ok) {
    if (run.finishedAt === null) {
      return ` Senaste körningen startade ${when(run.startedAt)} men blev aldrig klar.`;
    }
    const error = run.error ? `: ${run.error.slice(0, 200).replace(/[.!\s]+$/, "")}.` : ".";
    return ` Senaste körningen ${when(run.startedAt)} misslyckades${error}`;
  }
  return cronAnswerText(f.lastCall, when);
}

/** "Bokföringen har inte gått igenom sedan …", eller null när jobbet går som det ska. */
export function scheduledJobLine(
  f: ScheduledJobFacts,
  now: Date,
  when: WhenText,
): WatchLine | null {
  const info = SCHEDULED_JOBS[f.job];
  const limit = info.maxHours * HOUR_MS;
  const since = f.lastSuccessAt ?? f.firstCallAt;
  // Inget anrop från schemat alls: inget att sakna.
  if (since === null) return null;
  if (ageMs(since, now) <= limit) return null;
  return {
    key: scheduledJobKey(f.job),
    level: "critical",
    title: f.lastSuccessAt
      ? `${info.label} har inte gått igenom sedan ${when(f.lastSuccessAt)}`
      : `${info.label} har inte gått igenom sedan ${when(since)} eller tidigare`,
    detail: `Det schemalagda jobbet har inte lyckats på ${Math.round(ageMs(since, now) / HOUR_MS)} timmar.${reasonText(f, when)} ${info.consequence} Säg till den som sköter driften.`,
    href: info.href,
    action: info.action,
  };
}

/** Raderna för jobben som inte går igenom, i ordningen i SCHEDULED_JOBS. */
export function scheduledJobLines(
  facts: readonly ScheduledJobFacts[] | null | undefined,
  now: Date,
  when: WhenText,
): WatchLine[] {
  if (!facts) return [];
  const byJob = new Map(facts.map((f) => [f.job, f]));
  return SCHEDULED_JOB_NAMES.flatMap((job) => {
    const f = byJob.get(job);
    const line = f ? scheduledJobLine(f, now, when) : null;
    return line ? [line] : [];
  });
}
