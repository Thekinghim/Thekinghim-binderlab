/**
 * Nayax-inloggning (automatiskt): köpen från kortläsaren med ägarens användarnamn och lösenord
 * hos Nayax. "Spara och testa inloggning" (ägaren) och hämtningen var femte minut i
 * /api/cron/awish. Se docs/nayax.md ("Nayax-inloggning").
 *
 * Regler (kontot spärras hos Nayax efter upprepade fel):
 * - Ett försök att logga in per handling från ägaren ("Testa inloggning", nya uppgifter):
 *   först Lynx (POST /v1/signin); ger det en token provas GET /v1/machines. Är det 401/403,
 *   eller svarade Lynx utan att neka uppgifterna, provas Nayax-appen (MoMa) en gång. Aldrig
 *   MoMa efter fel uppgifter, spärr, tvåsteg, captcha eller 429 från Lynx.
 * - Automatisk inloggning bara när sessionen har gått ut OCH förra inloggningen lyckades,
 *   högst en gång per 6 timmar (atomiskt i databasen, också med två körningar samtidigt).
 *   Varje misslyckad automatisk inloggning stoppar hämtningen (halted); bara ägaren startar
 *   den igen ("Testa inloggning" eller nya uppgifter).
 * - Tvåstegsverifiering, captcha och spärr kringgås aldrig.
 * - Lösenord och token ligger bara i Vault; config.nayax.login har användarnamnet och läget.
 *   Inget loggas eller sparas med hemligheter i texten.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";

import { createLynxClient, LynxError, type LynxApi } from "./lynx";
import {
  fetchAndImport,
  loadSource,
  saveMachines,
  writeNayaxState,
  type SourceRow,
} from "./lynx-sync";
import {
  createMomaClient,
  lynxSignIn,
  momaSignIn,
  signInBlocksOtherPaths,
  signInMessage,
  type NayaxCredentials,
  type NayaxLoginMethod,
  type SignInOptions,
  type SignInOutcome,
} from "./login";
import type { NayaxImportSummary } from "./reconcile";

type Row = Record<string, unknown>;

async function query<T extends Row>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

/** Högst en automatisk inloggning per så här lång tid. */
export const AUTO_SIGN_IN_INTERVAL_MS = 6 * 3_600_000;
/** Minsta tid mellan två försök från ägaren (dubbelklick, flera flikar). */
export const MANUAL_SIGN_IN_GAP_MS = 30_000;
/** En inloggning som pågår spärrar andra så här länge (om processen dör mitt i). */
const SIGN_IN_LEASE_MS = 2 * 60_000;
const BACKOFF_MS = 5 * 60_000;
/** En session som går ut inom en minut räknas som utgången. */
const EXPIRY_MARGIN_MS = 60_000;

export const STOPPED_BY_OWNER =
  "Stoppad av ägaren. Tryck på ”Testa inloggning” för att starta hämtningen igen.";

export class NayaxLoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NayaxLoginError";
  }
}

// -----------------------------------------------------------------------------
// Läget (config.nayax.login)
// -----------------------------------------------------------------------------

export interface NayaxPathReport {
  readonly ok: boolean;
  /** Utfallets typ (SignInOutcome.kind, "forbidden", "auth", "ok" …), utan hemligheter. */
  readonly outcome: string;
  readonly message: string;
}

export interface NayaxLoginState {
  readonly username: string | null;
  readonly savedAt: string | null;
  readonly method: NayaxLoginMethod | null;
  readonly halted: boolean;
  readonly haltedAt: string | null;
  readonly haltedReason: string | null;
  readonly lockedUntil: string | null;
  readonly lastSignInAt: string | null;
  readonly lastSignInOk: boolean | null;
  readonly lastAutoSignInAt: string | null;
  readonly signInLeaseUntil: string | null;
  readonly lastTest: {
    readonly at: string;
    readonly lynx: NayaxPathReport | null;
    readonly moma: NayaxPathReport | null;
  } | null;
  readonly lastOkAt: string | null;
  readonly lastPartialAt: string | null;
  readonly lastErrorAt: string | null;
  readonly lastError: string | null;
  readonly lastErrorKind: string | null;
  readonly machines: number | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function report(v: unknown): NayaxPathReport | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  return {
    ok: r.ok === true,
    outcome: str(r.outcome) ?? "unknown",
    message: str(r.message) ?? "",
  };
}

