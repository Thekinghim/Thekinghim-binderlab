/**
 * Synk från Awish officiella gRPC-API till Binderlab (docs/awish-api.md).
 *
 * Körs av /api/cron/awish (pg_cron var femte minut, alla aktiva awish_grpc-källor)
 * och av knappen "Synka nu" i Datakällor. Allt körs som systemrollen
 * (getServiceDb): organisation och datakälla kommer alltid ur data_sources-raden,
 * aldrig ur en begäran. Inloggningsuppgifterna läses ur Vault
 * (private.awish_read_credentials) och lämnar aldrig servern.
 *
 * En körning:
 * 1. Tar ett lås på källan (ett "lease" i data_sources.cursor, tre minuter), så att
 *    cron och "Synka nu" inte läser samtidigt.
 * 2. Hämtar automaterna (Machines) och orderna (Orders) enligt paging.ts: det
 *    senaste dygnet, eventuellt glapp, och första gången hela historiken över
 *    flera körningar.
 * 3. Tolkar orderna med adaptern (src/import/adapters/awish-grpc.ts) och skickar
 *    dem genom samma pipeline som en uppladdad fil, i en transaktion med samma
 *    lås per datakälla. Ordrar som redan finns i källan räknas som dubbletter utan
 *    att gå genom pipelinen igen. En betald order som redan finns i en annan
 *    Awish-källa i organisationen (en uppladdad CSV) med samma betaltid och belopp
 *    är samma försäljning och importeras inte (se docs/awish-api.md).
 * 4. Skapar en import (trigger 'schedule') bara när något nytt finns, uppdaterar
 *    källautomaterna (namn, maskinnummer), last_synced_at och läget.
 * 5. Sparar automaternas anslutning (Machines.is_online, status) per källautomat
 *    (@/analytics/health/connectivity: offline efter 20 minuter, mot fladder) och,
 *    högst en gång per dygn, Awish-kontots slutdag (Merchant.expired_at). Fel här
 *    stoppar inte synken av order.
 *
 * Om Awish krånglar (docs/operations.md): stegen automater → order → fack → slutdag körs var
 * för sig, och ett fel i ett steg stoppar inte de andra. Svarar Machines inte används
 * källans senast kända automater (anslutningen ändras inte, inga falska offlinelarm).
 * Facken och slutdagen har webbpanelen som reserv (./stock-web-fallback). Orderna har ingen
 * reserv: läget flyttas inte fram, så nästa körning hämtar det som missades. Varje steg
 * sparar sin väg i awish_path_health (./health) och i lastRun.steps. Källans `ok` betyder
 * som förut att orderna hämtades.
 */

import "server-only";

import { sql } from "drizzle-orm";

import {
  EMPTY_CONNECTIVITY,
  nextConnectivity,
  type ConnectivityState,
} from "@/analytics/health/connectivity";
import { powerHoursOf, type PowerHours } from "@/analytics/health/power";
import type { Db, Tx } from "@/db/client";
import {
  assertSecretRefInNamespace,
  latestInstantOf,
  mapAwishOrders,
  statusKind,
  type AwishGrpcMachine,
  type AwishGrpcOrder,
} from "@/import/adapters/awish-grpc";
import { sha256Hex } from "@/import/hash";
import { classify, commitClassification, type ImportSummary } from "@/import/pipeline";
import { awishSalesElsewhere, IMPORT_PIPELINE_VERSION } from "@/import/run-import";
import { runCustomerTargetsAsSystem } from "@/server/purchasing/customer-target";

import {
  AWISH_MIN_CALL_MS,
  AWISH_PER_PAGE,
  AwishApiError,
  awishClientConfigFromEnv,
  createAwishClient,
  type AwishApi,
  type AwishCallOptions,
  type AwishClientOptions,
  type AwishCredentials,
} from "./grpc-client";
import { merchantCheckDue, parseMerchantExpiry } from "./expiry";
import { collectOrders, parseCursor, type SyncCursor } from "./paging";
import {
  STOCK_DUE_MARGIN_MS,
  STOCK_SYNC_INTERVAL_MS,
  syncSourceStock,
  type AwishStockSummary,
} from "./stock";
import { machinesJustLow, type SlotBalance } from "./stock-drop";
import { isNonSaleVend } from "./stock-gap";
import { raiseOrderAttention, resolveOrderAttention, type OrderAttention } from "./order-attention";
import { openBreaker, recordPathResult, type AwishRoute } from "./health";
import {
  grpcProbe,
  PROBE_BUDGET_MS,
  PROBE_MACHINE_IDS,
  probeActive,
  webProbe,
  webProbeDue,
  type ProbeEntry,
} from "./probe";
import { webStockFallback, type StockFallback } from "./stock-web-fallback";
import type { AwishWebApi, AwishWebClientOptions } from "./web-client";

type Row = Record<string, unknown>;

/** Högst så många anrop till Orders per körning (20 order per sida). */
export const MAX_ORDER_PAGES = 50;
/** Högst så många sidor med automater. */
export const MAX_MACHINE_PAGES = 10;
/**
 * Hela körningen (alla källor i en cron-körning) får så här lång tid för anropen
 * till Awish. Varje anrops tidsgräns kortas till det som återstår, så att importen
 * hinner sparas långt innan funktionens maxDuration (60 s). Det som inte hanns med
 * fortsätter nästa körning.
 */
export const TIME_BUDGET_MS = 40_000;
/**
 * Varje steg i en källas körning får en egen del av tiden, så att ett Awish som hänger
 * (paketen försvinner, inget fel kommer) inte äter upp tiden för facken och reservvägen:
 * automaterna högst en fjärdedel, och för facken och slutdagen hålls minst 3/8 kvar.
 */
export const MACHINES_SHARE = 0.25;
export const STOCK_RESERVE_SHARE = 0.375;
/** Automaterna: ett försök får högst så här lång tid (ms). */
export const MACHINES_CALL_MS = 8_000;

/** En källa påbörjas inte med mindre tid kvar än så här (den tas nästa körning). */
export const MIN_SOURCE_MS = 8_000;
/** "Testa anslutningen": kort tidsgräns och inga nya försök, så att svaret kommer snabbt. */
export const TEST_DEADLINE_MS = 8_000;
/**
 * Låset på en källa (om en körning dör släpps det efter så här lång tid). Kortare än
 * cron-intervallet (fem minuter) och längre än en körning (maxDuration 60 s i
 * /api/cron/awish): körningar överlappar aldrig, och ett lås från en död körning är
 * släppt till nästa tick.
 */
export const LEASE_MS = 3 * 60_000;
/** Så många order som redan loggats (återbetald efter import, eller fel) kommer vi ihåg. */
const MAX_REFUND_REPORTED = 500;

export interface AwishSyncDeps {
  db: Db;
  now?: () => Date;
  /** Skapar klienten (testerna ger en låtsasserver). */
  connect?: (creds: AwishCredentials, options?: AwishConnectOptions) => AwishApi;
  maxPages?: number;
  timeBudgetMs?: number;
  /** Webbpanelens klient för reservvägen (testerna ger låtsas-panelen). */
  makeWebClient?: (options: AwishWebClientOptions) => AwishWebApi;
  /**
   * Felsökningen (tillfälligt, ./probe). Standard: på när klienten är den riktiga (ingen
   * `connect` given), av i testerna med låtsas-Awish.
   */
  probe?: boolean;
}

/** Tidsgränser som synken ger klienten (se grpc-client.ts). */
export type AwishConnectOptions = Pick<
  AwishClientOptions,
  "deadlineAt" | "clock" | "deadlineMs" | "maxAttempts"
>;

/** Synkens läge i data_sources.cursor (JSON-text; inga hemligheter). */
export interface AwishSyncState {
  v: 1;
  paging: SyncCursor;
  leaseUntil: string | null;
  lastRun: AwishLastRun | null;
  lastSuccessAt: string | null;
  /**
   * Misslyckade körningar i rad (0 efter en lyckad). Vakten larmar kritiskt vid tre i rad
   * eller 30 minuter utan lyckad hämtning (@/analytics/watch). Saknas i äldre lägen.
   */
  failures?: number;
  refundReported: string[];
  /**
   * Beloppsformatet som setts i källan: "decimal" när minst ett belopp med
   * decimalpunkt ("4.00") har kommit. Innan dess stoppas en körning som får ett
   * betalt belopp utan decimaler ("400"): det kan vara öre (dokumentationens
   * tabell säger "Int, unit cent") och skulle då bli 100 gånger för mycket.
   */
  amountFormat: "decimal" | null;
  /**
   * Senaste gången alla kopplade automaters fack lästes (Products). Cron läser saldot
   * högst var STOCK_SYNC_INTERVAL_MS; "Synka nu" läser alltid.
   */
  stockSyncedAt: string | null;
  /**
   * Senaste gången någon tryckte Uppdatera i Fyll på (readFillStock). Spärren per
   * organisation: högst en läsning per FILL_READ_INTERVAL_MS.
   */
  fillReadAt: string | null;
  /**
   * Uppdatera i Fyll på såg ett fack bli tomt (readFillStock). Den läsningen körs i
   * användarens anrop och larmar inte själv; nästa synk tar med det i `stockDropped` och
   * nollställer flaggan.
   */
  alertCheckDue?: boolean;
  /** Felsökning (tillfälligt, ./probe): senaste gången webbpanelens del av provet kördes. */
  probeWebAt?: string;
}

