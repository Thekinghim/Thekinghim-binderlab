"use client";

/**
 * Samtalet med assistenten i webbläsaren: frågor till POST /assistent/fraga och svaren som
 * strömmas tillbaka (NDJSON, src/server/assistant/protocol.ts). Ligger i skalet
 * (AssistantPanelProvider), så att samtalet finns kvar när man byter sida och är detsamma i
 * panelen på datorn och i helskärmschatten på /assistent.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { PageContext } from "@/server/assistant/page-context";
import type {
  AssistantEvent,
  AssistantStatus,
  ProposedAction,
  SavedMemoryEvent,
  ToolCallRecord,
  ToolLink,
  Verification,
} from "@/server/assistant/protocol";

export type PanelCall = Pick<ToolCallRecord, "id" | "name" | "label" | "input"> & {
  readonly done?: ToolCallRecord;
};

/** Läget för ett åtgärdsförslag i kortet. */
export type ProposalState = "proposed" | "running" | "done" | "failed" | "cancelled" | "expired";

export interface TurnProposal {
  readonly action: ProposedAction;
  readonly state: ProposalState;
  /** Svaret från servern efter Bekräfta / Avbryt. */
  readonly message: string | null;
}

export interface TurnMemory {
  readonly memory: SavedMemoryEvent;
  /** Ångrat (borttaget ur minnet). */
  readonly undone: boolean;
}

export interface PanelTurn {
  readonly key: string;
  readonly question: string;
  /** Sidan frågan ställdes från (namn), för raden ovanför frågan. */
  readonly pageName: string | null;
  readonly draft: string;
  readonly answer: string | null;
  readonly calls: readonly PanelCall[];
  readonly state: "streaming" | "done" | "error";
  readonly status: AssistantStatus | null;
  readonly verification: Verification | null;
  readonly actions: readonly ToolLink[];
  readonly proposals: readonly TurnProposal[];
  readonly memories: readonly TurnMemory[];
  readonly followups: readonly string[];
  readonly error: string | null;
  readonly errorCode: string | null;
  readonly budgetLeft: number | null;
  readonly durationMs: number | null;
}

/** En sparad fråga i ett tidigare samtal, som den läses in i chatten. */
export interface LoadedTurn {
  readonly question: string;
  readonly answer: string;
  readonly status: AssistantStatus;
  readonly verification: Verification;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly durationMs: number;
  readonly proposals: Readonly<Record<string, { state: ProposalState; message: string | null }>>;
}

let counter = 0;

function emptyTurn(question: string, pageName: string | null): PanelTurn {
  return {
    key: `p${++counter}`,
    question,
    pageName,
    draft: "",
    answer: null,
    calls: [],
    state: "streaming",
    status: null,
    verification: null,
    actions: [],
    proposals: [],
    memories: [],
    followups: [],
    error: null,
    errorCode: null,
    budgetLeft: null,
    durationMs: null,
  };
}

/** Lägger till ett förslag (en gång per id). */
function withProposal(list: readonly TurnProposal[], action: ProposedAction): TurnProposal[] {
  return list.some((p) => p.action.id === action.id)
    ? [...list]
    : [...list, { action, state: "proposed", message: null }];
}

function withMemory(list: readonly TurnMemory[], memory: SavedMemoryEvent): TurnMemory[] {
  return list.some((m) => m.memory.id === memory.id)
    ? [...list]
    : [...list, { memory, undone: false }];
}

/** En sparad fråga som en klar rad i chatten (förslag, minnen, knappar och följdfrågor ur anropen). */
export function turnFromLog(t: LoadedTurn): PanelTurn {
  const calls = t.toolCalls.map((c) => ({ ...c, done: c }));
  const proposals: TurnProposal[] = [];
  const memories: TurnMemory[] = [];
  const actions: ToolLink[] = [];
  const followups: string[] = [];
  for (const c of t.toolCalls) {
    if (c.proposal) {
      const s = t.proposals[c.proposal.id];
      proposals.push({
        action: c.proposal,
        state: s?.state ?? "expired",
        message: s?.message ?? null,
      });
    }
    if (c.memory) memories.push({ memory: c.memory, undone: false });
    for (const a of c.actions ?? []) actions.push(a);
    for (const q of c.followups ?? []) followups.push(q);
  }
  const failed = t.status === "error" || t.status === "limit" || t.status === "refused";
  return {
    ...emptyTurn(t.question, null),
    state: failed && !t.answer ? "error" : "done",
    answer: t.answer || null,
    calls,
    status: t.status,
    verification: t.verification,
    actions,
    proposals,
    memories,
    followups: followups.slice(0, 3),
    error: failed && !t.answer ? "Frågan fick inget svar." : null,
    durationMs: t.durationMs,
  };
}