export function readLoginState(config: unknown): NayaxLoginState {
  const nayax = (config as Record<string, unknown> | null)?.nayax as
    Record<string, unknown> | undefined;
  const l = (nayax?.login ?? {}) as Record<string, unknown>;
  const method = l.method === "lynx-login" || l.method === "moma" ? l.method : null;
  const test = l.lastTest as Record<string, unknown> | undefined;
  return {
    username: str(l.username),
    savedAt: str(l.savedAt),
    method,
    halted: l.halted === true,
    haltedAt: str(l.haltedAt),
    haltedReason: str(l.haltedReason),
    lockedUntil: str(l.lockedUntil),
    lastSignInAt: str(l.lastSignInAt),
    lastSignInOk: typeof l.lastSignInOk === "boolean" ? l.lastSignInOk : null,
    lastAutoSignInAt: str(l.lastAutoSignInAt),
    signInLeaseUntil: str(l.signInLeaseUntil),
    lastTest:
      test && typeof test.at === "string"
        ? { at: test.at, lynx: report(test.lynx), moma: report(test.moma) }
        : null,
    lastOkAt: str(l.lastOkAt),
    lastPartialAt: str(l.lastPartialAt),
    lastErrorAt: str(l.lastErrorAt),
    lastError: str(l.lastError),
    lastErrorKind: str(l.lastErrorKind),
    machines: typeof l.machines === "number" ? l.machines : null,
  };
}

const ms = (iso: string | null) => (iso ? Date.parse(iso) : NaN);

/**
 * Får hämtningen logga in automatiskt nu? Bara när förra inloggningen lyckades, inget är
 * stoppat, ingen spärr gäller och senaste automatiska inloggningen var minst 6 h sedan.
 * (Databasen kontrollerar samma sak atomiskt i claimAutoSignIn.)
 */
export function autoSignInDecision(
  state: NayaxLoginState,
  now: Date,
): { allowed: true } | { allowed: false; reason: string; nextAt: Date | null } {
  if (!state.username || !state.method) {
    return { allowed: false, reason: "Inloggningen är inte testad.", nextAt: null };
  }
  if (state.halted) {
    return { allowed: false, reason: state.haltedReason ?? "Hämtningen är stoppad.", nextAt: null };
  }
  if (state.lastSignInOk !== true) {
    return { allowed: false, reason: "Förra inloggningen misslyckades.", nextAt: null };
  }
  const locked = ms(state.lockedUntil);
  if (Number.isFinite(locked) && locked > now.getTime()) {
    return { allowed: false, reason: "Kontot är spärrat hos Nayax.", nextAt: new Date(locked) };
  }
  const last = ms(state.lastAutoSignInAt);
  if (Number.isFinite(last) && now.getTime() - last < AUTO_SIGN_IN_INTERVAL_MS) {
    return {
      allowed: false,
      reason: "Högst en automatisk inloggning per 6 timmar.",
      nextAt: new Date(last + AUTO_SIGN_IN_INTERVAL_MS),
    };
  }
  return { allowed: true };
}

/** Får ägaren testa inloggningen nu? null = ja, annars ett svenskt besked. */
export function manualSignInBlock(state: NayaxLoginState, now: Date): string | null {
  if (!state.username) return "Spara användarnamn och lösenord till Nayax först.";
  const locked = ms(state.lockedUntil);
  if (Number.isFinite(locked) && locked > now.getTime()) {
    const minutes = Math.ceil((locked - now.getTime()) / 60_000);
    return `Kontot är spärrat hos Nayax i ${minutes} min till. Vänta och försök sedan en gång.`;
  }
  const last = ms(state.lastSignInAt);
  if (Number.isFinite(last) && now.getTime() - last < MANUAL_SIGN_IN_GAP_MS) {
    return "Vänta en halv minut mellan två försök att logga in.";
  }
  return null;
}

// -----------------------------------------------------------------------------
// Vault (systemrollen)
// -----------------------------------------------------------------------------

