/**
 * Datastatus: ETT svar på "är datan färsk?" för skalet (Uppdaterad, chipet på telefonen,
 * fliken Mer), sidornas banner och Datakällor. Samma regel som vakten (syncBroken): en
 * Awish-källa som inte har hämtat på SYNC_MAX_AGE_MINUTES, eller som har misslyckats
 * SYNC_MAX_FAILURES gånger i rad, är trasig. Ingen annan gräns för "gammal data" finns.
 *
 *   ok      hämtningen går
 *   stale   hämtningen står still (schemat kör inte, inget fel sparat): "Gammal data"
 *   failed  Awish svarar med fel: "Awish svarar inte"
 *
 * Rent: inga anrop, ingen klocka.
 */

import { SYNC_MAX_AGE_MINUTES, SYNC_MAX_FAILURES, syncBroken, type SyncSourceFacts } from "./index";

export { SYNC_MAX_AGE_MINUTES };

const MINUTE_MS = 60_000;

/**
 * Datakällor: hämtningen går var femte minut, så tre missade körningar i rad betyder att
 * schemat inte går ("Har inte hämtat sedan 08:12 – schemat går inte"). Kortare än
 * SYNC_MAX_AGE_MINUTES: sidan som ska svara "fungerar källan?" säger det först.
 */
export const SCHEDULE_MAX_AGE_MINUTES = 15;

/** Lagret från Awish: gult efter SYNC_MAX_AGE_MINUTES, rött efter så här länge. */
export const STOCK_CRITICAL_MINUTES = 120;

export type DataSyncState = "ok" | "stale" | "failed";

function minutesSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / MINUTE_MS));
}

/** Svarar Awish med fel (inte bara: ingen körning)? */
function answersWithError(f: SyncSourceFacts, now: Date): boolean {
  if (f.failures >= SYNC_MAX_FAILURES) return true;
  const ran = minutesSince(f.lastRunAt, now);
  return f.lastError !== null && ran !== null && ran <= SYNC_MAX_AGE_MINUTES;
}

/** Läget över de schemalagda Awish-källorna. Den sämsta källan bestämmer. */
export function syncStateOf(sources: readonly SyncSourceFacts[], now: Date): DataSyncState {
  const broken = sources.filter((s) => syncBroken(s, now));
  if (broken.length === 0) return "ok";
  return broken.some((s) => answersWithError(s, now)) ? "failed" : "stale";
}

/**
 * Tiden som visas: den källa som släpar mest (samma som bannern "inte uppdaterad sedan …"),
 * null när ingen källa har lyckats.
 */
export function syncedAtOf(sources: readonly SyncSourceFacts[]): string | null {
  return sources.reduce<string | null>(
    (oldest, s) =>
      s.lastSuccessAt === null
        ? oldest
        : oldest === null || s.lastSuccessAt < oldest
          ? s.lastSuccessAt
          : oldest,
    null,
  );
}

/** Har schemat slutat köra? Senaste lyckade (eller försökta) hämtningen äldre än 15 min. */
export function scheduleStopped(lastAt: string | null, now: Date): boolean {
  const m = minutesSince(lastAt, now);
  return m !== null && m > SCHEDULE_MAX_AGE_MINUTES;
}

export type StockTone = "ok" | "warning" | "critical";

/** Hur gammalt lagret från Awish är: gult efter 30 min, rött efter 2 h. */
export function stockToneOf(readAt: string | null, now: Date): StockTone {
  const m = minutesSince(readAt, now);
  if (m === null) return "critical";
  if (m > STOCK_CRITICAL_MINUTES) return "critical";
  if (m > SYNC_MAX_AGE_MINUTES) return "warning";
  return "ok";
}

/** "läst för 3 h sedan" på ett kort vars automat inte har lästs på 30 min, annars null. */
export function staleReadTag(readAt: string | null, now: Date): string | null {
  const m = minutesSince(readAt, now);
  if (m === null) return null;
  if (m <= SYNC_MAX_AGE_MINUTES) return null;
  if (m < 60) return `läst för ${m} min sedan`;
  if (m < 48 * 60) return `läst för ${Math.floor(m / 60)} h sedan`;
  return `läst för ${Math.floor(m / (24 * 60))} dygn sedan`;
}

// ---------------------------------------------------------------------------
// En rad ur data_sources som vaktens fakta (samma tolkning för vakten och skalet)
// ---------------------------------------------------------------------------

export type SyncSourceRow = {
  id: string;
  name: string | null;
  /** data_sources.cursor (JSON som text, se src/server/awish/sync.ts). */
  cursor: string | null;
  created_at: unknown;
};

interface CursorState {
  lastSuccessAt?: unknown;
  failures?: unknown;
  lastRun?: { at?: unknown; ok?: unknown; message?: unknown } | null;
}

function parseCursor(text: string | null): CursorState {
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as CursorState) : {};
  } catch {
    return {};
  }
}

function isoOf(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** Källans fakta ur raden: senaste lyckade, senaste försök, fel och fel i rad. */
export function syncFactsOf(r: SyncSourceRow): SyncSourceFacts {
  const c = parseCursor(r.cursor);
  const run = c.lastRun ?? null;
  const failed = run !== null && run.ok === false;
  return {
    id: r.id,
    name: r.name || "Awish",
    lastSuccessAt: typeof c.lastSuccessAt === "string" ? isoOf(c.lastSuccessAt) : null,
    lastRunAt: run && typeof run.at === "string" ? isoOf(run.at) : null,
    lastError: failed && typeof run.message === "string" ? run.message.slice(0, 200) : null,
    failures: Number.isInteger(c.failures) ? Number(c.failures) : failed ? 1 : 0,
    createdAt: isoOf(r.created_at) ?? new Date(0).toISOString(),
  };
}
