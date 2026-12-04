/**
 * Nayax Lynx API i cron (var femte minut, i /api/cron/awish före Awish-synken) och "Testa
 * anslutningen". Bara datakällor av typen 'nayax' med en sparad token (Vault). Utan token
 * görs ingenting. Se docs/nayax.md.
 *
 * lastSales har ingen tidsperiod: varje körning hämtar automatens senaste köp och läser in de
 * som inte redan finns (samma transaktions-id en gång). Läget sparas i
 * data_sources.config.nayax.lynx (lastOkAt, lastErrorAt, lastError utan hemligheter). Efter
 * 429 (Nayax ber oss vänta) hoppas källan över i fem minuter.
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
  readonly connect?: (token: string) => LynxApi;
  readonly now?: () => Date;
  /** Ingen ny automat efter den här tiden (ms sedan epoch). */
  readonly deadlineAt?: number;
}

export interface NayaxPollResult {
  readonly organizationId: string;
  readonly dataSourceId: string;
  readonly ok: boolean;
  readonly skipped: "no_token" | "backoff" | null;
  readonly message: string | null;
  readonly machines: number;
  readonly fetched: number;
  readonly summary: NayaxImportSummary | null;
}

const BACKOFF_MS = 5 * 60_000;
/** Cron: högst så här länge för alla Nayax-källor tillsammans. */
export const NAYAX_POLL_BUDGET_MS = 10_000;

function defaultConnect(token: string): LynxApi {
  const baseUrl = process.env.NAYAX_LYNX_BASE_URL?.trim() || undefined;
  return createLynxClient(token, { baseUrl });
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
 * `complete` är false när tidsgränsen avbröt innan varje automat hämtades.
 */
export async function fetchAndImport(
  deps: Pick<NayaxPollDeps, "db" | "now" | "deadlineAt">,
  source: SourceRow,
  api: LynxApi,
  label: string,
): Promise<{
  machines: LynxMachine[];
  complete: boolean;
  fetched: number;
  summary: NayaxImportSummary | null;
}> {
  const now = deps.now ?? (() => new Date());
  const machines = await api.machines();
  await saveMachines(deps.db, source, machines);
  const sales = [];
  let complete = true;
  for (const m of machines) {
    if (deps.deadlineAt !== undefined && now().getTime() > deps.deadlineAt) {
      complete = false;
      break;
    }
    sales.push(...(await api.lastSales(m.machineId)));
  }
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
  return { machines, complete, fetched: rows.length, summary };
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
  const api = (deps.connect ?? defaultConnect)(token);
  try {
    const { machines, complete, fetched, summary } = await fetchAndImport(
      deps,
      source,
      api,
      "Nayax API",
    );
    // lastOkAt betyder att varje automats köp hämtades (nayaxCoversMachine i ./reconcile.ts
    // skapar då inga preliminära order). En hämtning som tidsgränsen avbröt täcker inte
    // automaterna som inte hann hämtas: bara lastPartialAt.
    await writeLynxState(
      deps.db,
      source.id,
      complete
        ? {
            lastOkAt: now().toISOString(),
            lastError: null,
            lastErrorKind: null,
            machines: machines.length,
          }
        : { lastPartialAt: now().toISOString(), machines: machines.length },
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
      deps.deadlineAt !== undefined &&
      (deps.now ?? (() => new Date()))().getTime() > deps.deadlineAt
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
