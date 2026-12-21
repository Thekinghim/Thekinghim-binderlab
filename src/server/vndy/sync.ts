/**
 * Vndy i cron (var femte minut, i /api/cron/awish efter Nayax och före Awish-synken), "Hämta
 * nu" och "Testa anslutningen". Bara GET mot Vndy. Se docs/vndy-api.md.
 *
 * Per körning och källa: automaterna (GET /machines), och per automat köpen
 * (GET /machines/:id/transactions?status=all&since=…, sida för sida), sedan för en kopplad
 * automat försäljningsrapporten per dag (GET /reports/sales, högst var 15:e minut,
 * ./sales-report.ts), facken (GET /slots) och hälsan (GET /diagnostics). Ungefär 3–5 anrop per automat;
 * Vndy tillåter 120 per minut och token.
 *
 * Köpen: varje körning läser om de senaste 48 timmarna (Vndy ändrar status efteråt, t.ex.
 * PAID → DISPENSED eller → REFUNDED) och längre bakåt om ett köp fortfarande väntar (högst
 * 30 dagar). Ett köp som räknats men inte är klart hos Vndy (NEEDS_REFUND: kan betalas tillbaka
 * dagar senare) läses också om tills det är klart, högst 30 dagar och högst en gång i timmen
 * (VNDY_REFUND_RECHECK_S); en återbetalning markerar då orderna som vanligt. Första gången läses hela historiken, högst MAX_PAGES sidor per körning; resten
 * läses nästa körning (config.vndy.machines.<id>.txResume).
 *
 * Läget sparas i data_sources.config.vndy (lastOkAt, lastError utan hemligheter, per automat
 * hälsan och köpens läge). Efter 429 hoppas källan över i fem minuter.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";

import { VndyError, type VndyApi, type VndyDiagnostics, type VndyMachine } from "./client";
import {
  addImportSummary,
  emptyImportSummary,
  importVndyTransactions,
  oldestOpenRefundVndy,
  oldestPendingVndy,
  upsertVndyMachines,
  type VndyImportSummary,
  type VndySourceMachine,
  type VndySourceRef,
} from "./import";
import {
  defaultVndyConnect,
  loadVndySource,
  query,
  readVndyToken,
  vndyMachineState,
  vndyState,
  writeVndyMachineState,
  writeVndyState,
  type VndySourceRow,
} from "./source";
import { checkVndyPrices, resolveOrphanPriceGuards } from "./price-guard";
import { syncVndySalesReport } from "./sales-report";
import { applyVndyStock, type VndyStockResult } from "./stock";
import { vndyPushEnabled } from "./push-flag";
import { vndyCaughtUpAt, vndyMachinesOldestFirst } from "./turordning";

export interface VndyPollDeps {
  readonly db: Db;
  /** Klienten mot Vndy; testerna ger en mot låtsasservern. */
  readonly connect?: (token: string) => VndyApi;
  readonly now?: () => Date;
  /** Ingen ny automat efter den här tiden (ms sedan epoch). */
  readonly deadlineAt?: number;
  readonly env?: Record<string, string | undefined>;
}

export interface VndyPollResult {
  readonly organizationId: string;
  readonly dataSourceId: string;
  readonly ok: boolean;
  readonly skipped: "no_token" | "backoff" | null;
  readonly message: string | null;
  readonly machines: number;
  readonly fetched: number;
  readonly summary: VndyImportSummary | null;
  readonly stock: { counts: number; heldBack: number; unmappedSlots: number } | null;
}

const BACKOFF_MS = 5 * 60_000;
/** Cron: högst så här länge för alla Vndy-källor tillsammans. */
export const VNDY_POLL_BUDGET_MS = 8_000;
/** Köp läses om så här långt bakåt varje körning (Vndy ändrar status efteråt). */
export const VNDY_TRAILING_S = 48 * 3600;
/** Ett köp som väntar läses om högst så här länge. */
export const VNDY_PENDING_MAX_S = 30 * 86_400;
/**
 * Köp som räknats men väntar på återbetalning (NEEDS_REFUND) läses om högst så här ofta när de
 * är äldre än VNDY_TRAILING_S (en återbetalning kommer sällan inom minuter).
 */