async function readCredentials(db: Db, sourceId: string): Promise<NayaxCredentials | null> {
  const [row] = await query<{ v: Record<string, unknown> | null }>(
    db,
    sql`select private.nayax_read_login(${sourceId}::uuid) as v`,
  );
  const usr = row?.v?.usr;
  const pwd = row?.v?.pwd;
  return typeof usr === "string" && usr !== "" && typeof pwd === "string" && pwd !== ""
    ? { username: usr, password: pwd }
    : null;
}

interface Session {
  readonly token: string;
  readonly method: NayaxLoginMethod;
  readonly expiresAt: Date | null;
}

async function readSession(db: Db, sourceId: string): Promise<Session | null> {
  const [row] = await query<{ v: Record<string, unknown> | null }>(
    db,
    sql`select private.nayax_read_session(${sourceId}::uuid) as v`,
  );
  const v = row?.v;
  if (!v || typeof v.token !== "string" || v.token === "") return null;
  if (v.method !== "lynx-login" && v.method !== "moma") return null;
  const exp = typeof v.expiresAt === "string" ? new Date(v.expiresAt) : null;
  return {
    token: v.token,
    method: v.method,
    expiresAt: exp && Number.isFinite(exp.getTime()) ? exp : null,
  };
}

async function saveSession(
  db: Db,
  sourceId: string,
  token: string,
  method: NayaxLoginMethod,
  expiresAt: Date | null,
) {
  await db.execute(
    sql`select private.nayax_save_session(${sourceId}::uuid, ${token}, ${method},
                                          ${expiresAt ? expiresAt.toISOString() : null}::timestamptz)`,
  );
}

/** Glömmer sessionen; med `token` bara om den sparade sessionen fortfarande är just den. */
async function clearSession(db: Db, sourceId: string, token: string | null = null) {
  await db.execute(sql`select private.nayax_clear_session(${sourceId}::uuid, ${token}::text)`);
}

// -----------------------------------------------------------------------------
// Atomiska anspråk (två körningar loggar aldrig in samtidigt)
// -----------------------------------------------------------------------------

/**
 * Ägarens försök, atomiskt: ingen inloggning pågår, ingen spärr gäller och förra försöket var
 * minst MANUAL_SIGN_IN_GAP_MS sedan (också med två flikar eller ett dubbelklick). Försöket
 * räknas direkt (lastSignInAt) och förra lyckade inloggningen gäller inte längre
 * (lastSignInOk = null): dör processen mitt i testet loggar cron aldrig in automatiskt.
 */
async function claimManualSignIn(db: Db, sourceId: string, now: Date): Promise<boolean> {
  const nowIso = now.toISOString();
  const rows = await query<{ id: string }>(
    db,
    sql`update public.data_sources ds
        set config = jsonb_set(ds.config, '{nayax,login}',
              (ds.config #> '{nayax,login}') || jsonb_build_object(
                'signInLeaseUntil', ${new Date(now.getTime() + SIGN_IN_LEASE_MS).toISOString()}::text,
                'lastSignInAt', ${nowIso}::text,
                'lastSignInOk', null))
        where ds.id = ${sourceId}::uuid and ds.provider = 'nayax'
          and ds.config #>> '{nayax,login,username}' is not null
          and (ds.config #>> '{nayax,login,signInLeaseUntil}' is null
               or (ds.config #>> '{nayax,login,signInLeaseUntil}')::timestamptz < ${nowIso}::timestamptz)
          and (ds.config #>> '{nayax,login,lockedUntil}' is null
               or (ds.config #>> '{nayax,login,lockedUntil}')::timestamptz <= ${nowIso}::timestamptz)
          and (ds.config #>> '{nayax,login,lastSignInAt}' is null
               or (ds.config #>> '{nayax,login,lastSignInAt}')::timestamptz
                  <= ${new Date(now.getTime() - MANUAL_SIGN_IN_GAP_MS).toISOString()}::timestamptz)
        returning ds.id::text as id`,
  );
  return rows.length > 0;
}

