/**
 * Nayax Lynx API i cron (var femte minut, i /api/cron/awish före Awish-synken) och "Testa
 * anslutningen". Bara datakällor av typen 'nayax' med en sparad token (Vault). Utan token
 * görs ingenting. Se docs/nayax.md.
 *
 * lastSales har ingen tidsperiod: varje körning hämtar automatens senaste köp och läser in de
 * som inte redan finns (samma transaktions-id en gång). Läget sparas i
 * data_sources.config.nayax.lynx (lastOkAt, lastErrorAt, lastError utan hemligheter). Efter
 * 429 (Nayax ber oss vänta) hoppas källan över i fem minuter.
 *
 * Tidsgränsen kan räcka till bara några automater per körning. Varje körning börjar därför
 * där förra slutade (lynx.nextIndex), så att alla automater hämtas efter några körningar, och
 * när varje automat senast hämtades sparas (lynx.fetchedAt per Nayax-automat): det är det som
 * avgör om Nayax täcker just den automaten (nayaxCoversMachine i ./reconcile.ts).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";

import {
  createLynxClient,
  LynxError,
  lynxSalesToNayax,
  type LynxApi,
  type LynxMachine,
} from "./lynx";
import { importNayaxSales, upsertNayaxMachines, type NayaxImportSummary } from "./reconcile";

type Row = Record<string, unknown>;

async function query<T extends Row>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

export interface NayaxPollDeps {
  readonly db: Db;
  /** Klienten mot Lynx; testerna ger en mot låtsasservern. */
  readonly connect?: (token: string, options?: { signal?: AbortSignal }) => LynxApi;
  readonly now?: () => Date;
  /** Ingen ny automat efter den här tiden (ms sedan epoch). */
  readonly deadlineAt?: number;
  /**
   * Avbryter anropen till Nayax när cronens tid är slut. Ett avbrutet anrop är inget fel hos
   * Nayax: det som hann hämtas sparas och resten tas nästa körning.
   */
  readonly signal?: AbortSignal;
}

export interface NayaxPollResult {
  readonly organizationId: string;
  readonly dataSourceId: string;
  readonly ok: boolean;
  /** budget: tiden tog slut innan Nayax hann svara med automaterna (inget fel sparas). */
  readonly skipped: "no_token" | "backoff" | "budget" | null;
  readonly message: string | null;
  readonly machines: number;
  readonly fetched: number;
  readonly summary: NayaxImportSummary | null;
}

const BACKOFF_MS = 5 * 60_000;
/** Cron: högst så här länge för alla Nayax-källor tillsammans. */
export const NAYAX_POLL_BUDGET_MS = 10_000;

function defaultConnect(token: string, options: { signal?: AbortSignal } = {}): LynxApi {
  const baseUrl = process.env.NAYAX_LYNX_BASE_URL?.trim() || undefined;
  return createLynxClient(token, { baseUrl, signal: options.signal });
}

/** Läget i lynx eller login som rör turordningen: nästa automat och när varje hämtades. */
export function rotationState(state: Record<string, unknown>): {
  nextIndex: number;
  fetchedAt: Record<string, string>;
} {
  const next = state.nextIndex;
  const raw = state.fetchedAt;
  const fetchedAt: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "string" && Number.isFinite(Date.parse(v))) fetchedAt[k] = v;
    }
  }
  return {
    nextIndex: typeof next === "number" && Number.isInteger(next) && next >= 0 ? next : 0,
    fetchedAt,
  };
}

/**
 * Det nya läget efter en körning: hämtade automater får tiden, automater som inte längre finns
 * hos Nayax tas bort, och nästa körning börjar efter den sista som hämtades.
 */
