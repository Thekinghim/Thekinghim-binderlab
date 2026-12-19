"use client";

import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { formatDateTime } from "@/lib/format";
import type { WidgetTokenView } from "@/server/widget/manage";

import { createWidgetToken, revokeWidgetToken } from "./actions";

const OFFLINE = { ok: false as const, error: "Ingen kontakt med servern. Försök igen." };

/** Skapa en widgetnyckel (skriptet visas en gång) och spärra gamla. */
export function WidgetPanel({ initial }: { initial: WidgetTokenView[] }) {
  const toast = useToast();
  const [tokens, setTokens] = useState(initial);
  const [script, setScript] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const create = () =>
    startTransition(async () => {
      setError(null);
      const r = await createWidgetToken({ label: "iPhone" }).catch(() => OFFLINE);
      if (!r.ok) return setError(r.error);
      setScript(r.data.script);
      setTokens(r.data.tokens);
    });

  const revoke = (id: string) =>
    startTransition(async () => {
      setError(null);
      const r = await revokeWidgetToken({ id }).catch(() => OFFLINE);
      if (!r.ok) return setError(r.error);
      setTokens(r.data);
      toast({ title: "Nyckeln är spärrad", tone: "ok" });
    });

  const copy = async () => {
    if (!script) return;
    try {
      await navigator.clipboard.writeText(script);
      toast({ title: "Skriptet är kopierat", tone: "ok" });
    } catch {
      setError("Kunde inte kopiera. Markera texten och kopiera den själv.");
    }
  };

  const active = tokens.filter((t) => !t.revokedAt);

  return (
    <div className="flex flex-col gap-4">
      {script ? (
        <div className="flex flex-col gap-2" data-testid="widget-script">
          <p className="st-p">
            Kopiera skriptet nu. Det visas bara en gång och innehåller din personliga nyckel.
          </p>
          <div>
            <Button variant="primary" onClick={copy}>
              Kopiera skriptet
            </Button>
          </div>
          <textarea
            readOnly
            value={script}
            rows={8}
            className="rounded w-full border border-v2-line bg-v2-bg p-2 font-mono text-v2-xs"
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Skriptet för Scriptable"
          />
        </div>
      ) : (
        <div>
          <Button variant="primary" iconLeft="plus" loading={pending} onClick={create}>
            {pending ? "Skapar…" : "Skapa widget"}
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-v2-sm text-v2-crit-text">
          {error}
        </p>
      ) : null}
      {active.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="widget-tokens">
          {active.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 text-v2-sm">
                <span className="font-mono">{t.prefix}…</span>{" "}
                <span className="text-v2-mute">
                  skapad {formatDateTime(new Date(t.createdAt))}
                  {t.lastSeenAt
                    ? `, senast använd ${formatDateTime(new Date(t.lastSeenAt))}`
                    : ", inte använd än"}
                </span>
              </span>
              <Button variant="secondary" size="sm" disabled={pending} onClick={() => revoke(t.id)}>
                Spärra
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