export const VNDY_REFUND_RECHECK_S = 3600;
/** Sidor med köp per automat och körning. */
export const VNDY_MAX_PAGES = 5;

function safeMessage(error: unknown): string {
  if (error instanceof VndyError) return error.message;
  return "Vndy kunde inte läsas.";
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

interface TxResume {
  since: number;
  before: string;
  maxSeen: number;
  /** Fönstret förlängdes för köp med NEEDS_REFUND (txRefundCheckAt sparas när det är klart). */
  refundCheck?: boolean;
}

function resumeOf(v: unknown): TxResume | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  const since = num(r.since);
  const maxSeen = num(r.maxSeen);
  return since !== null && maxSeen !== null && typeof r.before === "string" && r.before !== ""
    ? { since, before: r.before, maxSeen, refundCheck: r.refundCheck === true }
    : null;
}

/**
 * Köpen för en automat: läser sidor (nyast först) och läser in dem. Kastar VndyError.
 * `complete` = allt fram till `since` lästes (annars fortsätter nästa körning).
 */
export async function syncVndyMachineTransactions(
  deps: Pick<VndyPollDeps, "db" | "now" | "deadlineAt">,
  source: VndySourceRow,
  sm: VndySourceMachine,
  api: VndyApi,
  options: { maxPages?: number } = {},
): Promise<{ fetched: number; complete: boolean; summary: VndyImportSummary }> {
  const now = deps.now ?? (() => new Date());
  const ref: VndySourceRef = { id: source.id, organization_id: source.organization_id };
  const fresh = await loadVndySource(deps.db, source.id);
  const state = vndyMachineState(fresh?.config ?? source.config, sm.externalId);
  const watermark = num(state.txWatermark);
  const resume = resumeOf(state.txResume);
  const nowS = Math.floor(now().getTime() / 1000);
  let since: number;
  let before: string | null = null;
  let maxSeen = watermark ?? 0;
  let refundCheck = false;
  if (resume) {
    since = resume.since;
    before = resume.before;
    maxSeen = Math.max(maxSeen, resume.maxSeen);
    refundCheck = resume.refundCheck === true;
  } else if (watermark === null) {
    since = 0;
  } else {
    since = Math.max(0, Math.min(watermark, nowS) - VNDY_TRAILING_S);
    const pending = await oldestPendingVndy(deps.db, source.organization_id, sm.id, {
      now: now(),
      maxAgeS: VNDY_PENDING_MAX_S,
    });
    if (pending) {
      const p = Math.floor(pending.getTime() / 1000);
      since = Math.min(since, Math.max(p, nowS - VNDY_PENDING_MAX_S));
    }
    // Räknade köp utan slutstatus (NEEDS_REFUND) utanför fönstret: läses om tills Vndy satt
    // slutstatus (t.ex. REFUNDED), högst en gång i timmen och högst 30 dagar bakåt.
    const openRefund = await oldestOpenRefundVndy(deps.db, source.organization_id, sm.id, {
      now: now(),
      maxAgeS: VNDY_PENDING_MAX_S,
    });
    if (openRefund) {
      const p = Math.max(Math.floor(openRefund.getTime() / 1000), nowS - VNDY_PENDING_MAX_S);
      const checkedAt =
        typeof state.txRefundCheckAt === "string" ? Date.parse(state.txRefundCheckAt) : NaN;
      const due =
        !Number.isFinite(checkedAt) || now().getTime() - checkedAt >= VNDY_REFUND_RECHECK_S * 1000;
      if (p < since && due) {
        since = p;
        refundCheck = true;
      }
    }
  }
  const total = emptyImportSummary();
  let fetched = 0;
  let complete = false;
  const maxPages = options.maxPages ?? VNDY_MAX_PAGES;
  for (let page = 0; page < maxPages; page++) {
    const res = await api.transactions(sm.externalId, { since, before });
    fetched += res.transactions.length;
    for (const t of res.transactions) {
      maxSeen = Math.max(maxSeen, Math.floor(t.createdAt.getTime() / 1000));
    }
    // Äldst först, så att ett köp och dess senare status läses i ordning.
    const s = await importVndyTransactions(deps.db, {
      source: ref,
      sourceMachine: sm,
      transactions: [...res.transactions].reverse(),
      now: now(),
    });
    addImportSummary(total, s);
    before = res.nextBefore;
    if (!before || res.transactions.length === 0) {
      complete = true;
      break;
    }
    if (deps.deadlineAt !== undefined && now().getTime() > deps.deadlineAt) break;
  }
  await writeVndyMachineState(
    deps.db,
    source.id,
    sm.externalId,
    complete
      ? {
          txWatermark: maxSeen > 0 ? maxSeen : watermark,
          txResume: null,
          txReadAt: now().toISOString(),
          // Alla köp lästa (inte bara en del): källan är OK fram till den äldsta automatens tid.
          txOkAt: now().toISOString(),
          ...(refundCheck ? { txRefundCheckAt: now().toISOString() } : {}),
        }
      : {
          txResume: { since, before, maxSeen, ...(refundCheck ? { refundCheck: true } : {}) },
          txReadAt: now().toISOString(),
        },
  );
  return { fetched, complete, summary: total };
}

