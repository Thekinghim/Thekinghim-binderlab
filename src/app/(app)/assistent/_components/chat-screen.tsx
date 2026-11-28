"use client";

/**
 * Helskärmschatten på /assistent (telefonen först): samtalet fyller skärmen och fältet sitter
 * fast nederst ovanför bottenraden. Samtalet är detsamma som i panelen på datorn (det ligger
 * i skalet, chat-context.tsx), så en fråga från Hem eller en gnista fortsätter här. Frågan
 * skickas med sammanhanget från sidan man kom från ("Från Hem").
 */

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";

import { FOCUS_EVENT, useAssistantChat } from "@/components/assistant/chat-context";
import { ChatTurn } from "@/components/assistant/chat-turn";
import {
  useAssistantConversation,
  type LoadedTurn,
} from "@/components/assistant/use-assistant-conversation";
import { formatInt } from "@/lib/format";
import { pageContextFromUrl } from "@/server/assistant/page-context";
import { QUESTION_MAX_LENGTH } from "@/server/assistant/protocol";

import "./chat.css";

/** Så nära slutet (px) räknas som "längst ner": då följer vyn med medan svaret strömmar. */
const NEAR_END_PX = 140;

function nearEnd(): boolean {
  const el = document.documentElement;
  return window.innerHeight + window.scrollY >= el.scrollHeight - NEAR_END_PX;
}

function toEnd(smooth: boolean): void {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({
    top: document.documentElement.scrollHeight,
    behavior: smooth && !reduce ? "smooth" : "auto",
  });
}

export type ChatScreenProps = {
  ready: boolean;
  local: boolean;
  /** Varför det inte går att fråga (assistenten avstängd), eller null. */
  offMessage: string | null;
  examples: readonly string[];
  /** Ifylld fråga (?fraga=, från ett förslag). Skickas inte. */
  initialQuestion?: string;
  /** Ett tidigare samtal (?samtal=) med frågorna. */
  initialConversation?: { id: string; turns: readonly LoadedTurn[] } | null;
};