/** Automatisk inloggning: samma villkor som autoSignInDecision, atomiskt. */
async function claimAutoSignIn(db: Db, sourceId: string, now: Date): Promise<boolean> {
  const nowIso = now.toISOString();
  const rows = await query<{ id: string }>(
    db,
    sql`update public.data_sources ds
        set config = jsonb_set(ds.config, '{nayax,login}',
              (ds.config #> '{nayax,login}') || jsonb_build_object(
                'lastAutoSignInAt', ${nowIso}::text,
                'lastSignInAt', ${nowIso}::text,
                -- Utfallet är okänt tills försöket är klart (ingen ny automatisk inloggning
                -- om processen dör mitt i).
                'lastSignInOk', null,
                'signInLeaseUntil', ${new Date(now.getTime() + SIGN_IN_LEASE_MS).toISOString()}::text))
        where ds.id = ${sourceId}::uuid and ds.provider = 'nayax'
          and ds.config #>> '{nayax,login,username}' is not null
          and ds.config #>> '{nayax,login,method}' in ('lynx-login', 'moma')
          and coalesce(ds.config #>> '{nayax,login,halted}', 'false') = 'false'
          and ds.config #>> '{nayax,login,lastSignInOk}' = 'true'
          and (ds.config #>> '{nayax,login,lockedUntil}' is null
               or (ds.config #>> '{nayax,login,lockedUntil}')::timestamptz <= ${nowIso}::timestamptz)
          and (ds.config #>> '{nayax,login,lastAutoSignInAt}' is null
               or (ds.config #>> '{nayax,login,lastAutoSignInAt}')::timestamptz
                  <= ${new Date(now.getTime() - AUTO_SIGN_IN_INTERVAL_MS).toISOString()}::timestamptz)
          and (ds.config #>> '{nayax,login,signInLeaseUntil}' is null
               or (ds.config #>> '{nayax,login,signInLeaseUntil}')::timestamptz < ${nowIso}::timestamptz)
        returning ds.id::text as id`,
  );
  return rows.length > 0;
}

/**
 * Stoppar hämtningen (halted) och glömmer sessionen. Bara ägaren startar den igen.
 * `releaseLease` bara för den som själv håller spärren för en pågående inloggning (annars
 * kunde t.ex. "Stoppa" släppa fram ett andra test medan det första pågår).
 */
async function halt(
  db: Db,
  sourceId: string,
  now: Date,
  reason: string,
  extra: Record<string, unknown> = {},
  releaseLease = false,
) {
  await clearSession(db, sourceId).catch(() => undefined);
  await writeNayaxState(db, sourceId, "login", {
    halted: true,
    haltedAt: now.toISOString(),
    haltedReason: reason,
    lastErrorAt: now.toISOString(),
    lastError: reason,
    lastErrorKind: "halted",
    ...(releaseLease ? { signInLeaseUntil: null } : {}),
    ...extra,
  });
}

function lockedUntil(outcome: SignInOutcome, now: Date): Record<string, unknown> {
  return outcome.kind === "locked"
    ? { lockedUntil: new Date(now.getTime() + outcome.minutesToUnlock * 60_000).toISOString() }
    : {};
}

// -----------------------------------------------------------------------------
// Klienterna
// -----------------------------------------------------------------------------

export interface NayaxLoginDeps {
  readonly db: Db;
  /** Testerna ger en fetch mot låtsasservern; standard är den vanliga. */
  readonly fetch?: typeof fetch;
  readonly lynxBaseUrl?: string;
  readonly momaBaseUrl?: string;
  readonly now?: () => Date;
  /** Ingen ny automat efter den här tiden (ms sedan epoch). */
  readonly deadlineAt?: number;
}

function options(deps: NayaxLoginDeps, path: "lynx" | "moma"): SignInOptions {
  const base =
    path === "lynx"
      ? (deps.lynxBaseUrl ?? (process.env.NAYAX_LYNX_BASE_URL?.trim() || undefined))
      : (deps.momaBaseUrl ?? (process.env.NAYAX_MOMA_BASE_URL?.trim() || undefined));
  return { baseUrl: base, fetch: deps.fetch };
}

function clientFor(deps: NayaxLoginDeps, method: NayaxLoginMethod, token: string): LynxApi {
  return method === "lynx-login"
    ? createLynxClient(token, options(deps, "lynx"))
    : createMomaClient(token, options(deps, "moma"));
}

