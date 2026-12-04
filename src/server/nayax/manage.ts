/**
 * Datakällor → kortet "Nayax": ladda upp en exporterad fil, spara token för Lynx API, testa
 * anslutningen och hämta nu. Bundet till en verifierad användare (Viewer); bara ägare och
 * admin, aldrig i en demo. Läsningen görs som användaren med RLS; inläsningen och anropen
 * till Nayax görs av servern (systemrollen) för just organisationens datakälla.
 */

import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { getServiceDb, type Db, type Tx } from "@/db/client";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";
import { pgErrorOf } from "@/server/errors";

import type { LynxApi } from "./lynx";
import {
  pollNayaxLogin,
  readLoginState,
  stopNayaxLogin,
  testNayaxLogin,
  type NayaxLoginDeps,
  type NayaxLoginState,
  type NayaxLoginTestResult,
} from "./login-sync";
import {
  pollNayaxSource,
  testNayaxConnection,
  type NayaxConnectionTest,
  type NayaxPollResult,
} from "./lynx-sync";
import { NayaxFileError, parseNayaxFile, type NayaxParseResult } from "./parse";
import {
  importNayaxSales,
  nayaxSourceId,
  reconcilePending,
  type NayaxImportSummary,
} from "./reconcile";

type Row = Record<string, unknown>;

export class NayaxSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NayaxSetupError";
  }
}

export const saveNayaxTokenSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, "Klistra in token från Nayax.")
    .max(4000, "Token får vara högst 4000 tecken.")
    .regex(/^\S+$/u, "Token får inte innehålla mellanslag eller radbrytningar."),
});

export const saveNayaxLoginSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1, "Skriv användarnamnet till Nayax.")
    .max(200, "Användarnamnet får vara högst 200 tecken.")
    .regex(/^[^\u0000-\u001f\u007f]+$/u, "Användarnamnet får inte innehålla radbrytningar."),
  // Lösenordet trimmas inte (mellanslag kan höra till det).
  password: z
    .string()
    .min(1, "Skriv lösenordet till Nayax.")
    .max(200, "Lösenordet får vara högst 200 tecken.")
    .regex(/^[^\u0000-\u001f\u007f]+$/u, "Lösenordet får inte innehålla radbrytningar."),
});

export interface NayaxDeps {
  serviceDb?: Db;
  connect?: (token: string) => LynxApi;
  /** Nayax-inloggningen: låtsasservern i testerna. */
  login?: Omit<NayaxLoginDeps, "db">;
}

async function query<T extends Row>(tx: Tx | Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

async function asOperator<T>(viewer: Viewer, fn: (tx: Tx) => Promise<T>): Promise<T> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  return withUserDbFor(viewer.user, fn);
}

/** Ägare/admin och inte en demo. */
async function requireNayaxOperator(viewer: Viewer): Promise<void> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new NayaxSetupError(DEMO_MESSAGES.integrations);
  }
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export interface NayaxLoginPanel {
  username: string;
  savedAt: string | null;
  method: NayaxLoginState["method"];
  halted: boolean;
  haltedAt: string | null;
  haltedReason: string | null;
  lockedUntil: string | null;
  lastSignInAt: string | null;
  lastSignInOk: boolean | null;
  lastAutoSignInAt: string | null;
  lastTest: NayaxLoginState["lastTest"];
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  machines: number | null;
}

function loginPanel(config: unknown): NayaxLoginPanel | null {
  const l = readLoginState(config);
  if (!l.username) return null;
  return {
    username: l.username,
    savedAt: l.savedAt,
    method: l.method,
    halted: l.halted,
    haltedAt: l.haltedAt,
    haltedReason: l.haltedReason,
    lockedUntil: l.lockedUntil,
    lastSignInAt: l.lastSignInAt,
    lastSignInOk: l.lastSignInOk,
    lastAutoSignInAt: l.lastAutoSignInAt,
    lastTest: l.lastTest,
    lastOkAt: l.lastOkAt,
    lastErrorAt: l.lastErrorAt,
    lastError: l.lastError,
    machines: l.machines,
  };
}