export function useAssistantConversation() {
  const [turns, setTurns] = useState<PanelTurn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const conversationRef = useRef<string | null>(null);
  conversationRef.current = conversationId;

  useEffect(() => () => abortRef.current?.abort(), []);

  const update = useCallback((key: string, fn: (t: PanelTurn) => PanelTurn) => {
    setTurns((all) => all.map((t) => (t.key === key ? fn(t) : t)));
  }, []);

  const handle = useCallback(
    (key: string, event: AssistantEvent) => {
      switch (event.type) {
        case "start":
          setConversationId(event.conversationId);
          break;
        case "text":
          update(key, (t) => ({ ...t, draft: t.draft + event.text }));
          break;
        case "turn":
          update(key, (t) => ({ ...t, draft: "" }));
          break;
        case "tool_call":
          update(key, (t) => ({
            ...t,
            draft: "",
            calls: [
              ...t.calls,
              { id: event.id, name: event.name, label: event.label, input: event.input },
            ],
          }));
          break;
        case "tool_result":
          update(key, (t) => ({
            ...t,
            calls: t.calls.some((c) => c.id === event.call.id)
              ? t.calls.map((c) => (c.id === event.call.id ? { ...c, done: event.call } : c))
              : [...t.calls, { ...event.call, done: event.call }],
          }));
          break;
        case "action_proposed":
          update(key, (t) => ({ ...t, proposals: withProposal(t.proposals, event.action) }));
          break;
        case "memory_saved":
          update(key, (t) => ({ ...t, memories: withMemory(t.memories, event.memory) }));
          break;
        case "followups":
          update(key, (t) => ({ ...t, followups: event.questions.slice(0, 3) }));
          break;
        case "done":
          update(key, (t) => {
            let proposals: TurnProposal[] = [...t.proposals];
            for (const p of event.proposals ?? []) proposals = withProposal(proposals, p);
            let memories: TurnMemory[] = [...t.memories];
            for (const m of event.memories ?? []) memories = withMemory(memories, m);
            return {
              ...t,
              state: "done",
              draft: "",
              answer: event.answer,
              status: event.status,
              verification: event.verification,
              actions: event.actions ?? [],
              proposals,
              memories,
              followups: (event.followups ?? t.followups).slice(0, 3),
              budgetLeft: event.budgetLeft ?? null,
              durationMs: event.durationMs,
            };
          });
          break;
        case "error":
          update(key, (t) => ({
            ...t,
            state: "error",
            error: event.message,
            errorCode: event.code,
          }));
          break;
      }
    },
    [update],
  );

  const ask = useCallback(
    async (text: string, page: PageContext | null, pageName: string | null) => {
      const q = text.replace(/\s+/g, " ").trim();
      if (!q || abortRef.current) return;
      const turn = emptyTurn(q, pageName);
      const key = turn.key;
      setTurns((all) => [...all, turn]);
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const response = await fetch("/assistent/fraga", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            question: q,
            conversationId: conversationRef.current,
            shell: page?.shell ?? {},
            page,
          }),
          signal: controller.signal,
        });
        if (!response.body) throw new Error("Inget svar från servern.");
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        let finished = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) {
              const event = JSON.parse(line) as AssistantEvent;
              if (event.type === "done" || event.type === "error") finished = true;
              handle(key, event);
            }
            nl = buffer.indexOf("\n");
          }
        }
        if (!finished) {
          handle(key, { type: "error", code: "internal", message: "Svaret avbröts. Försök igen." });
        }
      } catch (error) {
        const aborted = error instanceof DOMException && error.name === "AbortError";
        handle(key, {
          type: "error",
          code: "internal",
          message: aborted ? "Du stoppade svaret." : "Kunde inte nå AI. Försök igen.",
        });
      } finally {
        abortRef.current = null;
        setBusy(false);
      }
    },
    [handle],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    setTurns([]);
    setConversationId(null);
  }, []);

  /** Öppnar ett tidigare samtal (listan "Samtal"): frågorna visas som klara. */
  const load = useCallback((id: string, loaded: readonly LoadedTurn[]) => {
    abortRef.current?.abort();
    setTurns(loaded.map(turnFromLog));
    setConversationId(id);
  }, []);

  /** Nytt läge för ett förslag efter Bekräfta / Avbryt. */
  const setProposal = useCallback(
    (id: string, state: ProposalState, message: string | null = null) => {
      setTurns((all) =>
        all.map((t) =>
          t.proposals.some((p) => p.action.id === id)
            ? {
                ...t,
                proposals: t.proposals.map((p) =>
                  p.action.id === id ? { ...p, state, message } : p,
                ),
              }
            : t,
        ),
      );
    },
    [],
  );

  /** Ett minne ångrades (eller kom tillbaka när ångra inte gick). */
  const setMemoryUndone = useCallback((id: string, undone: boolean) => {
    setTurns((all) =>
      all.map((t) =>
        t.memories.some((m) => m.memory.id === id)
          ? {
              ...t,
              memories: t.memories.map((m) => (m.memory.id === id ? { ...m, undone } : m)),
            }
          : t,
      ),
    );
  }, []);

  return {
    turns,
    conversationId,
    busy,
    ask,
    stop,
    reset,
    load,
    setProposal,
    setMemoryUndone,
  };
}

export type AssistantConversation = ReturnType<typeof useAssistantConversation>;