function signIn(deps: NayaxLoginDeps, method: NayaxLoginMethod, creds: NayaxCredentials) {
  return method === "lynx-login"
    ? lynxSignIn(creds, options(deps, "lynx"))
    : momaSignIn(creds, options(deps, "moma"));
}

function apiMessage(error: unknown, method: NayaxLoginMethod): string {
  if (!(error instanceof LynxError)) return "Nayax kunde inte läsas.";
  if (error.kind === "forbidden") {
    return method === "lynx-login"
      ? "Inloggningen fungerade, men användaren saknar Lynx-rollen hos Nayax (403)."
      : "Inloggningen fungerade, men Nayax-appen tillåter inte anropet (403).";
  }
  if (error.kind === "auth") return "Nayax godtog inte inloggningen (401).";
  return error.message;
}

// -----------------------------------------------------------------------------
// "Testa inloggning" (ägaren)
// -----------------------------------------------------------------------------

export interface NayaxLoginTestResult {
  readonly ok: boolean;
  readonly method: NayaxLoginMethod | null;
  readonly lynx: NayaxPathReport;
  readonly moma: NayaxPathReport | null;
  readonly machines: number;
  /** Ett svenskt besked om helheten. */
  readonly message: string;
}

/**
 * Ägarens test: högst ett försök via Lynx och (bara när det är tillåtet) ett via Nayax-appen.
 * Nollställer ett stoppat läge; misslyckas båda stoppas hämtningen igen. Kastar
 * NayaxLoginError när inget försök görs (spärr, för tätt, inga uppgifter, pågår redan).
 */
export async function testNayaxLogin(
  deps: NayaxLoginDeps,
  dataSourceId: string,
): Promise<NayaxLoginTestResult> {
  const now = deps.now ?? (() => new Date());
  const source = await loadSource(deps.db, dataSourceId);
  if (!source) throw new NayaxLoginError("Datakällan finns inte.");
  const state = readLoginState(source.config);
  const blocked = manualSignInBlock(state, now());
  if (blocked) throw new NayaxLoginError(blocked);
  const creds = await readCredentials(deps.db, source.id);
  if (!creds) throw new NayaxLoginError("Spara användarnamn och lösenord till Nayax först.");
  if (!(await claimManualSignIn(deps.db, source.id, now()))) {
    throw new NayaxLoginError(
      "En inloggning hos Nayax pågår redan eller gjordes nyss. Vänta en minut.",
    );
  }
  await clearSession(deps.db, source.id);

  const startedAt = now();
  const lynxOutcome = await lynxSignIn(creds, options(deps, "lynx"));
  let lynx: NayaxPathReport;
  let tryMoma = !signInBlocksOtherPaths(lynxOutcome);
  let blocking: SignInOutcome | null = signInBlocksOtherPaths(lynxOutcome) ? lynxOutcome : null;
  let success: {
    method: NayaxLoginMethod;
    token: string;
    expiresAt: Date | null;
    machines: number;
  } | null = null;

  if (lynxOutcome.kind === "token") {
    try {
      const machines = await clientFor(deps, "lynx-login", lynxOutcome.token).machines();
      await saveMachines(deps.db, source, machines);
      success = {
        method: "lynx-login",
        token: lynxOutcome.token,
        expiresAt: lynxOutcome.expiresAt,
        machines: machines.length,
      };
      lynx = {
        ok: true,
        outcome: "ok",
        message: `Inloggningen via Lynx fungerar: ${machines.length} automater.`,
      };
      tryMoma = false;
    } catch (error) {
      const kind = error instanceof LynxError ? error.kind : "other";
      lynx = { ok: false, outcome: kind, message: apiMessage(error, "lynx-login") };
      // Bara 401/403 på automaterna: inloggningen gick igenom men Lynx räcker inte.
      tryMoma = kind === "forbidden" || kind === "auth";
    }
  } else {
    lynx = { ok: false, outcome: lynxOutcome.kind, message: signInMessage("lynx", lynxOutcome) };
  }

  let moma: NayaxPathReport | null = null;
  if (!success && tryMoma) {
    const momaOutcome = await momaSignIn(creds, options(deps, "moma"));
    if (momaOutcome.kind === "token") {
      try {
        const machines = await clientFor(deps, "moma", momaOutcome.token).machines();
        await saveMachines(deps.db, source, machines);
        success = {
          method: "moma",
          token: momaOutcome.token,
          expiresAt: momaOutcome.expiresAt,
          machines: machines.length,
        };
        moma = {
          ok: true,
          outcome: "ok",
          message: `Inloggningen via Nayax-appen fungerar: ${machines.length} automater.`,
        };
      } catch (error) {
        const kind = error instanceof LynxError ? error.kind : "other";
        moma = { ok: false, outcome: kind, message: apiMessage(error, "moma") };
      }
    } else {
      moma = { ok: false, outcome: momaOutcome.kind, message: signInMessage("moma", momaOutcome) };
      if (signInBlocksOtherPaths(momaOutcome)) blocking = momaOutcome;
    }
  }

  const at = now().toISOString();
  const lastTest = { at, lynx, moma };
  if (success) {
    await saveSession(deps.db, source.id, success.token, success.method, success.expiresAt);
    await writeNayaxState(deps.db, source.id, "login", {
      method: success.method,
      halted: false,
      haltedAt: null,
      haltedReason: null,
      lockedUntil: null,
      lastSignInAt: startedAt.toISOString(),
      lastSignInOk: true,
      lastAutoSignInAt: null,
      signInLeaseUntil: null,
      lastTest,
      lastError: null,
      lastErrorKind: null,
      machines: success.machines,
    });
    return {
      ok: true,
      method: success.method,
      lynx,
      moma,
      machines: success.machines,
      message: success.method === "lynx-login" ? lynx.message : (moma?.message ?? ""),
    };
  }
  const reason = blocking
    ? signInMessage(lynxOutcome === blocking ? "lynx" : "moma", blocking)
    : (moma?.message ?? lynx.message);
  await halt(
    deps.db,
    source.id,
    now(),
    reason,
    {
      method: null,
      lastSignInAt: startedAt.toISOString(),
      lastSignInOk: false,
      lastTest,
      ...(blocking ? lockedUntil(blocking, startedAt) : {}),
    },
    true,
  );
  return { ok: false, method: null, lynx, moma, machines: 0, message: reason };
}