export function ChatScreen({
  ready,
  local,
  offMessage,
  examples,
  initialQuestion = "",
  initialConversation = null,
}: ChatScreenProps) {
  const shared = useAssistantChat();
  // Utan skalets samtal (t.ex. i ett test): ett eget.
  const own = useAssistantConversation();
  const [ownInput, setOwnInput] = useState("");
  const conversation = shared?.conversation ?? own;
  const input = shared ? shared.input : ownInput;
  const setInput = shared ? shared.setInput : setOwnInput;
  const origin = shared?.origin ?? null;
  const { turns, busy } = conversation;
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Ett tidigare samtal ur listan: läses in om det inte redan är det som visas.
  const loadedId = initialConversation?.id ?? null;
  useEffect(() => {
    if (!initialConversation || busy) return;
    if (conversation.conversationId === initialConversation.id) return;
    conversation.load(initialConversation.id, initialConversation.turns);
    requestAnimationFrame(() => toEnd(false));
    // Bara när ett annat samtal väljs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadedId]);

  useEffect(() => {
    if (initialQuestion) {
      // Fältet ligger i skalet (delas med panelen): fylls i en gång från adressen (?fraga=).
      setInput(initialQuestion);
      inputRef.current?.focus();
    }
    // Bara vid första visningen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = useCallback(
    (text: string) => {
      const q = text.trim();
      if (!q || !ready || conversation.busy || q.length > QUESTION_MAX_LENGTH) return;
      const page = origin?.page ?? pageContextFromUrl("/assistent", "");
      setInput("");
      void conversation.ask(q, page, origin?.name ?? null);
      requestAnimationFrame(() => toEnd(true));
    },
    [conversation, origin, ready, setInput],
  );

  // En fråga som väntar (tips, Hem, gnista med fråga): skickas när chatten är redo.
  const pending = shared?.pending ?? null;
  useEffect(() => {
    if (!pending || busy) return;
    const q = shared?.takePending();
    if (!q) return;
    if (ready) send(q);
    else setInput(q);
  }, [pending, busy, ready, send, setInput, shared]);

  // Gnistan i sidhuvudet (och ⌘J) på den här sidan: fokus i fältet.
  useEffect(() => {
    const focus = () => inputRef.current?.focus();
    window.addEventListener(FOCUS_EVENT, focus);
    return () => window.removeEventListener(FOCUS_EVENT, focus);
  }, []);

  // Följ med nedåt medan svaret strömmar, men bara om man redan står längst ner (den som
  // rullat upp för att läsa får stå kvar).
  const follow = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      follow.current = nearEnd();
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const last = turns[turns.length - 1];
  useLayoutEffect(() => {
    if (follow.current && last?.state === "streaming") toEnd(false);
  }, [last?.draft, last?.calls.length, last?.proposals.length, last?.state]);

  // Underlaget, korten och följdfrågorna kommer sist: står man längst ner rullas de fram
  // (annars hamnar de bakom fältet).
  const lastState = last?.state;
  useEffect(() => {
    if (lastState !== "streaming" && follow.current) requestAnimationFrame(() => toEnd(true));
  }, [lastState]);
  // Besked till skärmläsaren.
  const announcement =
    lastState === "streaming"
      ? "Assistenten svarar."
      : lastState === "done"
        ? "Svaret är klart."
        : lastState === "error"
          ? (last?.error ?? "Något gick fel.")
          : "";

  // Fältet växer med texten (högst ~7 rader).
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [input]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send(input);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send(input);
    }
  };

  const tooLong = input.length > QUESTION_MAX_LENGTH;
  const canAsk = ready && !busy;
  const budgetLeft = last?.budgetLeft ?? null;

  return (
    <div className="ai-chat" data-testid="ai-chat">
      {turns.length === 0 ? (
        <div className="ai-empty">
          <div>
            <h2>Vad vill du veta?</h2>
            <p>
              Fråga som du skulle fråga en kollega. Jag räknar med appens siffror, visar underlaget
              och gör ingenting utan att du bekräftar.
            </p>
          </div>
          {examples.length > 0 ? (
            <ul className="ai-ex" aria-label="Exempel">
              {examples.map((ex, i) => (
                <li key={ex} style={{ animationDelay: `${60 + i * 40}ms` }}>
                  <button type="button" disabled={!canAsk} onClick={() => send(ex)}>
                    <span>{ex}</span>
                    <span className="arr" aria-hidden="true">
                      ↑
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <ol className="ai-turns" aria-label="Samtalet">
          {turns.map((t, i) => (
            <ChatTurn
              key={t.key}
              turn={t}
              last={i === turns.length - 1}
              canAsk={canAsk}
              conversation={conversation}
              onAsk={send}
            />
          ))}
        </ol>
      )}

      <form className="ai-compose" onSubmit={onSubmit} noValidate aria-label="Ställ en fråga">
        {offMessage ? <p className="ai-off">{offMessage}</p> : null}
        {budgetLeft !== null && budgetLeft < 0.2 ? (
          <p className="ai-off">
            {formatInt(Math.round(budgetLeft * 100))} % av månadens AI-budget kvar.
          </p>
        ) : null}
        {origin ? (
          <p className="ai-origin">
            Från <b>{origin.name}</b>
            <button
              type="button"
              aria-label={`Fråga utan sidan ${origin.name}`}
              onClick={() => shared?.clearOrigin()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M2 2l6 6M8 2L2 8" stroke="currentColor" strokeWidth="1.4" />
              </svg>
            </button>
          </p>
        ) : null}
        <div className="ai-box">
          <label htmlFor="ai-q" className="sr-only">
            {turns.length > 0 ? "Följdfråga" : "Fråga"}
          </label>
          <textarea
            id="ai-q"
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            enterKeyHint="send"
            autoComplete="off"
            disabled={!ready}
            aria-invalid={tooLong || undefined}
            placeholder={
              !ready
                ? "Assistenten är inte påslagen"
                : turns.length > 0
                  ? "Följdfråga …"
                  : "Fråga om försäljning, lager, butiker …"
            }
          />
          {busy ? (
            <button
              type="button"
              className="ai-send stop"
              onClick={conversation.stop}
              aria-label="Stoppa svaret"
            >
              <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                <rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button
              type="submit"
              className="ai-send"
              disabled={!ready || tooLong || !input.trim()}
              aria-label="Skicka"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 13V3M3.5 7.5L8 3l4.5 4.5"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
        <p className="ai-hint">
          {tooLong ? (
            <span className="bad">
              {formatInt(input.length)} av högst {formatInt(QUESTION_MAX_LENGTH)} tecken.
            </span>
          ) : (
            <span>Enter skickar · Skift+Enter ny rad</span>
          )}
          {local ? <span>Lokal testmodell · ingen AI</span> : null}
        </p>
      </form>

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}

/**
 * Nytt samtal: tömmer chatten och tar bort ?samtal= ur adressen. Används i sidhuvudet och i
 * Samtal-arket.
 */
export function useNewConversation(): { start: () => void; hasTurns: boolean; busy: boolean } {
  const router = useRouter();
  const shared = useAssistantChat();
  return {
    hasTurns: (shared?.conversation.turns.length ?? 0) > 0,
    busy: shared?.conversation.busy ?? false,
    start() {
      shared?.conversation.reset();
      shared?.clearOrigin();
      shared?.setInput("");
      router.replace("/assistent", { scroll: false });
      window.scrollTo({ top: 0 });
      requestAnimationFrame(() => window.dispatchEvent(new Event(FOCUS_EVENT)));
    },
  };
}