/** Ett steg i en körning: lyckades det, vilken väg, och felets art. */
export interface AwishSyncStep {
  ok: boolean;
  via: AwishRoute;
  errorKind?: string;
}

/** Stegen i en körning (var för sig: ett fel i ett steg stoppar inte de andra). */
export interface AwishSyncSteps {
  machines?: AwishSyncStep;
  orders?: AwishSyncStep;
  stock?: AwishSyncStep;
  merchant?: AwishSyncStep;
}

export interface AwishLastRun {
  at: string;
  ok: boolean;
  message: string | null;
  pages: number;
  fetched: number;
  imported: number;
  durationMs: number;
  trigger: "schedule" | "manual";
  /** Sidfälten som Awish skickade (total, per_page, last_page, has_more). */
  pagingFields?: string[];
  /** Saldot från Awish i den här körningen, om det lästes. */
  stock?: Pick<
    AwishStockSummary,
    | "machines"
    | "read"
    | "counts"
    | "warehouseOut"
    | "missingSales"
    | "failed"
    | "deferred"
    | "error"
    | "viaWeb"
  >;
  /** Stegen (automater, order, fack, kontots slutdag) var för sig. */
  steps?: AwishSyncSteps;
  /**
   * Felsökning: de nyaste orderna som Awish skickade (id, status, gratis, belopp, tid,
   * automat). Visar varför en försäljning inte importerades (t.ex. en okänd status).
   */
  newest?: Array<{
    id: string;
    status: string;
    isFree: boolean;
    amount: string;
    date: string;
    payTime: string | null;
    machineId: string;
  }>;
  /**
   * Felsökning (tillfälligt, ./probe, till 2026-12-06): Awishs svar efter 2026-12-04 13:50 UTC
   * från gRPC och webbpanelen, rensade och kortade.
   */
  probe?: Array<{ q: string; r: string }>;
}

export interface AwishSyncResult {
  organizationId: string;
  dataSourceId: string;
  ok: boolean;
  skipped: "locked" | "paused" | "archived" | "no_credentials" | "deferred" | null;
  message: string | null;
  importId: string | null;
  pages: number;
  fetched: number;
  summary: ImportSummary | null;
  otherSourceDuplicates: number;
  historyDone: boolean;
  /** Saldot från Awish (Products), om det lästes i körningen. */
  stock?: AwishStockSummary | null;
  /**
   * Automater där en titel just blev slut (eller nådde larmgränsen) i den här läsningen:
   * larmen ska utvärderas direkt (cron-routen). Tom eller saknas: inget nytt är slut.
   */
  stockDropped?: string[];
  /** Ett fack blev tomt vid Uppdatera i Fyll på sedan förra synken: utvärdera larmen. */
  alertCheckDue?: boolean;
}

export function parseState(text: unknown): AwishSyncState {
  let value: Record<string, unknown> = {};
  if (typeof text === "string" && text.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>;
    } catch {
      value = {};
    }
  }
  const lastRun = value.lastRun && typeof value.lastRun === "object" ? value.lastRun : null;
  return {
    v: 1,
    paging: parseCursor(value.paging),
    leaseUntil: typeof value.leaseUntil === "string" ? value.leaseUntil : null,
    lastRun: lastRun as AwishLastRun | null,
    lastSuccessAt: typeof value.lastSuccessAt === "string" ? value.lastSuccessAt : null,
    ...(Number.isInteger(value.failures) && Number(value.failures) > 0
      ? { failures: Number(value.failures) }
      : {}),
    refundReported: Array.isArray(value.refundReported)
      ? value.refundReported.filter((x): x is string => typeof x === "string")
      : [],
    amountFormat: value.amountFormat === "decimal" ? "decimal" : null,
    stockSyncedAt: typeof value.stockSyncedAt === "string" ? value.stockSyncedAt : null,
    fillReadAt: typeof value.fillReadAt === "string" ? value.fillReadAt : null,
    ...(value.alertCheckDue === true ? { alertCheckDue: true } : {}),
    ...(typeof value.probeWebAt === "string" ? { probeWebAt: value.probeWebAt } : {}),
  };
}

/**
 * Saldot i organisationens automater (per automat och titel) med larmgränsen. Läses före och
 * efter syncSourceStock: skillnaden säger vilka fack som just blev tomma (machinesJustLow).
 */
export async function readMachineBalances(
  db: Db | Tx,
  organizationId: string,
): Promise<SlotBalance[]> {
  const found = await query<{
    machine_id: string;
    title_id: string;
    quantity: number;
    alert_at: number | null;
  }>(
    db,
    sql`select l.machine_id::text as machine_id, sl.title_id::text as title_id,
               sl.quantity, a.alert_at_units as alert_at
        from public.stock_levels sl
        join public.stock_locations l
          on l.organization_id = sl.organization_id and l.id = sl.location_id
        left join public.slot_alerts a
          on a.organization_id = sl.organization_id and a.machine_id = l.machine_id
         and a.title_id = sl.title_id
        where sl.organization_id = ${organizationId}::uuid and l.machine_id is not null`,
  );
  return found.map((r) => ({
    machineId: r.machine_id,
    titleId: r.title_id,
    onHand: Number(r.quantity),
    alertAt: r.alert_at === null ? null : Number(r.alert_at),
  }));
}

/** Saldot i automaterna, eller null när det inte går att läsa (jämförelsen hoppas då över). */
async function balancesOrNull(
  db: Db,
  organizationId: string,
  when: string,
): Promise<SlotBalance[] | null> {
  try {
    return await readMachineBalances(db, organizationId);
  } catch (error) {
    console.error(`[awish] saldot ${when} kunde inte läsas`, error);
    return null;
  }
}

/**
 * Automaterna där en titel just blev slut sedan `before` lästes. Jämförelsen får aldrig
 * stoppa synken: går saldot inte att läsa blir svaret tomt.
 */
async function droppedSince(
  db: Db,
  organizationId: string,
  before: SlotBalance[] | null,
): Promise<string[]> {
  if (before === null) return [];
  const after = await balancesOrNull(db, organizationId, "efter läsningen");
  return after === null ? [] : machinesJustLow(before, after);
}

/**
 * syncSourceStock med jämförelse före och efter (Uppdatera i Fyll på, som inte läser order):
 * vilka automater fick just en titel som är slut?
 */
async function syncStockWatchingDrops(
  db: Db,
  api: AwishApi,
  source: { id: string; organization_id: string },
  opts: {
    now: () => Date;
    deadlineAt: number;
    fallback?: StockFallback | null;
    interactive?: boolean;
  },
): Promise<{ stock: AwishStockSummary; dropped: string[] }> {
  const before = await balancesOrNull(db, source.organization_id, "före läsningen");
  const stock = await syncSourceStock(db, api, source, opts);
  const dropped = stock.counts > 0 ? await droppedSince(db, source.organization_id, before) : [];
  return { stock, dropped };
}

/**
 * Ska saldot läsas i den här körningen? Alltid vid "Synka nu", annars när det gått
 * STOCK_SYNC_INTERVAL_MS sedan förra gången (minus STOCK_DUE_MARGIN_MS för cron-tickens
 * ojämna takt) eller saldot aldrig har lästs. Med cron var femte minut läses saldot i
 * varje schemalagd körning; en körning strax efter "Synka nu" (under 2,5 min) läser inte
 * om det.
 */
export function stockDue(
  state: Pick<AwishSyncState, "stockSyncedAt">,
  trigger: "schedule" | "manual",
  now: Date,
): boolean {
  if (trigger === "manual" || state.stockSyncedAt === null) return true;
  const last = Date.parse(state.stockSyncedAt);
  return (
    !Number.isFinite(last) || now.getTime() - last >= STOCK_SYNC_INTERVAL_MS - STOCK_DUE_MARGIN_MS
  );
}

