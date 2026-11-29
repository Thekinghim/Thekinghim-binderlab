/**
 * Verktygsloopen: frågan → modellen → verktyg → modellen … → svar. Varje varv strömmas;
 * verktygen körs med validerade parametrar och bara om rollen har dem. Svaret kontrolleras
 * till sist mot verktygsresultaten (verify.ts).
 *
 * Historiken skickas tillbaka oförändrad (assistentens innehåll, även tänkandeblock med
 * signatur, serververktyg, fallback- och compaction-block, läggs till som det kom), både inom
 * en fråga och mellan frågorna i ett samtal: transkriptet från tidigare frågor (`transcript`)
 * läggs först, i ordning, och loopen returnerar det den här frågan lade till, så att det kan
 * sparas och skickas tillbaka ordagrant nästa gång. Inget klipps eller skrivs om (preserved
 * thinking på Opus 5.5 kontrollerar att tidigare tänkande hör till exakt samma prefix).
 * Utan transkript (äldre samtal, eller när roll eller verktyg bytts) skickas tidigare frågor
 * som text (`history`).
 *
 * Ingen databas här: verktygen får sitt sammanhang (ToolContext) och klienten är utbytbar,
 * så att hela loopen kan testas med en mockad klient.
 */

import Anthropic from "@anthropic-ai/sdk";

import { DomainError } from "@/domain";
import { AuthorizationError } from "@/server/access";

import { echoContent } from "./echo";

/** Verktyg som bara visar något under svaret; text i samma varv är en del av svaret. */
const PRESENTATION_TOOLS = new Set(["foresla_knapp", "spara_minne", "foresla_atgard"]);
import { withToolHrefs } from "./links";
import type {
  ModelClient,
  ModelMessage,
  ModelMessageParam,
  ModelSystemBlock,
  ModelTool,
} from "./model-client";
import type {
  AssistantEvent,
  AssistantStatus,
  AssistantUsage,
  ProposedAction,
  SavedMemoryEvent,
  ToolCallRecord,
  ToolLink,
  Verification,
} from "./protocol";
import { ToolInputError, type AssistantTool, type ToolContext } from "./tools/common";
import { verifyNumbers } from "./verify";

/**
 * Högst så många varv (anrop till modellen) per fråga. Räcker för flerstegsfrågor
 * ("varför gick vinsten ner, och vad ska jag göra?": förändring → lönsamhet → räckvidd →
 * knappar) men är ett hårt tak mot kostnad och loopar.
 */
export const MAX_TURNS = 20;
/**
 * Högst så många utdatatokens (tänkande + text) per fråga, över alla varv. Månadstaket
 * kontrolleras före frågan; det här taket hindrar att en enda fråga drar iväg.
 */
export const MAX_OUTPUT_TOKENS_PER_QUESTION = 120_000;
/** Högst så många försök med ett varv vars verktygsparametrar inte gick att tolka. */
const MAX_JSON_RETRIES = 2;

export interface HistoryEntry {
  readonly question: string;
  readonly answer: string;
  /** Verktygsresultaten bakom svaret (räknas som underlag i kontrollen). */
  readonly sources: readonly unknown[];
}

export interface RunArgs {
  readonly client: ModelClient;
  readonly tools: readonly AssistantTool<never>[];
  readonly modelTools: readonly ModelTool[];
  readonly ctx: ToolContext;
  readonly system: readonly ModelSystemBlock[];
  /** Tidigare frågor som text (textläget). Används bara när `transcript` saknas. */
  readonly history: readonly HistoryEntry[];
  /**
   * Meddelandena från tidigare frågor i samtalet, ordagrant och i ordning (ordagrant läge).
   * Läggs först, före den nya frågan.
   */
  readonly transcript?: readonly ModelMessageParam[];
  /** Underlag från tidigare frågor (verktygsresultat) som kontrollen godtar. */
  readonly priorSources?: readonly unknown[];
  /** Annat underlag som kontrollen godtar (t.ex. minnet). */
  readonly extraSources?: readonly unknown[];
  readonly question: string;
  readonly emit: (event: AssistantEvent) => void;
  readonly signal?: AbortSignal;
  readonly maxTurns?: number;
  /** Anropas för varje kört verktyg (så att anroparen kan logga dem även om loopen avbryts). */
  readonly onToolCall?: (record: ToolCallRecord) => void;
  /**
   * Verktygsresultat som hämtats i förväg (sidans sammanfattning, som modellen fick i
   * systemprompten). Räknas som underlag i kontrollen och visas i underlaget.
   */
  readonly prefetched?: readonly ToolCallRecord[];
  /** Data före frågan i användarens meddelande (sidans sammanfattning), eller utelämnad. */
  readonly questionNote?: string | null;
  /**
   * Förbrukningen räknas upp här under loopen, så att anroparen kan logga den (och räkna
   * den mot månadstaket) även när frågan avbryts eller API:t felar mitt i.
   */
  readonly usage?: MutableUsage;
}