export interface NayaxPanelData {
  source: {
    id: string;
    tokenLast4: string | null;
    tokenSavedAt: string | null;
    lynx: {
      lastOkAt: string | null;
      lastErrorAt: string | null;
      lastError: string | null;
      machines: number | null;
    };
    /** Nayax-inloggningen: användarnamnet och läget, aldrig lösenordet eller en token. */
    login: NayaxLoginPanel | null;
    transactions: number;
    created: number;
    matchedAwish: number;
    replacedGap: number;
    unmapped: number;
    untitled: number;
    latestPaidAt: string | null;
    lastImportAt: string | null;
  } | null;
}

/** Kortet: datakällan och siffrorna (som användaren med RLS). */
export async function loadNayaxPanelFor(viewer: Viewer): Promise<NayaxPanelData> {
  return asOperator(viewer, async (tx) => {
    const [row] = await query(
      tx,
      sql`select ds.id::text as id, ds.config,
                 (select count(*) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id)::int as total,
                 (select count(*) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id
                     and n.status = 'created')::int as created,
                 (select count(*) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id
                     and n.status = 'matched_awish')::int as matched,
                 (select count(*) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id
                     and n.status = 'replaced_gap')::int as replaced,
                 (select count(*) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id
                     and n.status = 'unmapped')::int as unmapped,
                 (select count(*) from public.orders o
                   where o.organization_id = ds.organization_id and o.data_source_id = ds.id
                     and o.title_id is null and o.replaced_by_order_id is null)::int as untitled,
                 (select max(n.paid_at) from public.nayax_transactions n
                   where n.organization_id = ds.organization_id and n.data_source_id = ds.id) as latest_paid_at,
                 (select max(i.finished_at) from public.imports i
                   where i.organization_id = ds.organization_id and i.data_source_id = ds.id
                     and i.status = 'succeeded') as last_import_at
          from public.data_sources ds
          where ds.organization_id = ${viewer.organization.id}::uuid and ds.provider = 'nayax'
            and ds.archived_at is null
          limit 1`,
    );
    if (!row) return { source: null };
    const nayax = ((row.config as Record<string, unknown> | null)?.nayax ?? {}) as Record<
      string,
      Record<string, unknown> | undefined
    >;
    const token = nayax.token ?? {};
    const lynx = nayax.lynx ?? {};
    const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    return {
      source: {
        id: String(row.id),
        tokenLast4: typeof token.tokenLast4 === "string" ? token.tokenLast4 : null,
        tokenSavedAt: str(token.savedAt),
        lynx: {
          lastOkAt: str(lynx.lastOkAt),
          lastErrorAt: str(lynx.lastErrorAt),
          lastError: str(lynx.lastError),
          machines: typeof lynx.machines === "number" ? lynx.machines : null,
        },
        login: loginPanel(row.config),
        transactions: Number(row.total),
        created: Number(row.created),
        matchedAwish: Number(row.matched),
        replacedGap: Number(row.replaced),
        unmapped: Number(row.unmapped),
        untitled: Number(row.untitled),
        latestPaidAt: iso(row.latest_paid_at),
        lastImportAt: iso(row.last_import_at),
      },
    };
  });
}

export interface NayaxUploadResult {
  summary: NayaxImportSummary;
  format: NayaxParseResult["format"];
  rows: number;
  skipped: NayaxParseResult["skipped"];
  problems: NayaxParseResult["problems"];
  warnings: string[];
}

/** Läser in en exporterad fil från Nayax Core. Kastar NayaxFileError/NayaxSetupError. */
export async function uploadNayaxFileFor(
  viewer: Viewer,
  file: { name: string; bytes: Uint8Array },
  deps: NayaxDeps = {},
): Promise<NayaxUploadResult> {
  await requireNayaxOperator(viewer);
  const parsed = await parseNayaxFile(file.bytes, {
    localTimeZone: viewer.organization.timezone || "Europe/Stockholm",
  });
  if (parsed.sales.length === 0) {
    throw new NayaxFileError(
      parsed.rows === 0
        ? "Filen har inga köp."
        : "Filen har inga avräknade köp i SEK (nekade, avbrutna och andra valutor räknas inte).",
    );
  }
  const db = deps.serviceDb ?? getServiceDb();
  const summary = await importNayaxSales(db, {
    organizationId: viewer.organization.id,
    sales: parsed.sales,
    trigger: "upload",
    fileName: (file.name.trim() || "Nayax-export").slice(0, 200),
    fileSha256: createHash("sha256").update(file.bytes).digest("hex"),
    actorUserId: viewer.user.userId,
  });
  return {
    summary,
    format: parsed.format,
    rows: parsed.rows,
    skipped: parsed.skipped,
    problems: parsed.problems,
    warnings: parsed.warnings,
  };
}