async function query<T extends Row>(tx: Tx | Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

interface SourceRow {
  id: string;
  organization_id: string;
  name: string;
  status: string;
  archived_at: unknown;
  org_archived_at: unknown;
  source_timezone: string;
  org_timezone: string;
  secret_ref: string | null;
  cursor: string | null;
  awish_merchant_checked_at: Date | string | null;
}

async function loadSource(db: Db, dataSourceId: string): Promise<SourceRow | undefined> {
  const [row] = await query<SourceRow & Row>(
    db,
    sql`select ds.id, ds.organization_id, ds.name, ds.status::text as status, ds.archived_at,
               o.archived_at as org_archived_at, ds.source_timezone, o.timezone as org_timezone,
               ds.secret_ref, ds.cursor, ds.awish_merchant_checked_at
        from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.id = ${dataSourceId}::uuid and ds.provider = 'awish_grpc'`,
  );
  return row;
}

/** Inloggningsuppgifterna ur Vault (systemrollen). null = inte sparade. */
export async function readCredentials(
  db: Db,
  source: { id: string; organization_id: string; secret_ref: string | null },
): Promise<AwishCredentials | null> {
  if (!source.secret_ref) return null;
  assertSecretRefInNamespace(source.organization_id, source.secret_ref);
  const [row] = await query<{ creds: unknown }>(
    db,
    sql`select private.awish_read_credentials(${source.id}::uuid) as creds`,
  );
  const c = (row?.creds ?? null) as Record<string, unknown> | null;
  if (
    !c ||
    typeof c.appId !== "string" ||
    typeof c.appSecret !== "string" ||
    typeof c.appKey !== "string"
  ) {
    return null;
  }
  return { appId: c.appId, appSecret: c.appSecret, appKey: c.appKey };
}

function defaultConnect(creds: AwishCredentials, options: AwishConnectOptions = {}): AwishApi {
  return createAwishClient(creds, { ...awishClientConfigFromEnv(), ...options });
}

/** Skriver läget om det inte har ändrats av någon annan sedan `expected` lästes. */
async function writeState(
  db: Db | Tx,
  source: { id: string; organization_id: string },
  state: AwishSyncState,
  expected?: string | null,
): Promise<boolean> {
  const text = JSON.stringify(state);
  const updated = await query<{ id: string }>(
    db,
    expected === undefined
      ? sql`update public.data_sources set cursor = ${text}
            where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid
            returning id`
      : sql`update public.data_sources set cursor = ${text}
            where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid
              and cursor is not distinct from ${expected}
            returning id`,
  );
  return updated.length > 0;
}

/** Högsta Awish-id (som tal) som redan finns i källan. */
async function maxKnownId(tx: Db, source: SourceRow): Promise<string | null> {
  const [row] = await query<{ max: string | null }>(
    tx,
    sql`select max(o.external_id::numeric)::text as max
        from public.orders o
        where o.organization_id = ${source.organization_id}::uuid
          and o.data_source_id = ${source.id}::uuid
          and o.external_id ~ '^[0-9]{1,30}$'`,
  );
  return row?.max ?? null;
}

/** En automat ur Machines: det adaptern behöver plus anslutningen. */
export interface FetchedMachine extends AwishGrpcMachine {
  isOnline: boolean;
  status: string;
}

/**
 * Alla automater (högst MAX_MACHINE_PAGES sidor). Antalet sidor som i paging.ts:
 * last_page, annars total, annars has_more, annars tills en sida inte är full.
 */
export async function fetchMachines(
  api: AwishApi,
  call?: AwishCallOptions,
): Promise<FetchedMachine[]> {
  const all: FetchedMachine[] = [];
  let perPage: number | null = null;
  for (let page = 1; page <= MAX_MACHINE_PAGES; page += 1) {
    const res = await api.machines({ currentPage: page, perPage: AWISH_PER_PAGE }, call);
    all.push(
      ...res.items.map((m) => ({
        id: m.id,
        name: m.name,
        machineNo: m.machineNo,
        isOnline: m.isOnline,
        status: m.status,
      })),
    );
    if (res.items.length === 0) break;
    perPage ??= res.perPage && res.perPage > 0 ? res.perPage : res.items.length;
    const last =
      res.lastPage !== null && res.lastPage > 0
        ? res.lastPage
        : res.total !== null && res.total > 0
          ? Math.ceil(res.total / perPage)
          : null;
    if (last !== null) {
      if (page >= last) break;
    } else if (res.hasMore === false || res.items.length < perPage) {
      break;
    }
  }
  return all;
}

/** Belopp utan decimalpunkt ("400") på en betald order. */
function integerPaidAmount(orders: readonly AwishGrpcOrder[]): AwishGrpcOrder | undefined {
  return orders.find(
    (o) => statusKind(o.status) === "paid" && !o.isFree && /^\s*\d+\s*$/.test(o.amount),
  );
}

/** Fel som stoppar en körning med ett eget meddelande (läget sparas inte). */
/** Felet när Orders inte svarade inom tidsgränsen och ingen sida lästes. */
export const NO_ORDERS_IN_TIME =
  "Awish svarade inte i tid när orderna skulle hämtas. Inga order hämtades.";

class AwishSyncStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwishSyncStop";
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof AwishSyncStop) return error.message;
  if (error instanceof AwishApiError) return error.message;
  if (error instanceof Error && error.name === "ImportValidationError") return error.message;
  return "Binderlab kunde inte spara orderna från Awish. Synken försöker igen om fem minuter.";
}

/**
 * Synkar en datakälla av typen awish_grpc. Kastar inte för fel från Awish eller
 * importen: resultatet har ok=false och meddelandet, och läget sparas.
 */