/** "Stoppa": hämtningen stannar och sessionen glöms. Uppgifterna ligger kvar i Vault. */
export async function stopNayaxLogin(
  deps: Pick<NayaxLoginDeps, "db" | "now">,
  dataSourceId: string,
) {
  const now = (deps.now ?? (() => new Date()))();
  await halt(deps.db, dataSourceId, now, STOPPED_BY_OWNER, { lastErrorKind: "stopped" });
}

// -----------------------------------------------------------------------------
// Hämtningen (cron)
// -----------------------------------------------------------------------------

export interface NayaxLoginPollResult {
  readonly organizationId: string;
  readonly dataSourceId: string;
  readonly ok: boolean;
  readonly skipped: "no_login" | "halted" | "not_tested" | "backoff" | "waiting" | null;
  readonly message: string | null;
  /** Gjorde den här körningen en automatisk inloggning? */
  readonly signedIn: boolean;
  readonly machines: number;
  readonly fetched: number;
  readonly summary: NayaxImportSummary | null;
}

type AutoResult =
  | { kind: "token"; token: string }
  | { kind: "wait"; message: string }
  | { kind: "halted"; message: string };

/** En automatisk inloggning, om reglerna tillåter. Ett försök; misslyckas det stoppas allt. */
async function autoSignIn(
  deps: NayaxLoginDeps,
  source: SourceRow,
  state: NayaxLoginState,
  now: Date,
): Promise<AutoResult> {
  const decision = autoSignInDecision(state, now);
  if (!decision.allowed || !(await claimAutoSignIn(deps.db, source.id, now))) {
    return {
      kind: "wait",
      message:
        "Inloggningen hos Nayax har gått ut. Appen loggar in automatiskt högst en gång per 6 timmar; tryck på ”Testa inloggning” för att logga in nu.",
    };
  }
  const method = state.method!;
  const creds = await readCredentials(deps.db, source.id);
  if (!creds) {
    const message = "Inloggningen till Nayax saknas. Spara användarnamn och lösenord igen.";
    await halt(deps.db, source.id, now, message, { lastSignInOk: false }, true);
    return { kind: "halted", message };
  }
  const outcome = await signIn(deps, method, creds);
  if (outcome.kind !== "token") {
    const message = `Automatisk inloggning misslyckades: ${signInMessage(
      method === "lynx-login" ? "lynx" : "moma",
      outcome,
    )} Hämtningen är stoppad tills du testar inloggningen igen.`;
    await halt(
      deps.db,
      source.id,
      now,
      message,
      { lastSignInAt: now.toISOString(), lastSignInOk: false, ...lockedUntil(outcome, now) },
      true,
    );
    return { kind: "halted", message };
  }
  await saveSession(deps.db, source.id, outcome.token, method, outcome.expiresAt);
  await writeNayaxState(deps.db, source.id, "login", {
    lastSignInAt: now.toISOString(),
    lastSignInOk: true,
    signInLeaseUntil: null,
  });
  return { kind: "token", token: outcome.token };
}