export interface MutableUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  webSearches: number;
}

export function emptyUsage(): MutableUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    turns: 0,
    webSearches: 0,
  };
}

export interface RunResult {
  readonly status: AssistantStatus;
  /**
   * Meddelandena som den här frågan lade till (användarmeddelandet, varje assistentinnehåll
   * oförändrat, verktygsresultaten), att spara och skicka tillbaka i nästa fråga.
   */
  readonly transcript: ModelMessageParam[];
  /** Åtgärdsförslag i svaret. */
  readonly proposals: ProposedAction[];
  /** Minnen som sparades. */
  readonly memories: SavedMemoryEvent[];
  /** Följdfrågor (chips), högst 3. */
  readonly followups: string[];
  /** stop_details.category vid refusal (loggas). */
  readonly refusalCategory?: string | null;
  readonly answer: string;
  readonly toolCalls: ToolCallRecord[];
  readonly verification: Verification;
  readonly usage: AssistantUsage;
  /** Knapparna som modellen föreslog (foresla_knapp), högst 3. */
  readonly actions: ToolLink[];
  /**
   * Modellen som svarade i sista varvet (message.model). Kan skilja sig från den
   * konfigurerade när API:t använder en reservmodell. null om inget varv blev klart.
   */
  readonly model: string | null;
}

/** Ett fel i varvet som inte är ett API-fel: parametrarna gick inte att tolka. */
function isParseFailure(error: unknown): boolean {
  return (
    !(error instanceof Anthropic.APIError) &&
    !(error instanceof Error && error.name === "AbortError")
  );
}