/** Hälsan i läget (dörr, temperatur, öppna ärenden), aldrig hemligheter. */
function healthState(d: VndyDiagnostics, at: Date): Record<string, unknown> {
  return {
    health: {
      readAt: at.toISOString(),
      status: d.status,
      connected: d.connected,
      lastSeen: d.lastSeen?.toISOString() ?? null,
      onlineSince: d.onlineSince?.toISOString() ?? null,
      doorOpen: d.doorOpen,
      temperature1: d.temperature1,
      temperature2: d.temperature2,
      firmwareVersion: d.firmwareVersion,
      openIssues: d.openIssues.slice(0, 10).map((i) => ({
        id: i.id,
        type: i.type,
        message: i.message,
        since: i.createdAt?.toISOString() ?? null,
      })),
    },
  };
}

function machineInfo(m: VndyMachine): Record<string, unknown> {
  return {
    status: m.status,
    connected: m.connected,
    lastSeen: m.lastSeen?.toISOString() ?? null,
    isSimulated: m.isSimulated,
  };
}

/** Hämtar och läser in en källa. Kastar aldrig; felet står i resultatet. */
export async function pollVndySource(
  deps: VndyPollDeps,
  dataSourceId: string,
  options: { force?: boolean } = {},
): Promise<VndyPollResult> {
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const source = await loadVndySource(deps.db, dataSourceId);
  const base = {
    organizationId: source?.organization_id ?? "",
    dataSourceId,
    machines: 0,
    fetched: 0,
    summary: null,
    stock: null,
  };
  if (!source) return { ...base, ok: false, skipped: null, message: "Datakällan finns inte." };
  const state = vndyState(source.config);
  if (
    !options.force &&
    state.lastErrorKind === "rate_limit" &&
    typeof state.lastErrorAt === "string" &&
    now().getTime() - Date.parse(state.lastErrorAt) < BACKOFF_MS
  ) {
    return { ...base, ok: true, skipped: "backoff", message: "Väntar efter 429 från Vndy." };
  }
  let token: string | null;
  try {
    token = await readVndyToken(deps.db, source);
  } catch {
    token = null;
  }
  if (!token) {
    return { ...base, ok: false, skipped: "no_token", message: "Ingen token för Vndy är sparad." };
  }
  const api = (deps.connect ?? ((t: string) => defaultVndyConnect(t, env)))(token);
  const ref: VndySourceRef = { id: source.id, organization_id: source.organization_id };
  try {
    const startedAt = now();
    const machines = await api.machines();
    const sms = await upsertVndyMachines(deps.db, ref, machines, startedAt);
    const summary = emptyImportSummary();
    const stock = { counts: 0, heldBack: 0, unmappedSlots: 0 };
    let fetched = 0;
    let complete = true;
    let done = 0;
    // Den automat som lästes längst sedan först: tar tiden slut får nästa körning de andra.
    for (const m of vndyMachinesOldestFirst(machines, source.config)) {
      // Minst en automat per körning, även när tiden redan är slut (annars blir det aldrig klart).
      if (done > 0 && deps.deadlineAt !== undefined && now().getTime() > deps.deadlineAt) {
        complete = false;
        break;
      }
      const sm = sms.get(m.id);
      if (!sm) continue;
      done += 1;
      const patch: Record<string, unknown> = { info: machineInfo(m) };
      // En simulerad automat (Vndys testautomat): inga köp (inga order, ingen intäkt).
      // Falskt: köp kan saknas, så historiken per fack sparar inga hopp i antalet den här gången.
      let salesComplete = true;
      if (!m.isSimulated) {
        // Försöket sparas först: fallerar automaten hamnar den sist i turen nästa gång och
        // stoppar inte de andra automaterna.
        await writeVndyMachineState(deps.db, source.id, m.id, { txTriedAt: now().toISOString() });
        const tx = await syncVndyMachineTransactions(deps, source, sm, api);
        fetched += tx.fetched;
        salesComplete = tx.complete;
        if (!tx.complete) complete = false;
        addImportSummary(summary, tx.summary);
        // Försäljningsrapporten per dag (det som levererades), för butiksersättningen
        // (./sales-report.ts). Ett fel här stoppar inte köpen, facken eller de andra automaterna.
        if (sm.machineId) {
          try {
            await syncVndySalesReport(deps, source, sm, api, { force: options.force });
          } catch (error) {
            console.error(
              "[vndy] försäljningsrapporten kunde inte läsas",
              error instanceof VndyError ? error.kind : error instanceof Error ? error.name : "fel",
            );
          }
        }
      }
      // Facken och hälsan: bara kopplade automater (annars inga anrop i onödan). Facken sparas
      // ändå för en okopplad automat vid "Testa anslutningen" (varorna att koppla).
      if (sm.machineId) {
        const readStartedAt = now();
        const slots = await api.slots(m.id);
        const s: VndyStockResult = await applyVndyStock(deps.db, {
          source: ref,
          sourceMachineId: sm.id,
          machineId: sm.machineId,
          slots,
          at: now(),
          readStartedAt,
          // Ändringar i appen som Vndy inte visar än hålls kvar (även utan sändning: personalen
          // fyller i antalet i Vndy också), så att påfyllningen inte räknas bort och sedan
          // dras ur lagret en gång till.
          holdUnsent: true,
          salesComplete,
        });
        // Prisvakten: fack som säljer under inköpspriset blir larm (./price-guard.ts). Läser
        // bara det som just sparades; kastar aldrig. Ett tomt svar ändrar inga fack.
        if (slots.length > 0) {
          await checkVndyPrices(deps.db, {
            org: source.organization_id,
            machineId: sm.machineId,
            now: now(),
          });
        }
        stock.counts += s.counts;
        stock.heldBack += s.heldBack;
        stock.unmappedSlots += s.unmappedSlots;
        patch.stockReadAt = now().toISOString();
        patch.stock = {
          counts: s.counts,
          heldBack: s.heldBack,
          unmappedSlots: s.unmappedSlots,
          increases: s.increases,
        };
        try {
          patch.health = healthState(await api.diagnostics(m.id), now()).health;
        } catch (error) {
          // Hälsan är inte nödvändig för köpen och saldot; ett fel stoppar inget.
          if (!(error instanceof VndyError) || error.kind === "rate_limit") throw error;
        }
      }
      await writeVndyMachineState(deps.db, source.id, m.id, patch);
    }
    // Prislarm för automater som inte längre läses (okopplade eller arkiverade) stängs.
    await resolveOrphanPriceGuards(deps.db, source.organization_id, now());
    // Hann inte alla automater läsas den här gången (de turas om) är källan ändå OK fram till
    // den automat vars köp lästes klart längst sedan, så att "senast hämtat" och vakten stämmer.
    let partialOkAt: string | null = null;
    if (!complete) {
      const fresh = await loadVndySource(deps.db, source.id);
      const caughtUp = vndyCaughtUpAt(
        fresh?.config,
        machines.filter((m) => !m.isSimulated && sms.has(m.id)).map((m) => m.id),
      );
      const v = vndyState(fresh?.config);
      const prev = typeof v.lastOkAt === "string" ? Date.parse(v.lastOkAt) : NaN;
      const errAt = typeof v.lastErrorAt === "string" ? Date.parse(v.lastErrorAt) : NaN;
      const at = caughtUp ? Date.parse(caughtUp) : NaN;
      // Bara framåt, och inte förbi ett fel som kom efteråt (då ska vakten larma om felet).
      if (caughtUp && !(at <= prev) && !(errAt >= at)) partialOkAt = caughtUp;
    }
    await writeVndyState(
      deps.db,
      source.id,
      complete
        ? {
            lastOkAt: now().toISOString(),
            lastError: null,
            lastErrorAt: null,
            lastErrorKind: null,
            machineCount: machines.length,
          }
        : {
            lastPartialAt: now().toISOString(),
            machineCount: machines.length,
            ...(partialOkAt ? { lastOkAt: partialOkAt } : {}),
          },
    );
    const okAt = complete ? now().toISOString() : partialOkAt;
    if (okAt) {
      await deps.db.execute(
        sql`update public.data_sources
            set last_synced_at = ${okAt}::timestamptz,
                status = case when status = 'error' then 'active'::public.data_source_status else status end
            where id = ${source.id}::uuid`,
      );
    }
    return {
      ...base,
      ok: true,
      skipped: null,
      message: null,
      machines: machines.length,
      fetched,
      summary,
      stock,
    };
  } catch (error) {
    const message = safeMessage(error);
    const kind = error instanceof VndyError ? error.kind : "other";
    await writeVndyState(deps.db, source.id, {
      lastErrorAt: now().toISOString(),
      lastError: message,
      lastErrorKind: kind,
    }).catch(() => undefined);
    if (kind === "auth" || kind === "forbidden") {
      await deps.db
        .execute(
          sql`update public.data_sources set status = 'error'
              where id = ${source.id}::uuid and status = 'active'`,
        )
        .catch(() => undefined);
    }
    if (!(error instanceof VndyError)) {
      console.error("[vndy] källan kunde inte läsas", error instanceof Error ? error.name : "fel");
    }
    return { ...base, ok: false, skipped: null, message };
  }
}

