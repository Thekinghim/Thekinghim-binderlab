"use client";

/**
 * Inställningar → Assistentens minne (ägare och admin): det assistenten sparat om
 * organisationen ("kontot utan namn är …", "vi kör 50/50 med nya butiker"). Varje rad kan
 * ändras eller tas bort; ändringen gäller från nästa samtal. Servern kontrollerar rollen
 * (RLS och server actions i assistent/actions.ts).
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { forgetAssistantMemory, updateAssistantMemory } from "@/app/(app)/assistent/actions";
import { Button } from "@/components/v2/button";
import { Empty } from "@/components/v2/empty";

export interface MemoryRow {
  readonly id: string;
  readonly text: string;
  readonly kind: string;
  /** "12 nov" (formaterat på servern). */
  readonly when: string;
}

const KIND: Record<string, string> = {
  namn: "Namn",
  kostnad: "Kostnad",
  preferens: "Önskemål",
  fakta: "Fakta",
};

export function AssistantMemoryList({ rows }: { rows: readonly MemoryRow[] }) {
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const visible = rows.filter((r) => !removed.has(r.id));
  if (visible.length === 0) {
    return (
      <Empty title="Minnet är tomt.">
        Berätta något i samtalet som assistenten ska komma ihåg, t.ex. vem ett konto är.
      </Empty>
    );
  }
  return (
    <ul className="st-list" data-testid="assistant-memory">
      {visible.map((r) => (
        <MemoryItem key={r.id} row={r} onRemoved={() => setRemoved((s) => new Set([...s, r.id]))} />
      ))}
    </ul>
  );
}

function MemoryItem({ row, onRemoved }: { row: MemoryRow; onRemoved: () => void }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(row.text);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const clean = text.trim();

  const save = () =>
    start(async () => {
      setError(null);
      const r = await updateAssistantMemory({ id: row.id, text: clean });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setEditing(false);
      router.refresh();
    });
  const remove = () =>
    start(async () => {
      setError(null);
      const r = await forgetAssistantMemory({ id: row.id });
      if (!r.ok) {
        setError(r.error);
        setConfirming(false);
        return;
      }
      onRemoved();
      router.refresh();
    });

  return (
    <li className="flex min-w-0 flex-col gap-2">
      {editing ? (
        <>
          <label className="sr-only" htmlFor={`mem-${row.id}`}>
            Minnet
          </label>
          <textarea
            id={`mem-${row.id}`}
            className="v2-textarea min-h-20 resize-y text-base"
            value={text}
            maxLength={300}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="act"
              touch
              pending={pending}
              disabled={clean.length < 2 || clean === row.text}
              onClick={save}
            >
              Spara
            </Button>
            <Button
              variant="quiet"
              touch
              onClick={() => {
                setEditing(false);
                setText(row.text);
              }}
            >
              Avbryt
            </Button>
            <span className="ml-auto text-v2-xs text-v2-mute tabular-nums">
              {text.length} / 300
            </span>
          </div>
        </>
      ) : (
        <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-v2-md break-words text-v2-ink">{row.text}</span>
            <span className="text-v2-xs text-v2-mute">
              {KIND[row.kind] ?? "Fakta"} · {row.when}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2">
            {confirming ? (
              <>
                <Button variant="quiet" touch onClick={() => setConfirming(false)}>
                  Behåll
                </Button>
                <Button touch pending={pending} onClick={remove}>
                  Ja, ta bort
                </Button>
              </>
            ) : (
              <>
                <Button variant="quiet" touch onClick={() => setEditing(true)}>
                  Ändra
                </Button>
                <Button variant="quiet" touch onClick={() => setConfirming(true)}>
                  Ta bort
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      {error ? (
        <p className="text-v2-sm text-v2-crit-text" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}
