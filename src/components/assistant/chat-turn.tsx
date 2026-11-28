"use client";

/**
 * En fråga och ett svar i samtalet, som det visas både i helskärmschatten (/assistent) och i
 * panelen på datorn: frågan som en bubbla, vad assistenten gör just nu, svaret som markdown
 * medan det strömmar, kort för åtgärdsförslag (Bekräfta / Avbryt), "Sparat i minnet · Ångra",
 * knappar till rätt sida, följdfrågor och underlaget hopfällt.
 */

import Link from "next/link";
import { useEffect, useState, useTransition } from "react";

import {
  cancelAssistantAction,
  confirmAssistantAction,
  forgetAssistantMemory,
} from "@/app/(app)/assistent/actions";
import { Evidence } from "@/app/(app)/assistent/_components/evidence";
import { Button } from "@/components/v2/button";
import { cn } from "@/lib/cn";
import { formatDuration, formatInt } from "@/lib/format";

import { MarkdownView } from "./markdown-view";
import { Sparkle } from "./panel-context";
import type {
  AssistantConversation,
  PanelTurn,
  TurnMemory,
  TurnProposal,
} from "./use-assistant-conversation";

const STATUS_NOTE: Partial<Record<NonNullable<PanelTurn["status"]>, string>> = {
  refused: "Assistenten avböjde frågan.",
  limit: "Svaret blev för långt och stoppades. Fråga gärna en del i taget.",
};

/** "Räknar lönsamhet per automat …" medan ett verktyg körs, annars "Tänker …". */
function workingText(t: PanelTurn): string {
  const running = [...t.calls].reverse().find((c) => !c.done);
  if (running) return `${running.label} …`;
  return t.calls.length > 0 ? "Skriver …" : "Tänker …";
}

