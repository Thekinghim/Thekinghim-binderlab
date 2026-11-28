/**
 * Loggen över frågor och svar (tabellen assistant_logs, append-only, RLS).
 *
 * Allt körs som användaren (withUserDbFor). Raden skrivs via
 * private.insert_assistant_log (security definer, nås inte via API:t): ingen medlem kan
 * skriva egna rader direkt, och funktionen kräver användarens eget user_id och hens
 * faktiska roll i organisationen. Var och en läser sina egna rader, men rader skrivna med
 * en roll som ser ekonomi bara så länge användaren fortfarande ser ekonomi (RLS, och samma
 * filter här när rollen är känd). Ägare och admin läser alla i organisationen.
 */

import "server-only";

import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";

import {
  assistantActions,
  assistantConversations,
  assistantLogs,
  type MemberRole,
  type MembershipRole,
} from "@/db/schema";
import { isUuid, withUserDbFor, type SessionUser } from "@/server/access";

import type { HistoryEntry } from "./loop";
import type { AssistantStatus, AssistantUsage, ToolCallRecord, Verification } from "./protocol";

/** Största storlek på ett verktygsresultat i loggen (resten kortas). */
const MAX_RESULT_CHARS = 60_000;
/**
 * Antal tidigare frågor i samtalet som skickas med som historik i textläget (äldre samtal,
 * eller när roll eller verktyg bytts). I ordagrant läge skickas hela transkriptet och långa
 * samtal komprimeras av API:t.
 */
export const HISTORY_LIMIT = 6;

export interface NewLogEntry {
  readonly organizationId: string;
  readonly conversationId: string;
  readonly role: MemberRole;
  readonly question: string;
  readonly answer: string;
  readonly status: AssistantStatus;
  readonly provider: "anthropic" | "local";
  readonly model: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly verification: Verification;
  readonly usage: AssistantUsage;
  readonly error: string | null;
  readonly durationMs: number;
  /** Meddelandena som frågan lade till, oförändrade (ordagrann historik). */
  readonly transcript?: readonly unknown[];
  /** Extra fält i usage (historikläge, refusal-kategori). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/**
 * Största transkript som sparas (tecken JSON). Ett större sparas inte: nästa fråga i samtalet
 * får då tidigare frågor som text (textläget), i stället för att klippa i historiken.
 */
export const MAX_TRANSCRIPT_CHARS = 1_500_000;

/** Ett verktygsanrop i loggen: resultatet kortas om det är mycket stort. */
function compactCall(call: ToolCallRecord): ToolCallRecord {
  const json = JSON.stringify(call.result ?? null);
  if (json.length <= MAX_RESULT_CHARS) return call;
  return {
    ...call,
    result: { kortat: true, tecken: json.length, sammanfattning: call.summary },
  };
}

/**
 * Rollerna vars rader en användare med rollen `role` får läsa bland sina egna: rader
 * skrivna med ekonomi (ägare, admin, läsare) bara om rollen fortfarande ser ekonomi.
 * Samma regel som policyn assistant_logs_select.
 */
export function visibleRowRoles(role: MembershipRole): MemberRole[] {
  if (role === "store") return [];
  if (role === "refiller") return ["refiller"];
  return ["owner", "admin", "viewer", "refiller"];
}

/** Sparar frågan (via private.insert_assistant_log). Returnerar radens id. */
export async function insertLogFor(user: SessionUser, entry: NewLogEntry): Promise<string> {
  const toolCalls = JSON.stringify(entry.toolCalls.map(compactCall));
  const verification = JSON.stringify({ ...entry.verification });
  const usage = JSON.stringify({ ...entry.usage, ...(entry.meta ?? {}) });
  const rawTranscript = JSON.stringify(entry.transcript ?? []);
  const transcript = rawTranscript.length <= MAX_TRANSCRIPT_CHARS ? rawTranscript : "[]";
  return withUserDbFor(user, async (tx) => {
    const [row] = await tx.execute<{ id: string }>(sql`
      select private.insert_assistant_log(
        ${entry.organizationId}::uuid,
        ${entry.conversationId}::uuid,
        ${entry.role}::public.member_role,
        ${entry.question},
        ${entry.answer.slice(0, 50_000)},
        ${entry.status},
        ${entry.provider},
        ${entry.model.slice(0, 100)},
        ${toolCalls}::jsonb,
        ${verification}::jsonb,
        ${usage}::jsonb,
        ${entry.error ? entry.error.slice(0, 2000) : null},
        ${Math.max(0, Math.round(entry.durationMs))}::integer,
        ${transcript}::jsonb
      ) as id`);
    if (!row?.id) throw new Error("assistant_logs: raden sparades inte.");
    return row.id;
  });
}

/** En rad i loggen som den visas på sidan. */
export interface LogRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly userId: string | null;
  readonly role: MembershipRole;
  readonly question: string;
  readonly answer: string;
  readonly status: AssistantStatus;
  readonly provider: "anthropic" | "local";
  readonly model: string;
  readonly toolCalls: ToolCallRecord[];
  readonly verification: Verification;
  readonly durationMs: number;
  readonly error: string | null;
  readonly createdAt: string;
}

