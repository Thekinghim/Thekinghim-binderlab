"use client";

import { useState, useTransition } from "react";

import { useToast } from "@/components/ui/toast";
import { Badge } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { parseTargetInput, targetText } from "@/domain/customer-price-target";
import { cn } from "@/lib/cn";

import { recomputeStoreTarget, saveStoreTarget } from "../actions";

/** En titel som inte följer målet (för listan under kortet). */
export interface TargetIssue {
  readonly titleId: string;
  readonly name: string;
  readonly text: string;
  readonly tone: "warning" | "muted";
}

/**
 * "Butikerna får 33 % av vinsten": målandelen på eller av, andelen och "Räkna om nu".
 * Pris mot kund räknas då automatiskt per titel (src/server/purchasing/customer-target.ts).
 * Bara på Inköpspriser (ägare, admin och läsare); butikerna ser aldrig detta.
 */
export function StoreTargetCard({
  enabled,
  targetBp,
  canEdit,
  okCount,
  issues,
}: {
  enabled: boolean;
  targetBp: number;
  canEdit: boolean;
  /** Titlar där butiken får målandelen. */
  okCount: number;
  issues: readonly TargetIssue[];
}) {
  const toast = useToast();
  const [on, setOn] = useState(enabled);
  const [text, setText] = useState(targetText(targetBp).replace(" %", ""));
  const [pending, start] = useTransition();
  const parsed = parseTargetInput(text);

  function done(changed: number, failed: number, title: string) {
    toast({
      title,
      description:
        failed > 0
          ? `${failed} titlar gick inte att ändra (stängd månad).`
          : changed > 0
            ? `Pris mot kund ändrades för ${changed} ${changed === 1 ? "titel" : "titlar"}.`
            : "Allt stämde redan.",
      tone: failed > 0 ? "critical" : "ok",
    });
  }

  function save(nextOn: boolean) {
    if (parsed === null) {
      toast({ title: "Skriv en andel mellan 1 och 99 %.", tone: "critical" });
      return;
    }
    const before = on;
    setOn(nextOn);
    start(async () => {
      const res = await saveStoreTarget({ enabled: nextOn, targetBp: parsed });
      if (!res.ok) {
        setOn(before);
        toast({ title: "Sparades inte", description: res.error, tone: "critical" });
        return;
      }
      if (nextOn)
        done(res.data?.changed ?? 0, res.data?.failed ?? 0, `Butikerna får ${targetText(parsed)}.`);
      else toast({ title: "Av. Pris mot kund ändras inte längre av sig själv.", tone: "neutral" });
    });
  }

  function recompute() {
    start(async () => {
      const res = await recomputeStoreTarget();
      if (!res.ok) {
        toast({ title: "Gick inte", description: res.error, tone: "critical" });
        return;
      }
      done(res.data?.changed ?? 0, res.data?.failed ?? 0, "Omräknat.");
    });
  }

  const warnings = issues.filter((i) => i.tone === "warning");

  return (
    <Card
      title="Butikernas andel"
      actions={
        on && canEdit ? (
          <Button size="sm" onClick={recompute} disabled={pending}>
            Räkna om nu
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3 px-[18px] py-4">
        <div className="flex items-center justify-between gap-4">
          <label className="flex flex-wrap items-center gap-2 text-v2-md text-v2-ink">
            <span>Butikerna får</span>
            <input
              inputMode="decimal"
              aria-label="Butikernas andel i procent"
              value={text}
              disabled={!canEdit || pending}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => {
                if (on && parsed !== null && parsed !== targetBp) save(true);
              }}
              className={cn(
                "tnum h-11 w-16 rounded-v2 border border-v2-line bg-v2-panel px-2 text-center text-[16px] md:h-8",
                parsed === null && "border-v2-crit",
              )}
            />
            <span>% av vinsten</span>
          </label>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-label="Räkna pris mot kund automatiskt"
            disabled={!canEdit || pending}
            onClick={() => save(!on)}
            className={cn(
              "relative inline-flex h-8 w-14 shrink-0 items-center rounded-full border transition-colors duration-fast ease-instrument disabled:opacity-60 max-md:before:absolute max-md:before:inset-x-0 max-md:before:-inset-y-1.5 max-md:before:content-['']",
              on ? "border-up bg-up" : "border-line-control bg-raised",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "shadow inline-block size-6 rounded-full bg-fg transition-transform duration-fast ease-instrument",
                on ? "translate-x-7 bg-bg" : "translate-x-1",
              )}
            />
          </button>
        </div>
        <p className="text-v2-sm text-v2-mute">
          {on
            ? "Pris mot kund räknas om när priset i automaten eller inköpspriset ändras. Butiken ser bara sin vanliga uträkning."
            : "Av. Slå på så räknar appen pris mot kund åt dig."}
        </p>
        {on ? (
          <div className="flex flex-wrap gap-2">
            <Badge tone="success">
              {okCount} {okCount === 1 ? "titel" : "titlar"} stämmer
            </Badge>
            {warnings.length > 0 ? (
              <Badge tone="warning">{warnings.length} behöver kollas</Badge>
            ) : null}
          </div>
        ) : null}
        {on && warnings.length > 0 ? (
          <ul className="flex flex-col divide-y divide-v2-line2" aria-label="Titlar att kolla">
            {warnings.map((i) => (
              <li key={i.titleId} className="flex items-center justify-between gap-3 py-2">
                <a
                  className="min-w-0 truncate text-v2-sm font-[550] text-v2-ink hover:underline"
                  href={`/inkopspriser?titel=${i.titleId}#titel`}
                >
                  {i.name}
                </a>
                <span className="shrink-0 text-v2-sm text-v2-mute">{i.text}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Card>
  );
}