export function ChatTurn({
  turn: t,
  last,
  canAsk,
  conversation,
  onAsk,
  onNavigate,
}: {
  turn: PanelTurn;
  /** Den senaste frågan: följdfrågorna visas bara här. */
  last: boolean;
  /** Går det att fråga nu (assistenten på, inget svar pågår)? */
  canAsk: boolean;
  conversation: AssistantConversation;
  onAsk: (q: string) => void;
  /** Anropas när en länk i svaret trycks (panelen stängs på telefonen). */
  onNavigate?: () => void;
}) {
  const streaming = t.state === "streaming";
  const modelCalls = t.calls.filter((c) => !c.done?.prefetched);
  const note = t.status ? STATUS_NOTE[t.status] : undefined;
  return (
    <li className="ai-turn">
      <div className="ai-q">
        <p>{t.question}</p>
      </div>

      <div className="ai-a" aria-busy={streaming}>
        {t.answer !== null ? (
          <MarkdownView
            text={t.answer}
            unverified={t.verification?.unverified ?? []}
            onLink={onNavigate}
          />
        ) : t.draft ? (
          <MarkdownView text={t.draft} caret onLink={onNavigate} />
        ) : streaming ? (
          <p className="ai-working">
            <Sparkle size={14} className="ai-spark-spin" />
            <span className="ai-shimmer">{workingText(t)}</span>
          </p>
        ) : null}

        {/* Ett verktyg körs medan texten redan strömmar: raden står under texten. */}
        {streaming && (t.answer !== null || t.draft) && t.calls.some((c) => !c.done) ? (
          <p className="ai-working">
            <Sparkle size={14} className="ai-spark-spin" />
            <span className="ai-shimmer">{workingText(t)}</span>
          </p>
        ) : null}

        {note ? <p className="ai-note">{note}</p> : null}

        {t.error ? (
          <div className="ai-err" role="alert">
            <span>{t.error}</span>
            {canAsk && t.errorCode !== "budget" && t.errorCode !== "not-configured" ? (
              <Button size="sm" variant="quiet" onClick={() => onAsk(t.question)}>
                Fråga igen
              </Button>
            ) : null}
          </div>
        ) : null}

        {t.memories.map((m) => (
          <MemoryLine key={m.memory.id} item={m} conversation={conversation} />
        ))}

        {t.proposals.map((p) => (
          <ProposalCard key={p.action.id} item={p} conversation={conversation} />
        ))}

        {t.actions.length > 0 ? (
          <div className="ai-links" data-testid="ai-actions">
            {t.actions.map((a) => (
              <Link
                key={a.href + a.label}
                href={a.href}
                prefetch={false}
                onClick={onNavigate}
                className="v2-btn touch"
              >
                {a.label} <span aria-hidden="true">→</span>
              </Link>
            ))}
          </div>
        ) : null}

        {t.state === "done" && (t.verification || modelCalls.length > 0) ? (
          <details className="ai-meta">
            <summary>
              {t.verification && t.verification.unverified.length > 0 ? (
                <span className="ai-tag warn">Kontrollera</span>
              ) : t.verification && t.verification.checked > 0 ? (
                <span className="ai-tag ok">Kontrollerat</span>
              ) : null}
              <span>
                {modelCalls.length === 0
                  ? "Inget underlag"
                  : `Underlag · ${formatInt(modelCalls.length)} ${modelCalls.length === 1 ? "steg" : "steg"}`}
                {t.durationMs !== null ? ` · ${formatDuration(t.durationMs)}` : ""}
              </span>
              <span aria-hidden="true" className="chev">
                ›
              </span>
            </summary>
            <div className="ai-meta-body">
              {t.verification ? <VerificationText v={t.verification} /> : null}
              <Evidence calls={t.calls} />
            </div>
          </details>
        ) : null}

        {last && t.state === "done" && t.followups.length > 0 ? (
          <ul className="ai-chips" aria-label="Följdfrågor">
            {t.followups.map((q, i) => (
              <li key={q} style={{ animationDelay: `${i * 50}ms` }}>
                <button type="button" disabled={!canAsk} onClick={() => onAsk(q)}>
                  {q}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </li>
  );
}

function VerificationText({ v }: { v: NonNullable<PanelTurn["verification"]> }) {
  if (v.unverified.length > 0) {
    return (
      <p className="ai-verify">
        {v.unverified.length === 1
          ? `Talet ${v.unverified[0]} finns inte i underlaget.`
          : `${formatInt(v.unverified.length)} tal finns inte i underlaget: ${v.unverified.join(", ")}.`}{" "}
        Lita på talen i stegen nedan.
      </p>
    );
  }
  return (
    <p className="ai-verify">
      {v.checked === 0
        ? "Svaret innehåller inga tal."
        : v.checked === 1
          ? "Talet i svaret finns i underlaget."
          : `Alla ${formatInt(v.checked)} tal i svaret finns i underlaget.`}
    </p>
  );
}

/** "Sparat i minnet: … · Ångra". */
function MemoryLine({
  item,
  conversation,
}: {
  item: TurnMemory;
  conversation: AssistantConversation;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const undo = () =>
    start(async () => {
      setError(null);
      conversation.setMemoryUndone(item.memory.id, true);
      const r = await forgetAssistantMemory({ id: item.memory.id });
      if (!r.ok) {
        conversation.setMemoryUndone(item.memory.id, false);
        setError(r.error);
      }
    });
  return (
    <p className={cn("ai-mem", item.undone && "undone")} data-testid="ai-memory">
      <span className="ai-mem-ico" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor">
          <path d="M3 2.5h10v11l-5-3-5 3z" strokeWidth="1.4" strokeLinejoin="round" />
        </svg>
      </span>
      <span className="ai-mem-t">
        {item.undone ? "Borttaget ur minnet: " : "Sparat i minnet: "}
        <span>{item.memory.text}</span>
      </span>
      {!item.undone ? (
        <button type="button" onClick={undo} disabled={pending}>
          Ångra
        </button>
      ) : null}
      {error ? <span className="ai-mem-err">{error}</span> : null}
    </p>
  );
}

const KIND_LABEL: Record<string, string> = {
  testkop_markera: "Markera testköp",
  testkop_avmarkera: "Avmarkera testköp",
  inkopspris: "Inköpspris",
  kundpris: "Pris mot kund",
  paminnelse: "Påminnelse",
};

function timeText(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : new Intl.DateTimeFormat("sv-SE", { hour: "2-digit", minute: "2-digit" }).format(d);
}

/**
 * Kortet för ett åtgärdsförslag. Servern byggde sammanfattningen och förhandsvisningen ur
 * databasen; inget är gjort förrän Bekräfta. Har förslaget en varning krävs ett andra tryck.
 */
function ProposalCard({
  item,
  conversation,
}: {
  item: TurnProposal;
  conversation: AssistantConversation;
}) {
  const { action, message } = item;
  const [pending, start] = useTransition();
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Förslaget går ut efter 30 minuter (servern vägrar sedan): kortet byter läge av sig självt.
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (item.state !== "proposed") return;
    const ms = new Date(action.expiresAt).getTime() - Date.now();
    const timer = window.setTimeout(
      () => setTimedOut(true),
      Math.max(0, Math.min(ms, 2 ** 31 - 1)),
    );
    return () => window.clearTimeout(timer);
  }, [item.state, action.expiresAt]);
  const expired = item.state === "expired" || (item.state === "proposed" && timedOut);
  const state = expired ? "expired" : item.state;
  const open = state === "proposed";
  const needsAck = Boolean(action.warning) && !acknowledged;

  const confirm = () => {
    if (needsAck) {
      setAcknowledged(true);
      return;
    }
    start(async () => {
      setError(null);
      conversation.setProposal(action.id, "running");
      const r = await confirmAssistantAction({ id: action.id, acknowledged: true });
      if (r.ok) conversation.setProposal(action.id, "done", r.data?.message ?? null);
      else if (r.reason === "expired") conversation.setProposal(action.id, "expired", r.error);
      else if (r.reason === "done") conversation.setProposal(action.id, "done", r.error);
      else {
        conversation.setProposal(action.id, r.reason === "failed" ? "failed" : "proposed", r.error);
        setError(r.error);
      }
    });
  };
  const cancel = () =>
    start(async () => {
      setError(null);
      const r = await cancelAssistantAction({ id: action.id });
      if (r.ok) conversation.setProposal(action.id, "cancelled");
      else setError(r.error);
    });

  return (
    <section
      className="ai-act"
      data-state={state}
      data-testid="ai-proposal"
      aria-label={`Förslag: ${action.summary}`}
    >
      <p className="ai-act-eye">
        <span>{KIND_LABEL[action.kind] ?? "Förslag"}</span>
        {open ? <span>Väntar på dig · gäller till {timeText(action.expiresAt)}</span> : null}
      </p>
      <p className="ai-act-sum">{action.summary}</p>
      {action.preview.length > 0 ? (
        <ul className="ai-act-prev">
          {action.preview.slice(0, 8).map((line, i) => (
            <li key={i}>{line}</li>
          ))}
          {action.preview.length > 8 ? (
            <li className="more">och {formatInt(action.preview.length - 8)} till</li>
          ) : null}
        </ul>
      ) : null}
      {open && action.warning ? (
        <p
          className={cn("ai-act-warn", acknowledged && "on")}
          role={acknowledged ? "alert" : undefined}
        >
          {action.warning}
        </p>
      ) : null}
      {error ? (
        <p className="ai-act-err" role="alert">
          {error}
        </p>
      ) : null}

      {open || state === "running" ? (
        <div className="ai-act-btns">
          <Button variant="quiet" touch onClick={cancel} disabled={pending}>
            Avbryt
          </Button>
          <Button variant="act" touch onClick={confirm} pending={pending && state === "running"}>
            {needsAck ? "Bekräfta" : action.warning ? "Bekräfta ändå" : "Bekräfta"}
          </Button>
        </div>
      ) : (
        <p className="ai-act-done" role="status">
          {state === "done" ? (
            <>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M3 8.5l3 3 7-7"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              {message ?? "Utfört."}
            </>
          ) : state === "failed" ? (
            (message ?? "Det gick inte. Inget ändrades.")
          ) : state === "cancelled" ? (
            "Avbrutet. Inget ändrades."
          ) : (
            "Förslaget har gått ut. Inget ändrades; fråga igen om du vill."
          )}
        </p>
      )}
    </section>
  );
}