/** Alla Vndy-källor med token (cron). Ett fel stoppar inte de andra. */
export async function pollAllVndySources(deps: VndyPollDeps): Promise<VndyPollResult[]> {
  const sources = await query<{ id: string }>(
    deps.db,
    sql`select ds.id::text as id from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.provider = 'vndy' and ds.archived_at is null and o.archived_at is null
          and not o.is_demo and ds.status <> 'paused' and ds.secret_ref is not null
        order by ds.created_at`,
  );
  const results: VndyPollResult[] = [];
  for (const s of sources) {
    if (
      results.length > 0 &&
      deps.deadlineAt !== undefined &&
      (deps.now ?? (() => new Date()))().getTime() > deps.deadlineAt
    ) {
      break;
    }
    results.push(await pollVndySource(deps, s.id));
  }
  return results;
}

export interface VndyConnectionTest {
  readonly clientName: string | null;
  readonly scopes: string[];
  readonly machines: { id: string; connected: boolean; status: string | null }[];
  /** Behörigheter som appen behöver men token saknar. */
  readonly missingScopes: string[];
}

/** Behörigheterna appen använder (läsning, och skrivning av ett facks antal). */
export const VNDY_NEEDED_SCOPES = [
  "machines:read",
  "slots:read",
  "transactions:read",
  "diagnostics:read",
  "slots:write:stock",
] as const;