function rpcError(error: unknown, fn = "nayax_save_token"): never {
  const pg = pgErrorOf(error);
  if (pg && ["22023", "42501", "P0002", "BL092"].includes(pg.code ?? "") && pg.message) {
    throw new NayaxSetupError(pg.message);
  }
  // Aldrig frågans parametrar (token, lösenord) i felet.
  throw Object.assign(
    new Error(`${fn} misslyckades${pg ? ` (SQLSTATE ${pg.code})` : ""}.`),
    pg ? { code: pg.code, severity: "ERROR" } : {},
  );
}

/** Sparar token (Vault). Skapar datakällan "Nayax" om den saknas. */
export async function saveNayaxTokenFor(
  viewer: Viewer,
  input: z.infer<typeof saveNayaxTokenSchema>,
  deps: NayaxDeps = {},
): Promise<{ dataSourceId: string }> {
  await requireNayaxOperator(viewer);
  const orgId = viewer.organization.id;
  const id = await nayaxSourceId(deps.serviceDb ?? getServiceDb(), orgId);
  await asOperator(viewer, async (tx) => {
    try {
      await tx.execute(
        sql`select public.nayax_save_token(${orgId}::uuid, ${id}::uuid, ${input.token})`,
      );
    } catch (error) {
      rpcError(error);
    }
  });
  return { dataSourceId: id };
}

async function operatorSourceId(viewer: Viewer): Promise<string> {
  const id = await asOperator(viewer, async (tx) => {
    const [row] = await query<{ id: string }>(
      tx,
      sql`select id::text as id from public.data_sources
          where organization_id = ${viewer.organization.id}::uuid and provider = 'nayax'
            and archived_at is null`,
    );
    return row?.id ?? null;
  });
  if (!id) throw new NayaxSetupError("Spara token från Nayax först.");
  return id;
}

export async function testNayaxConnectionFor(
  viewer: Viewer,
  deps: NayaxDeps = {},
): Promise<NayaxConnectionTest> {
  await requireNayaxOperator(viewer);
  const id = await operatorSourceId(viewer);
  return testNayaxConnection({ db: deps.serviceDb ?? getServiceDb(), connect: deps.connect }, id);
}

export async function pollNayaxNowFor(
  viewer: Viewer,
  deps: NayaxDeps = {},
): Promise<NayaxPollResult> {
  await requireNayaxOperator(viewer);
  const id = await operatorSourceId(viewer);
  return pollNayaxSource({ db: deps.serviceDb ?? getServiceDb(), connect: deps.connect }, id, {
    force: true,
  });
}

/**
 * Efter en koppling under Datakällor: köpen som väntade på automaten stäms av nu. Gör
 * ingenting utan datakälla för Nayax eller i en demo.
 */
export async function reconcileNayaxPendingFor(
  viewer: Viewer,
  deps: NayaxDeps = {},
): Promise<{ created: number; matchedAwish: number; replacedGap: number } | null> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  const db = deps.serviceDb ?? getServiceDb();
  const org = viewer.organization.id;
  const [source] = await query<{ id: string }>(
    db,
    sql`select ds.id::text as id from public.data_sources ds
        join public.organizations o on o.id = ds.organization_id
        where ds.organization_id = ${org}::uuid and ds.provider = 'nayax'
          and ds.archived_at is null and not o.is_demo`,
  );
  if (!source) return null;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:nayax-match:${org}`}, 0))`,
    );
    const c = await reconcilePending(tx, org, source.id, null);
    return { created: c.created, matchedAwish: c.matchedAwish, replacedGap: c.replacedGap };
  });
}

// -----------------------------------------------------------------------------
// Nayax-inloggning (automatiskt): användarnamn och lösenord, se ./login-sync.ts
// -----------------------------------------------------------------------------