function textOf(message: ModelMessage): string {
  return message.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

function errorText(error: unknown): string {
  if (error instanceof ToolInputError) return error.message;
  if (error instanceof AuthorizationError) return "Din roll får inte använda det här verktyget.";
  if (error instanceof DomainError) return error.message;
  return "Verktyget kunde inte räkna fram ett resultat (internt fel).";
}

/** Kör ett verktyg. Fel blir ett verktygsfel som modellen får se, aldrig ett avbrott. */
async function runTool(
  block: Anthropic.Beta.BetaToolUseBlock,
  args: Pick<RunArgs, "tools" | "ctx">,
): Promise<{ record: ToolCallRecord; content: string; isError: boolean }> {
  const started = Date.now();
  const tool = args.tools.find((t) => t.name === block.name);
  const rawInput =
    block.input && typeof block.input === "object" ? (block.input as Record<string, unknown>) : {};
  const fail = (summary: string, extra?: unknown) => {
    const result = { fel: summary, ...(extra !== undefined ? { tips: extra } : {}) };
    return {
      record: {
        id: block.id,
        name: block.name,
        label: tool ? tool.label(rawInput as never) : block.name,
        input: rawInput,
        ok: false,
        summary,
        figures: [],
        links: [],
        result,
        durationMs: Date.now() - started,
      } satisfies ToolCallRecord,
      content: JSON.stringify(result),
      isError: true,
    };
  };

  // Rollen kontrolleras här igen: modellen kan bara ha fått rollens verktyg, men ett
  // namn utanför listan körs aldrig.
  if (
    !tool ||
    !tool.roles.includes(args.ctx.role) ||
    (tool.available && !tool.available(args.ctx))
  ) {
    return fail(`Verktyget ${block.name} finns inte för din roll.`);
  }
  const parsed = tool.input.safeParse(rawInput);
  if (!parsed.success) {
    return fail("Ogiltiga parametrar.", {
      problem: parsed.error.issues.map(
        (i) => `${i.path.join(".") || "(parametrar)"}: ${i.message}`,
      ),
      mottaget: JSON.stringify(rawInput).slice(0, 500),
    });
  }
  try {
    const output = await tool.run(args.ctx, parsed.data as never);
    const result = { sammanfattning: output.summary, data: output.data };
    // Bara adresser som finns (/forsaljning → Lönsamhet osv., som på Hem).
    const links = withToolHrefs(output.links);
    return {
      record: {
        id: block.id,
        name: tool.name,
        label: tool.label(parsed.data as never),
        input: parsed.data as Record<string, unknown>,
        ok: true,
        summary: output.summary,
        figures: output.figures,
        links,
        ...(output.actions ? { actions: withToolHrefs(output.actions) } : {}),
        ...(output.proposal ? { proposal: output.proposal } : {}),
        ...(output.memory ? { memory: output.memory } : {}),
        ...(output.followups && output.followups.length > 0
          ? { followups: output.followups.slice(0, 3) }
          : {}),
        result,
        durationMs: Date.now() - started,
      },
      content: JSON.stringify({ ...result, lankar: links }),
      isError: false,
    };
  } catch (error) {
    if (!(error instanceof ToolInputError) && !(error instanceof DomainError)) {
      console.error(`[assistent] verktyget ${tool.name} misslyckades:`, error);
    }
    return fail(errorText(error), error instanceof ToolInputError ? error.hint : undefined);
  }
}

/**
 * Kör ett verktyg utan modellen (sidans sammanfattning i panelen), med samma validering och
 * rollkontroll som i loopen. Fel blir ett record med ok = false.
 */
export async function runToolDirect(
  args: Pick<RunArgs, "tools" | "ctx">,
  name: string,
  input: Record<string, unknown>,
  id: string,
): Promise<ToolCallRecord> {
  const { record } = await runTool(
    { type: "tool_use", id, name, input } as Anthropic.Beta.BetaToolUseBlock,
    args,
  );
  return { ...record, prefetched: true };
}

/** Kör loopen till ett svar. API-fel och avbrott kastas vidare (anroparen loggar dem). */
export async function runAssistant(args: RunArgs): Promise<RunResult> {
  const maxTurns = args.maxTurns ?? MAX_TURNS;
  const messages: ModelMessageParam[] = [];
  if (args.transcript && args.transcript.length > 0) {
    // Ordagrant: exakt de meddelanden som skickades och kom tillbaka i tidigare frågor.
    messages.push(...args.transcript);
  } else {
    for (const h of args.history) {
      messages.push({ role: "user", content: h.question });
      messages.push({ role: "assistant", content: h.answer });
    }
  }
  const prefixLength = messages.length;
  messages.push(
    args.questionNote
      ? {
          role: "user",
          content: [
            { type: "text", text: args.questionNote },
            { type: "text", text: args.question },
          ],
        }
      : { role: "user", content: args.question },
  );

  const toolCalls: ToolCallRecord[] = [];
  const usage = args.usage ?? emptyUsage();
  let status: AssistantStatus | null = null;
  let answer = "";
  // Text som modellen skrev i ett varv som också anropade verktyg (t.ex. svaret följt av
  // foresla_knapp). Används om slutvarvet saknar text, så att svaret aldrig blir tomt.
  let earlierText = "";
  // Text från ett varv där modellen bara anropade visningsverktyg (knappar, minne, förslag):
  // det är en del av svaret och ska stå kvar även om slutvarvet lägger till en rad.
  let answerPrefix = "";
  let jsonRetries = 0;
  let model: string | null = null;
  let refusalCategory: string | null = null;
  const proposals: ProposedAction[] = [];
  const memories: SavedMemoryEvent[] = [];
  const followups: string[] = [];
  const citations: string[] = [];

  for (let turn = 1; turn <= maxTurns && status === null; turn++) {
    if (turn > 1) args.emit({ type: "turn", turn });
    let message: ModelMessage;
    try {
      message = await args.client.turn(
        { system: args.system, tools: args.modelTools, messages, signal: args.signal },
        (text) => args.emit({ type: "text", text }),
      );
      jsonRetries = 0;
    } catch (error) {
      if (isParseFailure(error) && jsonRetries < MAX_JSON_RETRIES && !args.signal?.aborted) {
        jsonRetries += 1;
        // Samma varv igen. Text som redan strömmats i det misslyckade försöket ska inte
        // stå kvar: "turn" tömmer utkastet i webbläsaren innan försöket strömmar på nytt.
        args.emit({ type: "turn", turn });
        turn -= 1;
        continue;
      }
      throw error;
    }
    usage.turns += 1;
    if (message.model) model = message.model;
    usage.inputTokens += message.usage.input_tokens;
    usage.outputTokens += message.usage.output_tokens;
    usage.cacheReadTokens += message.usage.cache_read_input_tokens ?? 0;
    usage.cacheWriteTokens += message.usage.cache_creation_input_tokens ?? 0;
    usage.webSearches += message.usage.server_tool_use?.web_search_requests ?? 0;
    // Citerad text från webbsökningen räknas som underlag i kontrollen.
    for (const b of message.content) {
      if (b.type === "text" && Array.isArray(b.citations)) {
        for (const c of b.citations) {
          if ("cited_text" in c && typeof c.cited_text === "string") citations.push(c.cited_text);
        }
      }
    }

    // Innehållet som det skickas tillbaka (echo.ts): ordagrant, utom det avböjda partiella
    // svaret före en serverstyrd reserv. Verktygsanrop före reserven körs aldrig.
    const content = echoContent(message.content);
    const toolUses = content.filter(
      (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
    );

    // stop_reason kontrolleras innan innehållet läses: ett avböjande kan klippa ett
    // verktygsanrop mitt i, och då körs inga verktyg.
    if (message.stop_reason === "refusal") {
      status = "refused";
      refusalCategory = message.stop_details?.category ?? null;
      answer = "Modellen avböjde att svara på frågan.";
      // Innehållet sparas inte i transkriptet: nästa fråga börjar efter den förra besvarade.
      messages.length = prefixLength;
      break;
    }
    if (message.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content });
      continue;
    }
    if (toolUses.length === 0) {
      const finalText = textOf(message);
      answer = [answerPrefix, finalText].filter((t) => t.trim() !== "").join("\n\n") || earlierText;
      status = message.stop_reason === "max_tokens" ? "limit" : "answered";
      messages.push({ role: "assistant", content });
      break;
    }
    if (message.stop_reason === "max_tokens") {
      // Parametrarna kan vara avklippta: kör inte verktygen.
      status = "limit";
      answer = textOf(message);
      break;
    }
    if (usage.outputTokens >= MAX_OUTPUT_TOKENS_PER_QUESTION) {
      // Kostnadsspärr: inga fler varv för den här frågan.
      status = "limit";
      answer =
        textOf(message) ||
        "Frågan krävde fler steg än assistenten tillåter. Dela upp den i mindre frågor.";
      break;
    }

    const turnText = textOf(message);
    if (turnText.trim() !== "") earlierText = turnText;
    answerPrefix =
      turnText.trim() !== "" && toolUses.every((b) => PRESENTATION_TOOLS.has(b.name))
        ? turnText
        : "";
    messages.push({ role: "assistant", content });
    for (const block of toolUses) {
      args.emit({
        type: "tool_call",
        id: block.id,
        name: block.name,
        label:
          args.tools.find((t) => t.name === block.name)?.label(block.input as never) ?? block.name,
        input: (block.input ?? {}) as Record<string, unknown>,
      });
    }
    const results = await Promise.all(
      toolUses.map(async (block) => {
        const outcome = await runTool(block, args);
        args.onToolCall?.(outcome.record);
        args.emit({ type: "tool_result", call: outcome.record });
        const r = outcome.record;
        if (r.ok && r.proposal) {
          proposals.push(r.proposal);
          args.emit({ type: "action_proposed", action: r.proposal });
        }
        if (r.ok && r.memory) {
          memories.push(r.memory);
          args.emit({ type: "memory_saved", memory: r.memory });
        }
        if (r.ok && r.followups) {
          for (const q of r.followups)
            if (followups.length < 3 && !followups.includes(q)) followups.push(q);
          args.emit({ type: "followups", questions: [...followups] });
        }
        return outcome;
      }),
    );
    toolCalls.push(...results.map((r) => r.record));
    messages.push({
      role: "user",
      content: toolUses.map((block, i) => ({
        type: "tool_result" as const,
        tool_use_id: block.id,
        content: results[i]!.content,
        ...(results[i]!.isError ? { is_error: true } : {}),
      })),
    });
  }

  if (status === null) {
    status = "limit";
    answer =
      answer ||
      earlierText ||
      "Frågan krävde fler steg än assistenten tillåter. Dela upp den i mindre frågor.";
  }

  const prefetched = args.prefetched ?? [];
  const sources: unknown[] = [
    args.question,
    ...(args.questionNote ? [args.questionNote] : []),
    ...prefetched.filter((c) => c.ok).map((c) => c.result),
    ...toolCalls.filter((c) => c.ok).map((c) => c.result),
    ...args.history.flatMap((h) => [h.question, ...h.sources]),
    ...(args.priorSources ?? []),
    ...(args.extraSources ?? []),
    ...citations,
  ];
  const verification =
    status === "answered" || status === "limit"
      ? verifyNumbers(answer, sources)
      : { checked: 0, unverified: [] };
  if (status === "answered" && verification.unverified.length > 0) status = "unverified";

  const actions: ToolLink[] = [];
  for (const call of toolCalls) {
    for (const a of call.ok ? (call.actions ?? []) : []) {
      if (actions.length < 3 && !actions.some((x) => x.href === a.href)) actions.push(a);
    }
  }
  if (status === "refused") {
    actions.length = 0;
    proposals.length = 0;
    followups.length = 0;
  }

  return {
    status,
    transcript: messages.slice(prefixLength),
    proposals,
    memories,
    followups,
    refusalCategory,
    answer,
    toolCalls: [...prefetched, ...toolCalls],
    verification,
    usage,
    actions,
    model,
  };
}