/**
 * Behörigheterna som behövs nu: skrivningen när sändningen är påslagen (standard), annars
 * räcker läsningen (VNDY_PUSH_ENABLED=false).
 */
export function vndyNeededScopes(env: Record<string, string | undefined> = process.env): string[] {
  return VNDY_NEEDED_SCOPES.filter((s) => vndyPushEnabled(env) || !s.includes(":write"));
}

/**
 * "Testa anslutningen": token (/me) och automaterna (sparas i datakällan), och facken för
 * varje automat (varorna att koppla till titlar). Bara GET. Kastar VndyError.
 */
export async function testVndyConnection(
  deps: Pick<VndyPollDeps, "db" | "connect" | "now" | "env">,
  dataSourceId: string,
): Promise<VndyConnectionTest> {
  const now = deps.now ?? (() => new Date());
  const source = await loadVndySource(deps.db, dataSourceId);
  if (!source) throw new VndyError("format", "Datakällan finns inte.");
  const token = await readVndyToken(deps.db, source);
  if (!token) throw new VndyError("auth", "Ingen token för Vndy är sparad. Spara den först.");
  const api = (deps.connect ?? ((t: string) => defaultVndyConnect(t, deps.env ?? process.env)))(
    token,
  );
  const ref: VndySourceRef = { id: source.id, organization_id: source.organization_id };
  try {
    const me = await api.me();
    const machines = await api.machines();
    const sms = await upsertVndyMachines(deps.db, ref, machines, now());
    for (const m of machines.slice(0, 20)) {
      const sm = sms.get(m.id);
      if (!sm || sm.machineId) continue;
      // Okopplad automat: facken (och varorna) sparas, inget saldo.
      const slots = await api.slots(m.id);
      await applyVndyStock(deps.db, {
        source: ref,
        sourceMachineId: sm.id,
        machineId: null,
        slots,
        at: now(),
      });
      await writeVndyMachineState(deps.db, source.id, m.id, { info: machineInfo(m) });
    }
    const missingScopes = vndyNeededScopes(deps.env ?? process.env).filter(
      (s) => !me.scopes.includes(s),
    );
    await writeVndyState(deps.db, source.id, {
      me: {
        clientName: me.clientName,
        scopes: me.scopes.slice(0, 60),
        machineIds: me.machineIds.slice(0, 200),
        expiresAt:
          me.expiresAt && Number.isFinite(me.expiresAt.getTime())
            ? me.expiresAt.toISOString()
            : null,
        checkedAt: now().toISOString(),
      },
      lastTestAt: now().toISOString(),
      lastError: null,
      lastErrorAt: null,
      lastErrorKind: null,
      machineCount: machines.length,
    });
    return {
      clientName: me.clientName,
      scopes: me.scopes,
      machines: machines.map((m) => ({ id: m.id, connected: m.connected, status: m.status })),
      missingScopes,
    };
  } catch (error) {
    await writeVndyState(deps.db, source.id, {
      lastErrorAt: now().toISOString(),
      lastError: safeMessage(error),
      lastErrorKind: error instanceof VndyError ? error.kind : "other",
    }).catch(() => undefined);
    throw error;
  }
}