function toRecord(row: typeof assistantLogs.$inferSelect): LogRecord {
  const verification = row.verification as Partial<Verification>;
  return {
    id: row.id,
    conversationId: row.conversationId,
    userId: row.userId,
    role: row.role,
    question: row.question,
    answer: row.answer,
    status: row.status,
    provider: row.provider,
    model: row.model,
    toolCalls: (Array.isArray(row.toolCalls) ? row.toolCalls : []) as ToolCallRecord[],
    verification: {
      checked: typeof verification.checked === "number" ? verification.checked : 0,
      unverified: Array.isArray(verification.unverified) ? verification.unverified.map(String) : [],
    },
    durationMs: row.durationMs,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Filter på nuvarande roll (utöver RLS). */
export interface RoleFilter {
  /** Användarens roll nu: bara rader som rollen får se (visibleRowRoles). */
  readonly role?: MembershipRole;
}

function roleCondition(options: RoleFilter) {
  if (!options.role) return undefined;
  const roles = visibleRowRoles(options.role);
  return roles.length > 0 ? inArray(assistantLogs.role, roles) : sql`false`;
}

/**
 * Tidigare frågor i samtalet (användarens egna), äldst först, som historik till modellen.
 * Bara besvarade frågor; de senaste HISTORY_LIMIT. Rader som användarens nuvarande roll
 * inte får se (t.ex. ekonomisvar efter en nedgradering) skickas aldrig med.
 */
export async function loadConversationFor(
  user: SessionUser,
  organizationId: string,
  conversationId: string,
  options: RoleFilter = {},
): Promise<HistoryEntry[]> {
  if (!isUuid(conversationId)) return [];
  const rows = await withUserDbFor(user, (tx) =>
    tx
      .select()
      .from(assistantLogs)
      .where(
        and(
          eq(assistantLogs.organizationId, organizationId),
          eq(assistantLogs.conversationId, conversationId),
          eq(assistantLogs.userId, user.userId),
          inArray(assistantLogs.status, ["answered", "unverified"]),
          roleCondition(options),
        ),
      )
      .orderBy(desc(assistantLogs.createdAt))
      .limit(HISTORY_LIMIT),
  );
  return rows.reverse().map((row) => {
    const record = toRecord(row);
    return {
      question: record.question,
      answer: record.answer,
      sources: record.toolCalls.filter((c) => c.ok).map((c) => c.result),
    };
  });
}

/** Användarens senaste frågor i organisationen, nyast först. */
export async function listRecentFor(
  user: SessionUser,
  organizationId: string,
  limit = 20,
  options: RoleFilter = {},
): Promise<LogRecord[]> {
  const rows = await withUserDbFor(user, (tx) =>
    tx
      .select()
      .from(assistantLogs)
      .where(
        and(
          eq(assistantLogs.organizationId, organizationId),
          eq(assistantLogs.userId, user.userId),
          roleCondition(options),
        ),
      )
      .orderBy(desc(assistantLogs.createdAt))
      .limit(limit),
  );
  return rows.map(toRecord);
}

/** Antal frågor användaren ställt i organisationen (som rollen får se). */
export async function countFor(
  user: SessionUser,
  organizationId: string,
  options: RoleFilter = {},
): Promise<number> {
  const [row] = await withUserDbFor(user, (tx) =>
    tx
      .select({ n: count() })
      .from(assistantLogs)
      .where(
        and(
          eq(assistantLogs.organizationId, organizationId),
          eq(assistantLogs.userId, user.userId),
          roleCondition(options),
        ),
      ),
  );
  return row?.n ?? 0;
}

/** En rad ur loggen (användarens egen, eller valfri i organisationen för ägare och admin). */
export async function getLogFor(
  user: SessionUser,
  organizationId: string,
  id: string,
): Promise<LogRecord | null> {
  if (!isUuid(id)) return null;
  const [row] = await withUserDbFor(user, (tx) =>
    tx
      .select()
      .from(assistantLogs)
      .where(and(eq(assistantLogs.organizationId, organizationId), eq(assistantLogs.id, id)))
      .limit(1),
  );
  return row ? toRecord(row) : null;
}

// ---------------------------------------------------------------------------
// Assistenten v2: samtal och ordagrann historik
// ---------------------------------------------------------------------------

/** Samtalets frysta sammanhang (assistant_conversations). */
export interface ConversationRecord {
  readonly id: string;
  readonly role: MembershipRole;
  readonly model: string;
  readonly toolsHash: string;
  readonly systemContext: string;
  readonly questions: number;
}

/** Användarens eget samtal, eller null. */
export async function getConversationFor(
  user: SessionUser,
  organizationId: string,
  conversationId: string,
): Promise<ConversationRecord | null> {
  if (!isUuid(conversationId)) return null;
  const [row] = await withUserDbFor(user, (tx) =>
    tx
      .select()
      .from(assistantConversations)
      .where(
        and(
          eq(assistantConversations.organizationId, organizationId),
          eq(assistantConversations.id, conversationId),
          eq(assistantConversations.userId, user.userId),
        ),
      )
      .limit(1),
  );
  return row
    ? {
        id: row.id,
        role: row.role,
        model: row.model,
        toolsHash: row.toolsHash,
        systemContext: row.systemContext,
        questions: row.questions,
      }
    : null;
}

/**
 * Startar ett samtal med fryst sammanhang (private.start_assistant_conversation). false om
 * id:t redan används (av någon annan, eller ett samtidigt anrop).
 */
export async function startConversationFor(
  user: SessionUser,
  entry: {
    organizationId: string;
    conversationId: string;
    role: MemberRole;
    model: string;
    toolsHash: string;
    systemContext: string;
    title: string;
  },
): Promise<boolean> {
  if (!isUuid(entry.conversationId)) return false;
  return withUserDbFor(user, async (tx) => {
    const [row] = await tx.execute<{ ok: boolean }>(sql`
      select private.start_assistant_conversation(
        ${entry.conversationId}::uuid, ${entry.organizationId}::uuid,
        ${entry.role}::public.member_role, ${entry.model}, ${entry.toolsHash},
        ${entry.systemContext}, ${entry.title.slice(0, 200)}
      ) as ok`);
    return row?.ok === true;
  });
}

/** Tidigare frågor i samtalet, ordagrant (transkripten i ordning). */
export interface TranscriptHistory {
  /** Alla tidigare frågor har ett transkript: ordagrant läge går att använda. */
  readonly complete: boolean;
  readonly messages: unknown[];
  /** Verktygsresultaten bakom tidigare svar (underlag i kontrollen). */
  readonly sources: unknown[];
  /** När den senaste frågan sparades (för åtgärder som avgjorts sedan dess). */
  readonly lastAt: Date | null;
  readonly count: number;
}

/**
 * Transkripten från användarens tidigare frågor i samtalet, äldst först. Bara rader som
 * rollen får se nu. `complete` är false om någon fråga saknar transkript (äldre loggar, ett
 * fel eller ett för stort transkript): då används textläget.
 */
export async function loadTranscriptFor(
  user: SessionUser,
  organizationId: string,
  conversationId: string,
  options: RoleFilter = {},
): Promise<TranscriptHistory> {
  if (!isUuid(conversationId)) {
    return { complete: true, messages: [], sources: [], lastAt: null, count: 0 };
  }
  const rows = await withUserDbFor(user, (tx) =>
    tx
      .select()
      .from(assistantLogs)
      .where(
        and(
          eq(assistantLogs.organizationId, organizationId),
          eq(assistantLogs.conversationId, conversationId),
          eq(assistantLogs.userId, user.userId),
          roleCondition(options),
        ),
      )
      .orderBy(asc(assistantLogs.createdAt))
      .limit(200),
  );
  const messages: unknown[] = [];
  const sources: unknown[] = [];
  let complete = true;
  for (const row of rows) {
    const t = Array.isArray(row.transcript) ? row.transcript : [];
    // Frågor som avbröts, felade eller avböjdes har inget transkript och hoppas över; en
    // besvarad fråga utan transkript gör att textläget används.
    if (t.length === 0) {
      if (row.status === "answered" || row.status === "unverified") complete = false;
      continue;
    }
    messages.push(...t);
    const calls = (Array.isArray(row.toolCalls) ? row.toolCalls : []) as ToolCallRecord[];
    sources.push(row.question, ...calls.filter((c) => c.ok).map((c) => c.result));
  }
  return {
    complete,
    messages,
    sources,
    lastAt: rows.length > 0 ? rows[rows.length - 1]!.createdAt : null,
    count: rows.length,
  };
}

// ---------------------------------------------------------------------------
// Samtalslistan och ett samtal i chatten (UI)
// ---------------------------------------------------------------------------

/** Ett tidigare samtal i listan ("Samtal"). */
export interface ConversationListItem {
  readonly id: string;
  readonly title: string;
  readonly questions: number;
  readonly updatedAt: string;
}

/**
 * Användarens egna samtal, senast använda först. Bara samtal som rollen får se nu (samma
 * regel som raderna i loggen) och som har minst en fråga.
 */
export async function listConversationsFor(
  user: SessionUser,
  organizationId: string,
  limit = 20,
  options: RoleFilter = {},
): Promise<ConversationListItem[]> {
  const roles = options.role ? visibleRowRoles(options.role) : null;
  if (roles && roles.length === 0) return [];
  const rows = await withUserDbFor(user, (tx) =>
    tx
      .select({
        id: assistantConversations.id,
        title: assistantConversations.title,
        questions: assistantConversations.questions,
        updatedAt: assistantConversations.updatedAt,
      })
      .from(assistantConversations)
      .where(
        and(
          eq(assistantConversations.organizationId, organizationId),
          eq(assistantConversations.userId, user.userId),
          roles ? inArray(assistantConversations.role, roles) : undefined,
          sql`${assistantConversations.questions} > 0`,
        ),
      )
      .orderBy(desc(assistantConversations.updatedAt))
      .limit(limit),
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    questions: r.questions,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Läget för ett åtgärdsförslag, som kortet visar det när ett samtal öppnas igen. */
export type ProposalState = "proposed" | "running" | "done" | "failed" | "cancelled" | "expired";

export interface ProposalStatus {
  readonly state: ProposalState;
  readonly message: string | null;
}

/** En fråga i samtalet som den visas i chatten (äldst först). */
export interface ConversationTurnRecord extends LogRecord {
  /** Läget för förslagen i svaret (id → läge), ur assistant_actions. */
  readonly proposals: Readonly<Record<string, ProposalStatus>>;
}

/**
 * Hela samtalet för chatten: användarens egna frågor, äldst först (högst 100), med läget för
 * åtgärdsförslagen. Bara rader som rollen får se nu.
 */
export async function loadConversationTurnsFor(
  user: SessionUser,
  organizationId: string,
  conversationId: string,
  options: RoleFilter = {},
): Promise<ConversationTurnRecord[]> {
  if (!isUuid(conversationId)) return [];
  return withUserDbFor(user, async (tx) => {
    const rows = await tx
      .select()
      .from(assistantLogs)
      .where(
        and(
          eq(assistantLogs.organizationId, organizationId),
          eq(assistantLogs.conversationId, conversationId),
          eq(assistantLogs.userId, user.userId),
          roleCondition(options),
        ),
      )
      .orderBy(asc(assistantLogs.createdAt))
      .limit(100);
    const records = rows.map(toRecord);
    const ids = records.flatMap((r) =>
      r.toolCalls.flatMap((c) => (c.proposal && isUuid(c.proposal.id) ? [c.proposal.id] : [])),
    );
    // Förslagen läses under RLS (bara ägare och admin): andra får inga rader och ser kortet
    // som utgånget.
    const actions =
      ids.length === 0
        ? []
        : await tx
            .select({
              id: assistantActions.id,
              status: assistantActions.status,
              expiresAt: assistantActions.expiresAt,
              result: assistantActions.result,
              error: assistantActions.error,
            })
            .from(assistantActions)
            .where(
              and(
                eq(assistantActions.organizationId, organizationId),
                inArray(assistantActions.id, ids),
              ),
            );
    const now = Date.now();
    const byId = new Map<string, ProposalStatus>();
    for (const a of actions) {
      const result = a.result as { message?: unknown } | null;
      const message = typeof result?.message === "string" ? result.message : (a.error ?? null);
      const state: ProposalState =
        a.status === "proposed" && a.expiresAt.getTime() <= now
          ? "expired"
          : (a.status as ProposalState);
      byId.set(a.id, { state, message });
    }
    return records.map((r) => {
      const proposals: Record<string, ProposalStatus> = {};
      for (const c of r.toolCalls) {
        if (!c.proposal) continue;
        proposals[c.proposal.id] = byId.get(c.proposal.id) ?? { state: "expired", message: null };
      }
      return { ...r, proposals };
    });
  });
}