export interface NayaxLoginActionResult extends NayaxLoginTestResult {
  /** Köpen som hämtades direkt efter en lyckad inloggning. */
  fetched: number;
  created: number;
}

function loginDeps(deps: NayaxDeps): NayaxLoginDeps {
  return { ...deps.login, db: deps.serviceDb ?? getServiceDb() };
}

async function loginSourceId(viewer: Viewer, deps: NayaxDeps): Promise<string> {
  const id = await operatorSourceId(viewer).catch(() => null);
  if (!id) throw new NayaxSetupError("Spara användarnamn och lösenord till Nayax först.");
  const db = deps.serviceDb ?? getServiceDb();
  const [row] = await query<{ username: string | null }>(
    db,
    sql`select ds.config #>> '{nayax,login,username}' as username from public.data_sources ds
        where ds.id = ${id}::uuid and ds.organization_id = ${viewer.organization.id}::uuid`,
  );
  if (!row?.username)
    throw new NayaxSetupError("Spara användarnamn och lösenord till Nayax först.");
  return id;
}

/** Testet och, när det lyckas, en hämtning direkt (köpen syns utan att vänta på cron). */
async function testAndFetch(deps: NayaxDeps, id: string): Promise<NayaxLoginActionResult> {
  const d = loginDeps(deps);
  const result = await testNayaxLogin(d, id);
  if (!result.ok) return { ...result, fetched: 0, created: 0 };
  // Ingen automatisk inloggning i samma handling: testets försök är det enda.
  const poll = await pollNayaxLogin(d, id, { force: true, allowSignIn: false });
  return {
    ...result,
    fetched: poll.fetched,
    created: (poll.summary?.created ?? 0) + (poll.summary?.replacedGap ?? 0),
  };
}

/**
 * "Spara och testa inloggning": användarnamn och lösenord i Vault (ägare och admin), sedan
 * ett test (högst ett försök per väg). Skapar datakällan "Nayax" om den saknas.
 */
export async function saveAndTestNayaxLoginFor(
  viewer: Viewer,
  input: z.infer<typeof saveNayaxLoginSchema>,
  deps: NayaxDeps = {},
): Promise<NayaxLoginActionResult> {
  await requireNayaxOperator(viewer);
  const orgId = viewer.organization.id;
  const db = deps.serviceDb ?? getServiceDb();
  const id = await nayaxSourceId(db, orgId);
  await asOperator(viewer, async (tx) => {
    try {
      await tx.execute(
        sql`select public.nayax_save_login(${orgId}::uuid, ${id}::uuid, ${input.username}, ${input.password})`,
      );
    } catch (error) {
      rpcError(error, "nayax_save_login");
    }
  });
  return testAndFetch(deps, id);
}

/** "Testa inloggning" med de sparade uppgifterna. Startar en stoppad hämtning igen. */
export async function testNayaxLoginFor(
  viewer: Viewer,
  deps: NayaxDeps = {},
): Promise<NayaxLoginActionResult> {
  await requireNayaxOperator(viewer);
  const id = await loginSourceId(viewer, deps);
  return testAndFetch(deps, id);
}

/** "Stoppa": ingen hämtning och ingen inloggning förrän ägaren testar igen. */
export async function stopNayaxLoginFor(viewer: Viewer, deps: NayaxDeps = {}): Promise<void> {
  await requireNayaxOperator(viewer);
  const id = await loginSourceId(viewer, deps);
  await stopNayaxLogin({ db: deps.serviceDb ?? getServiceDb(), now: deps.login?.now }, id);
}

/** "Ta bort inloggningen": hemligheterna töms (Vault) och läget tas bort. */
export async function deleteNayaxLoginFor(viewer: Viewer, deps: NayaxDeps = {}): Promise<void> {
  await requireNayaxOperator(viewer);
  const id = await loginSourceId(viewer, deps);
  await asOperator(viewer, async (tx) => {
    try {
      await tx.execute(
        sql`select public.nayax_delete_login(${viewer.organization.id}::uuid, ${id}::uuid)`,
      );
    } catch (error) {
      rpcError(error, "nayax_delete_login");
    }
  });
}