export async function syncAwishSource(
  deps: AwishSyncDeps,
  input: {
    dataSourceId: string;
    trigger?: "schedule" | "manual";
    actorUserId?: string | null;
    /** Absolut tidpunkt (ms) då anropen till Awish måste vara klara (syncAllAwishSources). */
    deadlineAt?: number;
  },
): Promise<AwishSyncResult> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const deadlineAt = input.deadlineAt ?? started.getTime() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);
  const trigger = input.trigger ?? "schedule";
  const source = await loadSource(deps.db, input.dataSourceId);
  const base = {
    organizationId: source?.organization_id ?? "",
    dataSourceId: input.dataSourceId,
    importId: null,
    pages: 0,
    fetched: 0,
    summary: null,
    otherSourceDuplicates: 0,
  };
  if (!source || source.archived_at !== null || source.org_archived_at !== null) {
    return {
      ...base,
      ok: false,
      skipped: "archived",
      message: "Datakällan finns inte eller är arkiverad.",
      historyDone: false,
    };
  }
  const before = parseState(source.cursor);
  if (source.status === "paused") {
    return {
      ...base,
      ok: true,
      skipped: "paused",
      message: "Datakällan är pausad.",
      historyDone: before.paging.historyDone,
    };
  }
  if (before.leaseUntil && Date.parse(before.leaseUntil) > started.getTime()) {
    return {
      ...base,
      ok: true,
      skipped: "locked",
      message: "En synk pågår redan.",
      historyDone: before.paging.historyDone,
    };
  }
  const leased: AwishSyncState = {
    ...before,
    leaseUntil: new Date(started.getTime() + LEASE_MS).toISOString(),
  };
  const leasedText = JSON.stringify(leased);
  if (!(await writeState(deps.db, source, leased, source.cursor))) {
    return {
      ...base,
      ok: true,
      skipped: "locked",
      message: "En synk pågår redan.",
      historyDone: before.paging.historyDone,
    };
  }

  // Orderna som Awish skickade i den här körningen (för lastRun.newest).
  let seenOrders: AwishGrpcOrder[] = [];
  // Felsökning (tillfälligt, ./probe): svaren och när webbpanelens del senast kördes.
  const probe: ProbeEntry[] = [];
  let probeWebAt: string | undefined = before.probeWebAt;
  const finish = async (
    result: Omit<AwishSyncResult, "organizationId" | "dataSourceId" | "skipped">,
    paging: SyncCursor,
    refundReported: string[],
    extra: {
      amountFormat?: "decimal" | null;
      pagingFields?: string[];
      stock?: AwishStockSummary | null;
      steps?: AwishSyncSteps;
    } = {},
  ): Promise<AwishSyncResult> => {
    const newest = newestForLog(seenOrders);
    const at = now();
    const lastRun: AwishLastRun = {
      at: at.toISOString(),
      ok: result.ok,
      message: result.message,
      pages: result.pages,
      fetched: result.fetched,
      imported: result.summary?.new ?? 0,
      durationMs: at.getTime() - started.getTime(),
      trigger,
      ...(extra.pagingFields ? { pagingFields: extra.pagingFields } : {}),
      ...(extra.stock
        ? {
            stock: {
              machines: extra.stock.machines,
              read: extra.stock.read,
              counts: extra.stock.counts,
              warehouseOut: extra.stock.warehouseOut ?? 0,
              failed: extra.stock.failed,
              deferred: extra.stock.deferred,
              ...(extra.stock.viaWeb ? { viaWeb: extra.stock.viaWeb } : {}),
              ...(extra.stock.missingSales ? { missingSales: extra.stock.missingSales } : {}),
              ...(extra.stock.error ? { error: extra.stock.error } : {}),
            },
          }
        : {}),
      ...(extra.steps && Object.keys(extra.steps).length > 0 ? { steps: extra.steps } : {}),
      ...(newest.length > 0 ? { newest } : {}),
      ...(probe.length > 0 ? { probe } : {}),
    };
    const state: AwishSyncState = {
      v: 1,
      paging,
      leaseUntil: null,
      lastRun,
      lastSuccessAt: result.ok ? at.toISOString() : before.lastSuccessAt,
      ...(result.ok ? {} : { failures: (before.failures ?? 0) + 1 }),
      refundReported: refundReported.slice(-MAX_REFUND_REPORTED),
      amountFormat: extra.amountFormat ?? before.amountFormat,
      // Alla automater lästa: nästa läsning om STOCK_SYNC_INTERVAL_MS. Annars fortsätter
      // nästa körning med dem som lästes längst sedan.
      stockSyncedAt:
        extra.stock && extra.stock.deferred === 0 && extra.stock.failed === 0
          ? extra.stock.at
          : before.stockSyncedAt,
      fillReadAt: before.fillReadAt,
      ...(probeWebAt !== undefined ? { probeWebAt } : {}),
      // "Synka nu" svarar den som tryckte och startar inga larm: flaggan (och det som just
      // blev slut i den här körningen) sparas till nästa schemalagda synk. I en schemalagd
      // körning tas flaggan inte med: den rapporteras i resultatet nedan och är förbrukad.
      ...(trigger === "manual" &&
      (before.alertCheckDue === true || (result.stockDropped?.length ?? 0) > 0)
        ? { alertCheckDue: true }
        : {}),
    };
    // Flaggan från Uppdatera i Fyll på eller Synka nu: följer med resultatet en gång, även
    // när orderna misslyckades (cron-routen utvärderar larmen ändå).
    const flagged =
      trigger !== "manual" && before.alertCheckDue === true ? { alertCheckDue: true } : {};
    try {
      // Bara om läget är det vi låste med. Har någon sparat ett nytt AppId under
      // körningen (läget nollställt) skrivs inte det gamla kontots sidor tillbaka;
      // då sparas bara senaste körningen ovanpå det nya läget.
      if (!(await writeState(deps.db, source, state, leasedText))) {
        const [current] = await query<{ cursor: string | null }>(
          deps.db,
          sql`select cursor from public.data_sources
              where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid`,
        );
        const fresh = parseState(current?.cursor ?? null);
        await writeState(
          deps.db,
          source,
          { ...fresh, leaseUntil: null, lastRun },
          current?.cursor ?? null,
        );
        return {
          ...result,
          ...flagged,
          organizationId: source.organization_id,
          dataSourceId: source.id,
          skipped: null,
        };
      }
      if (result.ok) {
        await deps.db.execute(
          sql`update public.data_sources set last_synced_at = now()
              where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid`,
        );
      }
    } catch (error) {
      console.error("[awish] läget kunde inte sparas", error);
    }
    return {
      ...result,
      ...flagged,
      organizationId: source.organization_id,
      dataSourceId: source.id,
      skipped: null,
    };
  };

  let creds: AwishCredentials | null;
  try {
    creds = await readCredentials(deps.db, source);
  } catch (error) {
    return finish(
      { ...base, ok: false, message: errorMessage(error), historyDone: false },
      before.paging,
      before.refundReported,
    );
  }
  if (!creds) {
    const r = await finish(
      {
        ...base,
        ok: false,
        message: "AppId, AppSecret och AppKey är inte sparade. Spara dem under Datakällor.",
        historyDone: before.paging.historyDone,
      },
      before.paging,
      before.refundReported,
    );
    return { ...r, skipped: "no_credentials" };
  }

  const clock = () => now().getTime();
  const api = (deps.connect ?? defaultConnect)(creds, { deadlineAt, clock });
  // Reservvägen (webbpanelen) för facken och kontots slutdag: loggar in högst en gång.
  const fallback = webStockFallback(deps.db, source.organization_id, {
    deadlineAt,
    now,
    ...(deps.makeWebClient ? { makeClient: deps.makeWebClient } : {}),
  });
  const steps: AwishSyncSteps = {};
  // Stegens egna tidsgränser (se MACHINES_SHARE): facken och reservvägen får alltid tid.
  const runMs = Math.max(0, deadlineAt - clock());
  const ordersUntil = deadlineAt - Math.round(runMs * STOCK_RESERVE_SHARE);
  const machinesUntil = Math.min(ordersUntil, clock() + Math.round(runMs * MACHINES_SHARE));
  const machinesCall = { stepLeftMs: () => machinesUntil - clock(), timeoutMs: MACHINES_CALL_MS };
  /** Svarar Awish Open API inte alls (hänger eller nere) i den här körningen? */
  let grpcErrorsInRow = 0;
  const grpcStepFailed = (error: unknown) => {
    if (
      (error instanceof AwishApiError &&
        (error.kind === "timeout" || error.kind === "unavailable" || error.kind === "server")) ||
      (error instanceof AwishSyncStop && error.message === NO_ORDERS_IN_TIME)
    ) {
      grpcErrorsInRow += 1;
    }
  };
  const record = (path: "machines" | "orders", route: AwishRoute, ok: boolean, error?: unknown) =>
    recordPathResult(deps.db, {
      organizationId: source.organization_id,
      dataSourceId: source.id,
      path,
      route,
      ok,
      error,
      now: now(),
    });
  let pages = 0;
  let fetched = 0;
  try {
    // 1. Automaterna. Svarar Machines inte används listan som redan finns i källan, så att
    // order, fack och slutdag ändå läses. Anslutningen (online/offline) ändras då inte: inga
    // falska offlinelarm, och Drift visar senast kända läge.
    const saveMachinesConnectivity = async (list: readonly FetchedMachine[]) => {
      try {
        return await saveConnectivity(deps.db, source, list, now());
      } catch (error) {
        console.error("[awish] anslutningen kunde inte sparas", error);
        return new Set<string>();
      }
    };
    let machines: FetchedMachine[];
    let machinesFresh = false;
    let connectivitySaved = new Set<string>();
    try {
      machines = await fetchMachines(api, machinesCall);
      machinesFresh = true;
      // Anslutningen per automat, före orderna: ett fel eller stopp i orderna får inte tysta
      // offlinelarmet.
      connectivitySaved = await saveMachinesConnectivity(machines);
      steps.machines = { ok: true, via: "open_api" };
      await record("machines", "open_api", true);
    } catch (error) {
      grpcStepFailed(error);
      machines = await knownMachines(deps.db, source);
      steps.machines = { ok: false, via: "senast_kanda", errorKind: kindOf(error) };
      if (!isBudget(error)) {
        console.warn(
          `[awish] automaterna kunde inte läsas (${kindOf(error)}); senast kända används`,
        );
        await record("machines", "senast_kanda", false, error);
      }
    }

    // 2. Orderna. Ett fel här stoppar inte facken eller slutdagen; läget (sidorna) flyttas
    // inte fram, så nästa körning hämtar det som missades.
    let ordersError: unknown = null;
    let collected: Awaited<ReturnType<typeof collectOrders>> | null = null;
    let outcome: ImportOutcome | null = null;
    let amountFormat: "decimal" | null = before.amountFormat;
    let balancesBefore: SlotBalance[] | null = null;
    try {
      const known = await maxKnownId(deps.db, source);
      collected = await collectOrders({
        fetchPage: async (page) => {
          const res = await api.orders(
            { currentPage: page, perPage: AWISH_PER_PAGE },
            { stepLeftMs: () => ordersUntil - clock() },
          );
          return {
            items: res.items,
            total: res.total,
            perPage: res.perPage,
            lastPage: res.lastPage,
            hasMore: res.hasMore,
          };
        },
        cursor: before.paging,
        maxKnownId: known,
        now: started,
        sourceTimezone: source.source_timezone,
        maxPages: deps.maxPages ?? MAX_ORDER_PAGES,
        deadlineAt: ordersUntil,
        clock,
        // Körningens tid, eller orderstegets egen tid, tog slut: det som hanns med sparas.
        isOutOfTime: (e) =>
          e instanceof AwishApiError &&
          (e.kind === "budget" ||
            (e.kind === "timeout" && clock() >= ordersUntil - AWISH_MIN_CALL_MS)),
      });
      pages = collected.pages;
      fetched = collected.orders.length;
      seenOrders = collected.orders;
      // Ingen sida med order lästes (anropet tog slut på tid): det är ett fel, inte en lyckad
      // hämtning av noll order. Annars flyttas "senast hämtat" fram och allt ser färskt ut
      // medan försäljningen står still. Automaternas anslutning är redan sparad ovan.
      if (collected.pages === 0 && collected.budgetExhausted) {
        throw new AwishSyncStop(NO_ORDERS_IN_TIME);
      }

      // Beloppsformatet: så länge inget belopp med decimalpunkt har setts i källan
      // stoppas körningen på ett betalt heltalsbelopp (kan vara öre, se AwishSyncState).
      amountFormat =
        before.amountFormat ??
        (collected.orders.some((o) => /^\s*\d+\.\d+\s*$/.test(o.amount)) ? "decimal" : null);
      const integer = amountFormat === null ? integerPaidAmount(collected.orders) : undefined;
      if (integer) {
        throw new AwishSyncStop(
          `Awish skickade beloppet "${integer.amount.trim().slice(0, 20)}" utan decimaler (order ${integer.id}). ` +
            "Det är inte bekräftat om det är kronor eller öre, så inget importerades. Se docs/awish-api.md (Belopp).",
        );
      }

      // Saldot FÖRE orderna: varje såld order drar ett pack direkt (stock_events 'sale'), så
      // det är oftast orderna, inte läsningen av facken, som tar ett fack till 0. Läses saldot
      // först efter orderna är facket redan tomt och ingenting ser ut att ha ändrats.
      balancesBefore = await balancesOrNull(deps.db, source.organization_id, "före synken");
      outcome = await importOrders(deps.db, source, {
        orders: collected.orders,
        machines,
        refundReported: before.refundReported,
        actorUserId: input.actorUserId ?? null,
        trigger,
        pages,
      });

      // Order att hantera för hand (återbetald efter importen, betald men oläslig): ett larm
      // per order som står kvar i Att göra tills den är hanterad. De hanterade stängs.
      await raiseOrderAttention(deps.db, source, outcome.attention, now());
      await resolveOrderAttention(deps.db, source.organization_id, {
        sourceId: source.id,
        now: now(),
      });

      // Automater som importen just skapade får sitt läge nu.
      if (machinesFresh) {
        await saveMachinesConnectivity(machines.filter((m) => !connectivitySaved.has(m.id)));
      }
      steps.orders = { ok: true, via: "open_api" };
      await record("orders", "open_api", true);
    } catch (error) {
      ordersError = error;
      grpcStepFailed(error);
      if (!(error instanceof AwishApiError) && !(error instanceof AwishSyncStop)) {
        console.error("[awish] orderna kunde inte hämtas", error);
      }
      steps.orders = { ok: false, via: "senast_kanda", errorKind: kindOf(error) };
      await record("orders", "senast_kanda", false, error);
    }

    // 3. Saldot i automaterna (Products, reserv: webbpanelen) med den tid som är kvar. Ett fel
    // här stoppar inte synken av order: det loggas och läses om nästa gång.
    let stock: AwishStockSummary | null = null;
    const readStock = stockDue(before, trigger, started);
    // Orderna felade innan saldot lästes: jämförelsen för "just slut" utgår från saldot nu.
    const baseline =
      balancesBefore ??
      (readStock ? await balancesOrNull(deps.db, source.organization_id, "före facken") : null);
    if (readStock) {
      try {
        stock = await syncSourceStock(deps.db, api, source, {
          now,
          deadlineAt,
          fallback,
          verifyWebIds: true,
          // Automaterna och orderna svarade inte (hänger, nere): facken går direkt till
          // webbpanelen i stället för att vänta på samma Open API en gång till.
          grpcErrorsBefore: grpcErrorsInRow,
          // Saknade köp (./stock-gap): bara när orderna lästes färdigt i den här körningen
          // (de nyaste orderna, huvudet). Annars kan en minskning vara en vanlig order som
          // inte hunnit hämtas.
          detectGaps:
            ordersError === null &&
            outcome !== null &&
            collected !== null &&
            collected.headComplete,
          // Testköp, hämtkoder och gratisköp sänker saldot utan att vara försäljning.
          nonSaleVends: (collected?.orders ?? []).filter(isNonSaleVend).map((o) => ({
            machineId: o.machineId,
            at: latestInstantOf(o, source.source_timezone),
          })),
        });
        steps.stock = stockStep(stock);
      } catch (error) {
        console.error("[awish] saldot kunde inte läsas", error);
        steps.stock = { ok: false, via: "senast_kanda", errorKind: kindOf(error) };
      }
      // Målandelen: pris mot kund följer priset i automaterna (gör inget när den är av eller
      // för demo; ett fel loggas och stoppar inte synken).
      if (stock && stock.read > 0) {
        await runCustomerTargetsAsSystem(deps.db, source.organization_id, { now: now() });
      }
    }
    // Jämförs efter både orderna och facken: Awish är facit, så en order som drog saldot
    // till 0 men där facket visar sig ha pack kvar larmar inte.
    const stockDropped =
      (outcome?.summary?.new ?? 0) > 0 || (stock?.counts ?? 0) > 0 || (stock?.missingSales ?? 0) > 0
        ? await droppedSince(deps.db, source.organization_id, baseline)
        : [];
    // 4. Awish-kontots slutdag, högst en gång per dygn (reserv: webbpanelens Profile).
    const merchant = await refreshMerchantExpiry(deps.db, api, source, now(), {
      webExpiry: fallback.merchantExpiry,
    });
    if (merchant !== null) steps.merchant = merchant;

    // 5. Felsökning (tillfälligt, till 2026-12-06): letar efter data hos Awish efter
    // 2026-12-04 13:50 UTC. Bara läsningar, högst PROBE_BUDGET_MS, kastar aldrig.
    // Bara källan med våra automater: andra organisationers Awish-konton provas inte (och
    // deras webbinloggning används inte).
    const probeMachines: readonly number[] = PROBE_MACHINE_IDS;
    if (
      (deps.probe ?? deps.connect === undefined) &&
      probeActive(now()) &&
      machines.some((m) => probeMachines.includes(Number(m.id)))
    ) {
      const out = await runProbe({
        api,
        fallback,
        db: deps.db,
        source,
        now,
        clock,
        deadlineAt,
        seenOrders,
        lastWebAt: before.probeWebAt,
      });
      probe.push(...out.entries);
      if (out.webAt) probeWebAt = out.webAt;
    }

    if (ordersError !== null || !collected || !outcome) {
      return finish(
        {
          ...base,
          ok: false,
          message: errorMessage(ordersError),
          pages,
          fetched,
          historyDone: before.paging.historyDone,
          stock,
          stockDropped,
        },
        before.paging,
        before.refundReported,
        { stock, steps },
      );
    }
    return finish(
      {
        ok: true,
        message: null,
        importId: outcome.importId,
        pages,
        fetched,
        summary: outcome.summary,
        otherSourceDuplicates: outcome.otherSourceDuplicates,
        historyDone: collected.cursor.historyDone,
        stock,
        stockDropped,
      },
      collected.cursor,
      outcome.refundReported,
      { amountFormat, pagingFields: collected.pagingFields, stock, steps },
    );
  } catch (error) {
    if (!(error instanceof AwishApiError) && !(error instanceof AwishSyncStop)) {
      console.error("[awish] synken misslyckades", error);
    }
    return finish(
      {
        ...base,
        ok: false,
        message: errorMessage(error),
        pages,
        fetched,
        historyDone: before.paging.historyDone,
      },
      before.paging,
      before.refundReported,
      { steps },
    );
  } finally {
    api.close();
  }
}