function expired(session: Session, now: Date): boolean {
  return (
    session.expiresAt !== null && session.expiresAt.getTime() - EXPIRY_MARGIN_MS <= now.getTime()
  );
}

const SESSION_REJECTED =
  "Nayax godtog inte sessionen (401) vid hämtningen. Nästa hämtning loggar in automatiskt enligt reglerna (högst en gång per 6 timmar).";

/**
 * Hämtar och läser in en källas senaste köp via inloggningen. Kastar aldrig.
 * `allowSignIn: false` (hämtningen direkt efter ägarens test): ingen automatisk inloggning
 * alls, så att en handling från ägaren aldrig ger mer än testets försök.
 */
export async function pollNayaxLogin(
  deps: NayaxLoginDeps,
  dataSourceId: string,
  opts: { force?: boolean; allowSignIn?: boolean } = {},
): Promise<NayaxLoginPollResult> {
  const allowSignIn = opts.allowSignIn ?? true;
  const now = deps.now ?? (() => new Date());
  const source = await loadSource(deps.db, dataSourceId);
  const base = {
    organizationId: source?.organization_id ?? "",
    dataSourceId,
    signedIn: false,
    machines: 0,
    fetched: 0,
    summary: null,
  };
  if (!source) return { ...base, ok: false, skipped: null, message: "Datakällan finns inte." };
  const state = readLoginState(source.config);
  if (!state.username) {
    return {
      ...base,
      ok: false,
      skipped: "no_login",
      message: "Ingen inloggning till Nayax är sparad.",
    };
  }
  if (state.halted) {
    return {
      ...base,
      ok: false,
      skipped: "halted",
      message: state.haltedReason ?? "Hämtningen är stoppad.",
    };
  }
  if (!state.method || state.lastSignInOk !== true) {
    return { ...base, ok: false, skipped: "not_tested", message: "Testa inloggningen först." };
  }
  if (
    !opts.force &&
    state.lastErrorKind === "rate_limit" &&
    now().getTime() - ms(state.lastErrorAt) < BACKOFF_MS
  ) {
    return { ...base, ok: true, skipped: "backoff", message: "Väntar efter 429 från Nayax." };
  }
  const method = state.method;

  try {
    let session = await readSession(deps.db, source.id);
    if (session && (session.method !== method || expired(session, now()))) session = null;
    let token = session?.token ?? null;
    let signedIn = false;
    if (!token && !allowSignIn) {
      return { ...base, ok: false, skipped: "waiting", message: "Ingen giltig session hos Nayax." };
    }
    if (!token) {
      const r = await autoSignIn(deps, source, state, now());
      if (r.kind !== "token") {
        if (r.kind === "wait") {
          await writeNayaxState(deps.db, source.id, "login", {
            lastErrorAt: now().toISOString(),
            lastError: r.message,
            lastErrorKind: "session_expired",
          });
        }
        return {
          ...base,
          ok: false,
          skipped: r.kind === "wait" ? "waiting" : "halted",
          message: r.message,
        };
      }
      token = r.token;
      signedIn = true;
    }

    let result: Awaited<ReturnType<typeof fetchAndImport>>;
    try {
      result = await fetchAndImport(
        deps,
        source,
        clientFor(deps, method, token),
        "Nayax-inloggning",
      );
    } catch (error) {
      if (!(error instanceof LynxError) || error.kind !== "auth") throw error;
      if (!allowSignIn) {
        await writeNayaxState(deps.db, source.id, "login", {
          lastErrorAt: now().toISOString(),
          lastError: SESSION_REJECTED,
          lastErrorKind: "session_expired",
        });
        return { ...base, ok: false, skipped: "waiting", message: SESSION_REJECTED };
      }
      // 401: sessionen har gått ut hos Nayax. Bara just den sessionen glöms (en annan körning
      // kan redan ha sparat en ny).
      await clearSession(deps.db, source.id, token);
      if (signedIn) {
        const message =
          "Nayax godtog inte den nya inloggningen (401). Hämtningen är stoppad tills du testar inloggningen igen.";
        await halt(deps.db, source.id, now(), message);
        return { ...base, signedIn, ok: false, skipped: "halted", message };
      }
      const r = await autoSignIn(deps, source, state, now());
      if (r.kind !== "token") {
        if (r.kind === "wait") {
          await writeNayaxState(deps.db, source.id, "login", {
            lastErrorAt: now().toISOString(),
            lastError: r.message,
            lastErrorKind: "session_expired",
          });
        }
        return {
          ...base,
          ok: false,
          skipped: r.kind === "wait" ? "waiting" : "halted",
          message: r.message,
        };
      }
      signedIn = true;
      try {
        result = await fetchAndImport(
          deps,
          source,
          clientFor(deps, method, r.token),
          "Nayax-inloggning",
        );
      } catch (again) {
        if (again instanceof LynxError && again.kind === "auth") {
          const message =
            "Nayax godtog inte den nya inloggningen (401). Hämtningen är stoppad tills du testar inloggningen igen.";
          await halt(deps.db, source.id, now(), message);
          return { ...base, signedIn, ok: false, skipped: "halted", message };
        }
        throw again;
      }
    }

    await writeNayaxState(
      deps.db,
      source.id,
      "login",
      result.complete
        ? {
            lastOkAt: now().toISOString(),
            lastError: null,
            lastErrorKind: null,
            machines: result.machines.length,
          }
        : { lastPartialAt: now().toISOString(), machines: result.machines.length },
    );
    return {
      ...base,
      signedIn,
      ok: true,
      skipped: null,
      message: null,
      machines: result.machines.length,
      fetched: result.fetched,
      summary: result.summary,
    };
  } catch (error) {
    const message = apiMessage(error, method);
    await writeNayaxState(deps.db, source.id, "login", {
      lastErrorAt: now().toISOString(),
      lastError: message,
      lastErrorKind: error instanceof LynxError ? error.kind : "other",
    }).catch(() => undefined);
    if (!(error instanceof LynxError)) {
      console.error(
        "[nayax] inloggningen kunde inte läsas",
        error instanceof Error ? error.name : "fel",
      );
    }
    return { ...base, ok: false, skipped: null, message };
  }
}

/** Alla källor med en fungerande inloggning (cron). Stoppade källor hoppas över utan anrop. */
export async function pollAllNayaxLoginSources(
  deps: NayaxLoginDeps,
): Promise<NayaxLoginPollResult[]> {
  const now = deps.now ?? (() => new Date());
  const sources = await query<{ id: string }>(
    deps.db,
    sql`select ds.id::text as id from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.provider = 'nayax' and ds.archived_at is null and o.archived_at is null
          and not o.is_demo and ds.status <> 'paused'
          and ds.config #>> '{nayax,login,username}' is not null
          and coalesce(ds.config #>> '{nayax,login,halted}', 'false') = 'false'
          and ds.config #>> '{nayax,login,lastSignInOk}' = 'true'
        order by ds.created_at`,
  );
  const results: NayaxLoginPollResult[] = [];
  for (const s of sources) {
    if (deps.deadlineAt !== undefined && now().getTime() > deps.deadlineAt) break;
    results.push(await pollNayaxLogin(deps, s.id));
  }
  return results;
}