export function nextRotation(
  previous: Record<string, string>,
  machines: readonly LynxMachine[],
  fetched: readonly string[],
  nextIndex: number,
  at: Date,
): { nextIndex: number; fetchedAt: Record<string, string> } {
  const ids = new Set(machines.map((m) => m.machineId));
  const fetchedAt: Record<string, string> = {};
  for (const [k, v] of Object.entries(previous)) if (ids.has(k)) fetchedAt[k] = v;
  for (const id of fetched) fetchedAt[id] = at.toISOString();
  return { nextIndex: machines.length === 0 ? 0 : nextIndex % machines.length, fetchedAt };
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface SourceRow extends Row {
  id: string;
  organization_id: string;
  secret_ref: string | null;
  config: Record<string, unknown> | null;
}

export async function loadSource(db: Db, id: string): Promise<SourceRow | undefined> {
  const [row] = await query<SourceRow>(
    db,
    sql`select ds.id::text as id, ds.organization_id::text as organization_id, ds.secret_ref,
               ds.config
        from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.id = ${id}::uuid and ds.provider = 'nayax' and ds.archived_at is null
          and o.archived_at is null and not o.is_demo`,
  );
  return row;
}

/** Token ur Vault (systemrollen). null när ingen är sparad. */
export async function readNayaxToken(db: Db, source: SourceRow): Promise<string | null> {
  if (!source.secret_ref) return null;
  if (!source.secret_ref.startsWith(`${source.organization_id}/nayax:`)) return null;
  const [row] = await query<{ token: string | null }>(
    db,
    sql`select private.nayax_read_token(${source.id}::uuid) as token`,
  );
  return typeof row?.token === "string" && row.token !== "" ? row.token : null;
}

/** Läget i data_sources.config.nayax.<key> (lynx = token, login = inloggningen). Aldrig hemligheter. */
export async function writeNayaxState(
  db: Db,
  sourceId: string,
  key: "lynx" | "login",
  patch: Record<string, unknown>,
) {
  await db.execute(
    sql`update public.data_sources ds
        set config = jsonb_set(
              jsonb_set(ds.config, '{nayax}', coalesce(ds.config -> 'nayax', '{}'::jsonb)),
              array['nayax', ${key}]::text[],
              coalesce(ds.config #> array['nayax', ${key}]::text[], '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
            )
        where ds.id = ${sourceId}::uuid and ds.provider = 'nayax'`,
  );
}

function writeLynxState(db: Db, sourceId: string, patch: Record<string, unknown>) {
  return writeNayaxState(db, sourceId, "lynx", patch);
}

function safeMessage(error: unknown): string {
  if (error instanceof LynxError) return error.message;
  return "Nayax kunde inte läsas.";
}

/** Nayax-automaterna in i datakällan (kopplas automatiskt när det går). */
export async function saveMachines(db: Db, source: SourceRow, machines: readonly LynxMachine[]) {
  if (machines.length === 0) return;
  await db.transaction(async (tx) => {
    await upsertNayaxMachines(
      tx,
      source.organization_id,
      source.id,
      machines.map((m) => ({
        key: m.machineId,
        id: m.machineId,
        name: m.name,
        serial: m.serial,
        device: m.deviceSerial,
        operatorId: m.number,
      })),
    );
  });
}

/**
 * Automaterna och deras senaste köp från Nayax (Lynx eller Nayax-appen), in i datakällan med
 * samma avstämning som filen. Bara okända transaktions-id läses in. Kastar LynxError.
 * `complete` är false när tidsgränsen avbröt innan varje automat hämtades. `startAt` är var i
 * listan körningen börjar (turordningen); `nextIndex` är var nästa körning ska börja och
 * `fetchedIds` de automater vars köp hämtades.
 */
export async function fetchAndImport(
  deps: Pick<NayaxPollDeps, "db" | "now" | "deadlineAt" | "signal">,
  source: SourceRow,
  api: LynxApi,
  label: string,
  options: { startAt?: number } = {},
): Promise<{
  machines: LynxMachine[];
  complete: boolean;
  fetched: number;
  summary: NayaxImportSummary | null;
  fetchedIds: string[];
  nextIndex: number;
}> {
  const now = deps.now ?? (() => new Date());
  const machines = await api.machines();
  await saveMachines(deps.db, source, machines);
  const sales = [];
  let complete = true;
  const n = machines.length;
  const start = n === 0 ? 0 : (options.startAt ?? 0) % n;
  const fetchedIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const m = machines[(start + i) % n]!;
    if (
      aborted(deps.signal) ||
      (deps.deadlineAt !== undefined && now().getTime() > deps.deadlineAt)
    ) {
      complete = false;
      break;
    }
    try {
      sales.push(...(await api.lastSales(m.machineId)));
    } catch (error) {
      // Cronens tid tog slut mitt i anropet: inget fel hos Nayax, nästa körning tar resten.
      if (aborted(deps.signal)) {
        complete = false;
        break;
      }
      throw error;
    }
    fetchedIds.push(m.machineId);
  }
  const nextIndex = n === 0 ? 0 : (start + fetchedIds.length) % n;
  const rows = lynxSalesToNayax(sales);
  // Bara köp som inte redan är inlästa (ingen import i loggen var femte minut i onödan).
  const ids = rows.map((r) => r.transactionId);
  const known = new Set(
    ids.length === 0
      ? []
      : (
          await query<{ transaction_id: string }>(
            deps.db,
            sql`select transaction_id from public.nayax_transactions
                where organization_id = ${source.organization_id}::uuid
                  and data_source_id = ${source.id}::uuid
                  and transaction_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
          )
        ).map((r) => r.transaction_id),
  );
  const fresh = rows.filter((r) => !known.has(r.transactionId));
  const summary =
    fresh.length > 0
      ? await importNayaxSales(deps.db, {
          organizationId: source.organization_id,
          sales: fresh,
          trigger: "schedule",
          fileName: `${label} · ${fresh.length} ${fresh.length === 1 ? "nytt köp" : "nya köp"}`,
          actorUserId: null,
        })
      : null;
  return { machines, complete, fetched: rows.length, summary, fetchedIds, nextIndex };
}

/** Hämtar och läser in en källas senaste köp. Kastar aldrig; felet står i resultatet. */
export async function pollNayaxSource(
  deps: NayaxPollDeps,
  dataSourceId: string,
  options: { force?: boolean } = {},
): Promise<NayaxPollResult> {
  const now = deps.now ?? (() => new Date());
  const source = await loadSource(deps.db, dataSourceId);
  const base = {
    organizationId: source?.organization_id ?? "",
    dataSourceId,
    machines: 0,
    fetched: 0,
    summary: null,
  };
  if (!source) {
    return { ...base, ok: false, skipped: null, message: "Datakällan finns inte." };
  }
  const lynx = ((source.config?.nayax as Record<string, unknown> | undefined)?.lynx ??
    {}) as Record<string, unknown>;
  if (
    !options.force &&
    lynx.lastErrorKind === "rate_limit" &&
    typeof lynx.lastErrorAt === "string" &&
    now().getTime() - Date.parse(lynx.lastErrorAt) < BACKOFF_MS
  ) {
    return { ...base, ok: true, skipped: "backoff", message: "Väntar efter 429 från Nayax." };
  }
  let token: string | null;
  try {
    token = await readNayaxToken(deps.db, source);
  } catch {
    token = null;
  }
  if (!token) {
    return { ...base, ok: false, skipped: "no_token", message: "Ingen token för Nayax är sparad." };
  }
  const api = deps.signal
    ? (deps.connect ?? defaultConnect)(token, { signal: deps.signal })
    : (deps.connect ?? defaultConnect)(token);
  const rotation = rotationState(lynx);
  try {
    const { machines, complete, fetched, summary, fetchedIds, nextIndex } = await fetchAndImport(
      deps,
      source,
      api,
      "Nayax API",
      { startAt: rotation.nextIndex },
    );
    const next = nextRotation(rotation.fetchedAt, machines, fetchedIds, nextIndex, now());
    // lastOkAt betyder att varje automats köp hämtades i körningen. En hämtning som
    // tidsgränsen avbröt ger lastPartialAt; täckningen avgörs ändå per automat (fetchedAt,
    // nayaxCoversMachine i ./reconcile.ts), så de automater som hann hämtas täcks.
    await writeLynxState(
      deps.db,
      source.id,
      complete
        ? {
            lastOkAt: now().toISOString(),
            lastError: null,
            lastErrorKind: null,
            machines: machines.length,
            ...next,
          }
        : {
            lastPartialAt: now().toISOString(),
            lastError: null,
            lastErrorKind: null,
            machines: machines.length,
            ...next,
          },
    );
    return {
      ...base,
      ok: true,
      skipped: null,
      message: null,
      machines: machines.length,
      fetched,
      summary,
    };
  } catch (error) {
    if (aborted(deps.signal)) {
      // Tiden tog slut innan Nayax svarade med automaterna: inget fel hos Nayax.
      return { ...base, ok: true, skipped: "budget", message: "Tiden tog slut." };
    }
    const message = safeMessage(error);
    await writeLynxState(deps.db, source.id, {
      lastErrorAt: now().toISOString(),
      lastError: message,
      lastErrorKind: error instanceof LynxError ? error.kind : "other",
    }).catch(() => undefined);
    if (!(error instanceof LynxError)) {
      console.error("[nayax] källan kunde inte läsas", error instanceof Error ? error.name : "fel");
    }
    return { ...base, ok: false, skipped: null, message };
  }
}

/** Alla Nayax-källor med token (cron). Ett fel stoppar inte de andra. */
export async function pollAllNayaxSources(deps: NayaxPollDeps): Promise<NayaxPollResult[]> {
  const sources = await query<{ id: string }>(
    deps.db,
    sql`select ds.id::text as id from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.provider = 'nayax' and ds.archived_at is null and o.archived_at is null
          and not o.is_demo and ds.status <> 'paused' and ds.secret_ref is not null
        order by ds.created_at`,
  );
  const results: NayaxPollResult[] = [];
  for (const s of sources) {
    if (
      aborted(deps.signal) ||
      (deps.deadlineAt !== undefined &&
        (deps.now ?? (() => new Date()))().getTime() > deps.deadlineAt)
    ) {
      break;
    }
    results.push(await pollNayaxSource(deps, s.id));
  }
  return results;
}

export interface NayaxConnectionTest {
  readonly machines: { machineId: string; name: string | null }[];
}

/** "Testa anslutningen": automaterna (och sparar dem i datakällan). Kastar LynxError. */
export async function testNayaxConnection(
  deps: Pick<NayaxPollDeps, "db" | "connect">,
  dataSourceId: string,
): Promise<NayaxConnectionTest> {
  const source = await loadSource(deps.db, dataSourceId);
  if (!source) throw new LynxError("format", "Datakällan finns inte.");
  const token = await readNayaxToken(deps.db, source);
  if (!token) throw new LynxError("auth", "Ingen token för Nayax är sparad. Spara den först.");
  const api = (deps.connect ?? defaultConnect)(token);
  const machines = await api.machines();
  await saveMachines(deps.db, source, machines);
  return { machines: machines.map((m) => ({ machineId: m.machineId, name: m.name })) };
}