/**
 * Felsökningen (./probe): gRPC-delen varje körning, webbpanelens del högst var 30:e minut och
 * bara med sparad webbinloggning och stängd brytare (högst en inloggning). Kastar aldrig.
 */
async function runProbe(input: {
  api: AwishApi;
  fallback: StockFallback;
  db: Db;
  source: SourceRow;
  now: () => Date;
  clock: () => number;
  deadlineAt: number;
  seenOrders: readonly AwishGrpcOrder[];
  lastWebAt: string | undefined;
}): Promise<{ entries: ProbeEntry[]; webAt: string | null }> {
  const entries: ProbeEntry[] = [];
  let webAt: string | null = null;
  try {
    const until = Math.min(input.clock() + PROBE_BUDGET_MS, input.deadlineAt - 1_000);
    const left = () => until - input.clock();
    if (left() < 1_000) return { entries: [{ q: "prov", r: "ingen tid kvar" }], webAt };
    let top: number | null = null;
    const seen = input.seenOrders.map((o) => Number(o.id)).filter(Number.isSafeInteger);
    if (seen.length > 0) top = Math.max(...seen);
    else {
      try {
        const known = Number(await maxKnownId(input.db, input.source));
        top = Number.isSafeInteger(known) && known > 0 ? known : null;
      } catch {
        top = null;
      }
    }
    const grpcPart = grpcProbe({ api: input.api, topOrderId: top, left }).catch(
      (error: unknown): ProbeEntry[] => [{ q: "grpc", r: kindOf(error) }],
    );
    const webPart = (async (): Promise<ProbeEntry[]> => {
      if (!webProbeDue(input.now(), input.lastWebAt)) {
        return [{ q: "web", r: `nästa tidigast 30 min efter ${input.lastWebAt ?? "-"}` }];
      }
      const handle = input.fallback.probeWeb ? await input.fallback.probeWeb() : null;
      const res = await webProbe({
        open: async () => (handle ? handle.open() : null),
        onSigninFailed: async (error) => {
          // Nekad inloggning: brytaren öppnas (6 h), så att ingen ny inloggning görs.
          if (
            handle &&
            error instanceof AwishApiError &&
            (error.kind === "auth" || error.kind === "changed" || error.kind === "rate_limited")
          ) {
            await openBreaker(
              input.db,
              handle.sourceId,
              "stock",
              "webbpanelen",
              error.kind,
              input.now(),
            );
          }
        },
        now: input.now(),
        left,
      });
      if (res.attempted) webAt = input.now().toISOString();
      return res.entries;
    })().catch((error: unknown): ProbeEntry[] => [{ q: "web", r: kindOf(error) }]);
    const [g, w] = await Promise.all([grpcPart, webPart]);
    entries.push(...g, ...w);
  } catch (error) {
    entries.push({ q: "prov", r: kindOf(error) });
  }
  return { entries, webAt };
}

/** De tolv nyaste orderna (högst id först) för lastRun.newest. */
function newestForLog(orders: readonly AwishGrpcOrder[]): NonNullable<AwishLastRun["newest"]> {
  return [...orders]
    .sort((a, b) => Number(b.id) - Number(a.id) || b.id.localeCompare(a.id))
    .slice(0, 12)
    .map((o) => ({
      id: o.id,
      status: o.status,
      isFree: o.isFree,
      amount: o.amount,
      date: o.date,
      payTime: o.payTime,
      machineId: o.machineId,
    }));
}

function isBudget(error: unknown): boolean {
  return error instanceof AwishApiError && error.kind === "budget";
}

/** Felets art för lastRun.steps (inga texter). */
function kindOf(error: unknown): string {
  if (error instanceof AwishApiError) return error.kind;
  if (error instanceof AwishSyncStop) return "stopp";
  return "internt";
}

/** Facksteget ur sammanfattningen: vilken väg, och lyckades minst en automat? */
export function stockStep(stock: AwishStockSummary): AwishSyncStep {
  if (stock.machines === 0) return { ok: true, via: "open_api" };
  if (stock.read === 0) {
    const kind = /^awish: (\S+)/.exec(stock.error ?? "")?.[1];
    return {
      ok: stock.failed === 0,
      via: "senast_kanda",
      ...(kind ? { errorKind: kind } : stock.failed > 0 ? { errorKind: "spara" } : {}),
    };
  }
  return { ok: true, via: (stock.viaWeb ?? 0) > 0 ? "webbpanelen" : "open_api" };
}

/**
 * Källans automater som de senast lästes (source_machines), när Machines inte svarar. Inget
 * om anslutningen: den lämnas orörd.
 */
async function knownMachines(
  db: Db,
  source: { id: string; organization_id: string },
): Promise<FetchedMachine[]> {
  try {
    const found = await query<{
      external_id: string;
      external_name: string | null;
      external_device_no: string | null;
    }>(
      db,
      sql`select external_id, external_name, external_device_no from public.source_machines
          where organization_id = ${source.organization_id}::uuid
            and data_source_id = ${source.id}::uuid`,
    );
    return found.map((r) => ({
      id: r.external_id,
      name: r.external_name ?? "",
      machineNo: r.external_device_no ?? "",
      isOnline: false,
      status: "",
    }));
  } catch (error) {
    console.error("[awish] källans automater kunde inte läsas", error);
    return [];
  }
}

/** Uppdatera i Fyll på: högst en läsning av facken per organisation så här ofta. */
export const FILL_READ_INTERVAL_MS = 20_000;
/** Uppdatera i Fyll på: anropen till Awish får så här lång tid (kort, påfyllaren väntar). */
export const FILL_READ_DEADLINE_MS = 8_000;

/**
 * Får facken läsas nu (Uppdatera i Fyll på)? Nej om någon i organisationen läste för
 * mindre än `minMs` sedan. En tidpunkt långt i framtiden (fel klocka) spärrar inte.
 */
export function fillReadDue(
  state: Pick<AwishSyncState, "fillReadAt">,
  now: Date,
  minMs: number = FILL_READ_INTERVAL_MS,
): boolean {
  if (state.fillReadAt === null) return true;
  const last = Date.parse(state.fillReadAt);
  if (!Number.isFinite(last)) return true;
  const age = now.getTime() - last;
  return age >= minMs || age < -minMs;
}

export interface FillReadResult {
  /**
   * read: alla kopplade automater lästa. partial: några lästes inte (fel eller tiden
   * tog slut). failed: ingen kunde läsas. throttled: någon läste nyss. busy: en synk
   * pågår redan (den läser facken själv). paused/no_credentials/archived: ingen läsning.
   */
  status:
    "read" | "partial" | "failed" | "throttled" | "busy" | "paused" | "no_credentials" | "archived";
  stock: AwishStockSummary | null;
  /**
   * Lästes facken från Awish nu (minst en automat)? false: spärrat, upptaget, fel eller ingen
   * läsning; sidan visar då "Läst HH:MM" (senaste läsningen), inte "Uppdaterat".
   */
  read: boolean;
  /** Vägen: Open API, webbpanelen (reservvägen) eller senast kända (inget lästes nu). */
  via: "open_api" | "webbpanelen" | "senast_kanda";
}

function fillResult(
  status: FillReadResult["status"],
  stock: AwishStockSummary | null,
): FillReadResult {
  const read = stock !== null && stock.read > 0;
  return {
    status,
    stock,
    read,
    via: !read ? "senast_kanda" : (stock.viaWeb ?? 0) > 0 ? "webbpanelen" : "open_api",
  };
}

/**
 * Läser bara facken (Products) för källans kopplade automater, nu: Uppdatera i Fyll på.
 * Samma läsning som synken (syncSourceStock), utan order och utan Machines. Spärras per
 * organisation (fillReadAt i läget, FILL_READ_INTERVAL_MS) och tar samma lås som synken,
 * så att cron, "Synka nu" och flera telefoner aldrig läser samtidigt. Kort tidsgräns och
 * inga nya försök. Kastar inte för fel från Awish.
 */
export async function readFillStock(
  deps: AwishSyncDeps,
  input: { dataSourceId: string; minIntervalMs?: number; deadlineMs?: number },
): Promise<FillReadResult> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const deadlineMs = input.deadlineMs ?? FILL_READ_DEADLINE_MS;
  const deadlineAt = started.getTime() + deadlineMs;
  const source = await loadSource(deps.db, input.dataSourceId);
  if (!source || source.archived_at !== null || source.org_archived_at !== null) {
    return fillResult("archived", null);
  }
  if (source.status === "paused") return fillResult("paused", null);
  const before = parseState(source.cursor);
  if (!fillReadDue(before, started, input.minIntervalMs ?? FILL_READ_INTERVAL_MS)) {
    return fillResult("throttled", null);
  }
  if (before.leaseUntil && Date.parse(before.leaseUntil) > started.getTime()) {
    return fillResult("busy", null);
  }
  // Låset gäller bara läsningen (plus marginal), inte synkens tre minuter.
  const leased: AwishSyncState = {
    ...before,
    leaseUntil: new Date(deadlineAt + 30_000).toISOString(),
    fillReadAt: started.toISOString(),
  };
  const leasedText = JSON.stringify(leased);
  // Jämför-och-skriv: två samtidiga tryck (två telefoner) ger en läsning.
  if (!(await writeState(deps.db, source, leased, source.cursor))) {
    return fillResult("busy", null);
  }

  const release = async (stock: AwishStockSummary | null, dropped: readonly string[] = []) => {
    const complete = stock !== null && stock.deferred === 0 && stock.failed === 0;
    const state: AwishSyncState = {
      ...leased,
      leaseUntil: null,
      stockSyncedAt: complete ? stock.at : before.stockSyncedAt,
      // Ett fack blev tomt i den här läsningen: nästa synk utvärderar larmen (den som står
      // vid automaten och fyller på ska inte få en notis mitt i, och har den fyllt på innan
      // dess blir det inget larm).
      ...(dropped.length > 0 ? { alertCheckDue: true } : {}),
    };
    try {
      if (await writeState(deps.db, source, state, leasedText)) return;
      // Läget ändrades under läsningen (t.ex. nytt AppId): släpp bara vårt lås.
      const [current] = await query<{ cursor: string | null }>(
        deps.db,
        sql`select cursor from public.data_sources
            where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid`,
      );
      const fresh = parseState(current?.cursor ?? null);
      if (fresh.leaseUntil === leased.leaseUntil) {
        await writeState(
          deps.db,
          source,
          { ...fresh, leaseUntil: null, ...(dropped.length > 0 ? { alertCheckDue: true } : {}) },
          current?.cursor ?? null,
        );
      }
    } catch (error) {
      console.error("[awish] läget kunde inte sparas", error);
    }
  };

  let creds: AwishCredentials | null = null;
  try {
    creds = await readCredentials(deps.db, source);
  } catch (error) {
    console.error("[awish] inloggningen kunde inte läsas", error);
  }
  if (!creds) {
    await release(null);
    return fillResult("no_credentials", null);
  }

  const clock = () => now().getTime();
  let stock: AwishStockSummary | null = null;
  let dropped: string[] = [];
  const api = (deps.connect ?? defaultConnect)(creds, { deadlineAt, clock, maxAttempts: 1 });
  try {
    // Reservvägen (webbpanelen) får det som återstår av tidsgränsen när Open API inte svarar.
    const fallback = webStockFallback(deps.db, source.organization_id, {
      deadlineAt,
      now,
      ...(deps.makeWebClient ? { makeClient: deps.makeWebClient } : {}),
    });
    ({ stock, dropped } = await syncStockWatchingDrops(deps.db, api, source, {
      now,
      deadlineAt,
      fallback,
      interactive: true,
    }));
  } catch (error) {
    if (!(error instanceof AwishApiError)) console.error("[awish] facken kunde inte läsas", error);
  } finally {
    api.close();
    await release(stock, dropped);
  }
  if (stock === null) return fillResult("failed", null);
  if (stock.read === 0 && (stock.failed > 0 || stock.deferred > 0)) {
    return fillResult("failed", stock);
  }
  if (stock.failed > 0 || stock.deferred > 0) return fillResult("partial", stock);
  return fillResult("read", stock);
}

type ConnectivityRow = {
  external_id: string;
  awish_online: boolean | null;
  awish_status: string | null;
  awish_seen_at: Date | string | null;
  awish_online_at: Date | string | null;
  awish_offline_since: Date | string | null;
  awish_back_online_at: Date | string | null;
  awish_last_offline_from: Date | string | null;
  power_on_time: string | null;
  power_off_time: string | null;
  timezone: string | null;
};

function isoOrNull(v: Date | string | null): string | null {
  if (v === null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Sparar anslutningen för automaterna i svaret (nextConnectivity per källautomat).
 * Automater som saknas i svaret, eller som ännu inte finns som källautomat, lämnas orörda.
 * Returnerar Awish-id för de källautomater som fick sitt läge.
 */
export async function saveConnectivity(
  db: Db,
  source: { id: string; organization_id: string },
  machines: readonly FetchedMachine[],
  at: Date,
): Promise<Set<string>> {
  if (machines.length === 0) return new Set();
  const ids = [...new Set(machines.map((m) => m.id))];
  // Med butikens strömtider (aktuell placering, dagens datum i organisationens tidszon):
  // offline igen under strömavbrottet börjar en ny period (se nextConnectivity).
  const prevRows = await query<ConnectivityRow & Row>(
    db,
    sql`select sm.external_id, sm.awish_online, sm.awish_status, sm.awish_seen_at,
               sm.awish_online_at, sm.awish_offline_since, sm.awish_back_online_at,
               sm.awish_last_offline_from, p.power_on_time, p.power_off_time, o.timezone
        from public.source_machines sm
        join public.organizations o on o.id = sm.organization_id
        left join lateral (
          select st.power_on_time, st.power_off_time
          from public.machine_placements mp
          join public.stores st
            on st.organization_id = mp.organization_id and st.id = mp.store_id
          where sm.machine_id is not null
            and mp.organization_id = sm.organization_id and mp.machine_id = sm.machine_id
            and mp.valid_from <= (${at.toISOString()}::timestamptz at time zone o.timezone)::date
            and (mp.valid_to is null
                 or mp.valid_to >= (${at.toISOString()}::timestamptz at time zone o.timezone)::date)
          order by mp.valid_from desc
          limit 1
        ) p on true
        where sm.organization_id = ${source.organization_id}::uuid
          and sm.data_source_id = ${source.id}::uuid
          and sm.external_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
  );
  const power = new Map<string, PowerHours | null>(
    prevRows.map((r) => [
      r.external_id,
      powerHoursOf(r.power_on_time, r.power_off_time, r.timezone ?? undefined),
    ]),
  );
  const prev = new Map<string, ConnectivityState>(
    prevRows.map((r) => [
      r.external_id,
      {
        online: r.awish_online,
        status: r.awish_status,
        seenAt: isoOrNull(r.awish_seen_at),
        onlineAt: isoOrNull(r.awish_online_at),
        offlineSince: isoOrNull(r.awish_offline_since),
        backOnlineAt: isoOrNull(r.awish_back_online_at),
        lastOfflineFrom: isoOrNull(r.awish_last_offline_from),
      },
    ]),
  );
  const seen = new Set<string>();
  const payload = [];
  for (const m of machines) {
    if (seen.has(m.id) || !prev.has(m.id)) continue;
    seen.add(m.id);
    const next = nextConnectivity(
      prev.get(m.id) ?? EMPTY_CONNECTIVITY,
      { isOnline: m.isOnline, status: m.status.trim().slice(0, 40) || null },
      at,
      power.get(m.id),
    );
    payload.push({
      external_id: m.id,
      online: next.online,
      status: next.status,
      seen_at: next.seenAt,
      online_at: next.onlineAt,
      offline_since: next.offlineSince,
      back_online_at: next.backOnlineAt,
      last_offline_from: next.lastOfflineFrom,
    });
  }
  if (payload.length === 0) return seen;
  await db.execute(
    sql`update public.source_machines sm
        set awish_online = r.online, awish_status = r.status, awish_seen_at = r.seen_at,
            awish_online_at = r.online_at, awish_offline_since = r.offline_since,
            awish_back_online_at = r.back_online_at, awish_last_offline_from = r.last_offline_from
        from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
          as r(external_id text, online boolean, status text, seen_at timestamptz,
               online_at timestamptz, offline_since timestamptz, back_online_at timestamptz,
               last_offline_from timestamptz)
        where sm.organization_id = ${source.organization_id}::uuid
          and sm.data_source_id = ${source.id}::uuid
          and sm.external_id = r.external_id`,
  );
  return seen;
}

/** Efter ett misslyckat försök att läsa slutdagen provas det igen tidigast så här långt efter. */
export const MERCHANT_RETRY_MS = 60 * 60_000;

/**
 * Läser Merchant.expired_at högst en gång per dygn och sparar slutdagen. Svarar Open API inte
 * läses slutdagen via webbpanelens Profile (`webExpiry`, samma inloggning som reservvägen för
 * facken). Går ingen väg sparas inte tidpunkten för läsningen (då vet Kontroll att slutdagen
 * inte är kontrollerad); nästa försök görs tidigast efter MERCHANT_RETRY_MS, inte var femte
 * minut. Kastar inte. Returnerar steget, eller null när ingen läsning behövdes.
 */
export async function refreshMerchantExpiry(
  db: Db,
  api: Pick<AwishApi, "merchant">,
  source: Pick<
    SourceRow,
    "id" | "organization_id" | "source_timezone" | "awish_merchant_checked_at"
  >,
  at: Date,
  options: { webExpiry?: () => Promise<string | null | undefined> } = {},
): Promise<AwishSyncStep | null> {
  const checked =
    source.awish_merchant_checked_at === null ? null : new Date(source.awish_merchant_checked_at);
  if (!merchantCheckDue(checked, at)) return null;
  if (await merchantFailedRecently(db, source.id, at)) return null;
  let expiresAt: Date | null = null;
  let via: AwishRoute | null = null;
  let grpcError: unknown = null;
  // En text som finns men inte går att tolka är ett fel, inte "ingen slutdag": annars
  // skrivs en känd slutdag över med null och Kontroll slutar varna.
  const unreadable = () =>
    new AwishApiError("invalid_response", "Awish skickade en slutdag som inte gick att läsa.");
  try {
    const merchant = await api.merchant();
    expiresAt = parseMerchantExpiry(merchant.expiredAt, source.source_timezone);
    if (expiresAt === null && (merchant.expiredAt ?? "").trim() !== "") throw unreadable();
    via = "open_api";
  } catch (error) {
    grpcError = error;
    console.warn(`[awish] Merchant kunde inte läsas (${kindOf(error)})`);
  }
  // Tiden tog slut före läsningen: inget försök gjordes, så inget fel sparas (nästa körning).
  if (via === null && isBudget(grpcError)) return null;
  let webError: unknown = null;
  if (via === null && options.webExpiry) {
    try {
      const text = await options.webExpiry();
      if (text !== undefined) {
        expiresAt = parseMerchantExpiry(text, source.source_timezone);
        if (expiresAt === null && (text ?? "").trim() !== "") throw unreadable();
        via = "webbpanelen";
      }
    } catch (error) {
      webError = error;
      console.warn(`[awish] slutdagen kunde inte läsas via webbpanelen (${kindOf(error)})`);
    }
  }
  // Tiden tog slut även för reserven: inget sparas, nästa körning försöker igen.
  if (via === null && grpcError === null && isBudget(webError)) return null;
  const ok = via !== null;
  await recordPathResult(db, {
    organizationId: source.organization_id,
    dataSourceId: source.id,
    path: "merchant",
    route: via ?? "senast_kanda",
    ok,
    error: grpcError ?? webError ?? undefined,
    now: at,
  });
  if (!ok) {
    return { ok: false, via: "senast_kanda", errorKind: kindOf(grpcError ?? webError) };
  }
  try {
    await db.execute(
      sql`update public.data_sources
          -- Webbpanelen utan slutdag skriver aldrig över en känd slutdag (Open API är facit).
          set awish_expires_at = ${
            via === "webbpanelen" && expiresAt === null
              ? sql`awish_expires_at`
              : sql`${expiresAt?.toISOString() ?? null}::timestamptz`
          },
              awish_merchant_checked_at = ${at.toISOString()}::timestamptz
          where organization_id = ${source.organization_id}::uuid and id = ${source.id}::uuid`,
    );
  } catch (error) {
    console.error("[awish] kontots slutdag kunde inte sparas", error);
    return { ok: false, via: via!, errorKind: "spara" };
  }
  return { ok: true, via: via! };
}

/** Felade läsningen av slutdagen för mindre än MERCHANT_RETRY_MS sedan? */
async function merchantFailedRecently(db: Db, dataSourceId: string, at: Date): Promise<boolean> {
  try {
    const [row] = await query<{ recent: boolean }>(
      db,
      sql`select (failing_since is not null
                  and last_attempt_at > ${new Date(at.getTime() - MERCHANT_RETRY_MS).toISOString()}::timestamptz
                  and last_attempt_at <= ${at.toISOString()}::timestamptz) as recent
          from public.awish_path_health
          where data_source_id = ${dataSourceId}::uuid and path = 'merchant'`,
    );
    return row?.recent === true;
  } catch {
    return false;
  }
}

interface ImportOutcome {
  importId: string | null;
  summary: ImportSummary | null;
  otherSourceDuplicates: number;
  refundReported: string[];
  /** Order som ägaren måste ta hand om (./order-attention.ts): sedda i den här körningen. */
  attention: OrderAttention;
}

/** Tolkar och importerar orderna i en transaktion (samma lås som filimporten). */
async function importOrders(
  db: Db,
  source: SourceRow,
  input: {
    orders: AwishGrpcOrder[];
    machines: AwishGrpcMachine[];
    refundReported: string[];
    actorUserId: string | null;
    trigger: "schedule" | "manual";
    pages: number;
  },
): Promise<ImportOutcome> {
  const org = source.organization_id;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:import:${source.id}`}, 0))`,
    );

    // Källautomaterna: nya läggs i kön, namn och maskinnummer följer Awish.
    if (input.machines.length > 0) {
      const payload = input.machines.map((m) => ({
        external_id: m.id,
        external_name: m.name.trim() || null,
        external_device_no: m.machineNo.trim() || null,
      }));
      await tx.execute(
        sql`insert into public.source_machines
              (organization_id, data_source_id, external_id, external_name, external_device_no)
            select ${org}::uuid, ${source.id}::uuid, r.external_id, r.external_name, r.external_device_no
            from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
              as r(external_id text, external_name text, external_device_no text)
            on conflict (organization_id, data_source_id, external_id) do update
              set external_name = excluded.external_name,
                  external_device_no = excluded.external_device_no
              where source_machines.external_name is distinct from excluded.external_name
                 or source_machines.external_device_no is distinct from excluded.external_device_no`,
      );
    }

    // Order som redan finns i källan går inte genom pipelinen igen (dubbletter), utom
    // en återbetald order som inte har loggats förut: den blir en konflikt en gång.
    const ids = [...new Set(input.orders.map((o) => o.id))];
    const stored = new Set(
      ids.length === 0
        ? []
        : (
            await query<{ external_id: string }>(
              tx,
              sql`select o.external_id from public.orders o
                  where o.organization_id = ${org}::uuid and o.data_source_id = ${source.id}::uuid
                    and o.external_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`,
            )
          ).map((r) => r.external_id),
    );
    const reported = new Set(input.refundReported);
    const newlyReported: string[] = [];
    // Varje importerad order som Awish säger är återbetald, i varje körning (inte bara
    // första gången den loggas): larmet om den ska finnas tills den är hanterad.
    const refundedSeen: string[] = [];
    let storedDuplicates = 0;
    let skippedUnpaid = 0;
    const batch: AwishGrpcOrder[] = [];
    for (const o of input.orders) {
      const paid = statusKind(o.status) === "paid" && !o.isFree;
      if (!stored.has(o.id)) {
        // Obetalda, gratis-, test- och återbetalda order som inte finns i källan
        // importeras aldrig. De läses om varje körning (sena betalningar) och skulle
        // annars loggas som "ej betald" i varje import; de räknas bara.
        if (paid) batch.push(o);
        else skippedUnpaid += 1;
      } else if (statusKind(o.status) === "refund") {
        refundedSeen.push(o.id);
        if (reported.has(o.id)) storedDuplicates += 1;
        else {
          batch.push(o);
          newlyReported.push(o.id);
        }
      } else {
        storedDuplicates += 1;
      }
    }
    const mapped = mapAwishOrders({
      orders: batch,
      machines: input.machines,
      sourceTimezone: source.source_timezone,
    });
    // En betald order som inte går att tolka loggas en gång, inte vid varje körning.
    const errors = mapped.errors.filter((e) => {
      if (e.isPaid === false || e.externalId === undefined) return true;
      if (reported.has(e.externalId)) return false;
      newlyReported.push(e.externalId);
      return true;
    });
    const parsed = { ...mapped, errors };
    const attention: OrderAttention = {
      refunded: refundedSeen,
      // Alla betalda order som inte gick att tolka, också de som redan är loggade.
      unreadable: mapped.errors
        .filter((e) => e.isPaid !== false)
        .map((e) => ({ externalId: e.externalId ?? null, message: e.message })),
    };

    // Samma försäljning i en annan Awish-källa (t.ex. en uppladdad CSV med andra
    // ordernummer): samma betaltid (sekund) och belopp.
    const paidNew = parsed.rows.filter((r) => r.isPaid);
    const elsewhere = await sameSaleElsewhere(tx, source, paidNew);
    const rows = parsed.rows.filter((r) => !(r.isPaid && elsewhere.has(r.externalId)));
    const otherSourceDuplicates = parsed.rows.length - rows.length;
    const fetched = { ...parsed, rows };

    const refundReported = [...input.refundReported, ...newlyReported];
    const worthImport =
      rows.some((r) => r.isPaid) ||
      parsed.errors.some((e) => e.isPaid !== false) ||
      newlyReported.length > 0;
    if (!worthImport) {
      return { importId: null, summary: null, otherSourceDuplicates, refundReported, attention };
    }

    const ctx = {
      organizationId: org,
      dataSourceId: source.id,
      organizationTimezone: source.org_timezone,
    };
    const classification = await classify(tx, ctx, fetched);
    const sha256 = sha256Hex(JSON.stringify(batch.map((o) => [o.id, o.status, o.amount])));
    const newCount = classification.summary.new;
    const [created] = await query<{ id: string }>(
      tx,
      sql`insert into public.imports (
            organization_id, data_source_id, trigger, file_name, file_sha256, storage_path,
            parser_version, mapping, status, started_at, created_by
          ) values (
            ${org}::uuid, ${source.id}::uuid, 'schedule',
            ${`Awish API · ${newCount} ${newCount === 1 ? "ny order" : "nya order"}${input.trigger === "manual" ? " · Synka nu" : ""}`},
            ${sha256}, ${`${org}/${source.id}/awish-grpc-${sha256}.json`},
            ${`${fetched.parserVersion}+${IMPORT_PIPELINE_VERSION}`},
            ${JSON.stringify({ ...(fetched.mapping ?? {}), pages: input.pages, fetched: input.orders.length, storedDuplicates, otherSourceDuplicates, skippedUnpaid })}::jsonb,
            'running', clock_timestamp(), ${input.actorUserId}::uuid
          )
          returning id`,
    );
    if (!created) throw new Error("Importen kunde inte skapas.");
    const outcome = await commitClassification(tx, ctx, created.id, classification);
    const extra = storedDuplicates + otherSourceDuplicates;
    const s: ImportSummary = {
      ...outcome.summary,
      total: outcome.summary.total + extra,
      duplicate: outcome.summary.duplicate + extra,
    };
    await tx.execute(
      sql`update public.imports
          set rows_total = ${s.total}, rows_new = ${s.new}, rows_duplicate = ${s.duplicate},
              rows_conflict = ${s.conflict}, rows_error = ${s.error},
              status = 'succeeded', finished_at = clock_timestamp()
          where organization_id = ${org}::uuid and id = ${created.id}::uuid`,
    );
    return { importId: created.id, summary: s, otherSourceDuplicates, refundReported, attention };
  });
}

/** Ordernummer (av de givna) vars betaltid och belopp redan finns i en annan Awish-källa. */
async function sameSaleElsewhere(
  tx: Tx,
  source: SourceRow,
  rows: ReadonlyArray<{ externalId: string; paidAtUtc: Date; amountOre: number }>,
): Promise<Set<string>> {
  return awishSalesElsewhere(tx, source.organization_id, source.id, rows);
}

/** Alla aktiva awish_grpc-källor (cron). En källa i taget; ett fel stoppar inte de andra. */
export async function syncAllAwishSources(
  deps: AwishSyncDeps,
): Promise<{ sources: AwishSyncResult[] }> {
  const sources = await query<{ id: string }>(
    deps.db,
    sql`select ds.id from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.provider = 'awish_grpc' and ds.archived_at is null and o.archived_at is null
          and ds.status <> 'paused' and ds.secret_ref is not null
        order by ds.last_synced_at asc nulls first, ds.created_at`,
  );
  // En gemensam tidsgräns för hela körningen; varje källa får en lika stor del av det
  // som återstår. En källa som inte hinner börja tas nästa körning (den som synkades
  // längst sedan går först).
  const now = deps.now ?? (() => new Date());
  const deadlineAt = now().getTime() + (deps.timeBudgetMs ?? TIME_BUDGET_MS);
  const results: AwishSyncResult[] = [];
  for (const [index, s] of sources.entries()) {
    const left = deadlineAt - now().getTime();
    if (left < MIN_SOURCE_MS) {
      results.push({
        organizationId: "",
        dataSourceId: s.id,
        ok: true,
        skipped: "deferred",
        message: "Ingen tid kvar i den här körningen; källan synkas nästa gång.",
        importId: null,
        pages: 0,
        fetched: 0,
        summary: null,
        otherSourceDuplicates: 0,
        historyDone: false,
      });
      continue;
    }
    const share = Math.max(MIN_SOURCE_MS, Math.floor(left / (sources.length - index)));
    try {
      results.push(
        await syncAwishSource(deps, {
          dataSourceId: s.id,
          trigger: "schedule",
          deadlineAt: Math.min(deadlineAt, now().getTime() + share),
        }),
      );
    } catch (error) {
      console.error("[awish] källan kunde inte synkas", error);
      results.push({
        organizationId: "",
        dataSourceId: s.id,
        ok: false,
        skipped: null,
        message: errorMessage(error),
        importId: null,
        pages: 0,
        fetched: 0,
        summary: null,
        otherSourceDuplicates: 0,
        historyDone: false,
      });
    }
  }
  return { sources: results };
}

export interface AwishConnectionTest {
  merchantTitle: string;
  merchantExpiresAt: string | null;
  machines: number;
  totalOrders: number | null;
  newestOrder: { id: string; payTime: string | null; status: string } | null;
}

/**
 * "Testa anslutningen": Merchant, Machines och Orders (sida 1, en order) utan att
 * importera något. Kastar AwishApiError med svenskt meddelande.
 */
export async function testAwishConnection(
  deps: Pick<AwishSyncDeps, "db" | "connect" | "now">,
  dataSourceId: string,
): Promise<AwishConnectionTest> {
  const source = await loadSource(deps.db, dataSourceId);
  if (!source) throw new AwishApiError("not_found", "Datakällan finns inte.");
  const creds = await readCredentials(deps.db, source);
  if (!creds) {
    throw new AwishApiError(
      "auth",
      "AppId, AppSecret och AppKey är inte sparade. Spara dem först.",
    );
  }
  const api = (deps.connect ?? defaultConnect)(creds, {
    deadlineMs: TEST_DEADLINE_MS,
    maxAttempts: 1,
  });
  const idOf = (text: string | undefined): bigint | null =>
    text !== undefined && /^\d{1,30}$/.test(text) ? BigInt(text) : null;
  try {
    const merchant = await api.merchant();
    const machines = await api.machines({ currentPage: 1, perPage: AWISH_PER_PAGE });
    const first = await api.orders({ currentPage: 1, perPage: 1 });
    let newest = first.items[0] ?? null;
    // Ordningen är okänd tills synken har sett den: är listan äldst först ligger den
    // nyaste på sista sidan. Vet synken att den är nyast först behövs inget mer anrop.
    const knownOrder = parseState(source.cursor).paging.order;
    if (knownOrder !== "desc" && first.total !== null && first.total > 1) {
      const last = await api.orders({ currentPage: first.total, perPage: 1 });
      const candidate = last.items[0];
      const a = idOf(candidate?.id);
      const b = idOf(newest?.id);
      if (candidate && (b === null || (a !== null && a > b))) newest = candidate;
    }
    return {
      merchantTitle: merchant.title,
      merchantExpiresAt: merchant.expiredAt,
      machines: machines.total ?? machines.items.length,
      totalOrders: first.total,
      newestOrder: newest
        ? { id: newest.id, payTime: newest.payTime, status: newest.status }
        : null,
    };
  } finally {
    api.close();
  }
}
