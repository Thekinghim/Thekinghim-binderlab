"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/cn";
import { StateMessage } from "@/components/ui/state-message";
import { useToast } from "@/components/ui/toast";
import type { IsoMonth } from "@/domain";
import type { ReportType } from "@/server/reports/kinds";
import { allowsRange, defaultRange, latestRangeEnd, rangeError } from "@/server/reports/range";

import { createReport } from "../actions";
import { OwnerReports, type OwnerReportChoice } from "./owner-reports";
import { useRangePending } from "./range-draft";
import { TextArea } from "./text-area";

const TYPES: { value: ReportType; label: string }[] = [
  { value: "butik", label: "Butik" },
  { value: "bokforing", label: "Bokföring" },
  { value: "delagare", label: "Delägare" },
  { value: "samlad", label: "Butiksägare" },
];

/**
 * Val av rapport (typ, månad eller eget datum, butik) i URL:en, så att förhandsvisningen räknas på
 * servern och valet går att länka till (Att göra länkar hit). Hälsning och kommentar
 * följer med när utkastet skapas och sparas i rapportens underlag.
 */
export function ReportBuilder({
  type,
  month,
  range,
  rangeProblem,
  today,
  months,
  stores,
  storeId,
  canEdit,
  canCreate,
  currentId,
  overlap = null,
  owners = [],
  groups = [],
  ownerId = null,
  paymentPeriod = null,
}: {
  type: ReportType;
  month: string;
  /** Eget datum som förhandsvisningen räknas på; null = hela månaden. */
  range: { start: string; end: string } | null;
  /** Fel i ett eget datum i adressen. */
  rangeProblem: string | null;
  /** Affärsdagen i dag. Högsta till-datum: i dag, eller i går för butikernas rapporter. */
  today: string;
  months: { value: string; label: string }[];
  stores: readonly { id: string; name: string }[];
  storeId: string | null;
  canEdit: boolean;
  canCreate: boolean;
  currentId: string | null;
  /**
   * Kort varning när underlaget överlappar ett annat (bokföring med eget datum), eller när en
   * butiksrapport med eget datum har dagar som redan finns med i en registrerad betalning.
   */
  overlap?: string | null;
  /** Butikernas rapporter: förvalt eget datum = nästa betalperiod (14:e–13:e, t.o.m. i går). */
  paymentPeriod?: { start: string; end: string } | null;
  /** Butiksägare med flera butiker i perioden: en samlad rapport (eller en per butik). */
  owners?: readonly OwnerReportChoice[];
  /** Samlad butiksrapport: butiksägarna med butiker i perioden, och den valda. */
  groups?: readonly OwnerReportChoice[];
  ownerId?: string | null;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const toast = useToast();
  const [pending, startTransition] = useTransition();
  const [navigating, startNavigation] = useTransition();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const textId = useId();
  const canRange = allowsRange(type);
  const [mode, setMode] = useState<"month" | "range">(
    canRange && (range || rangeProblem) ? "range" : "month",
  );
  // Det förhandsvisningen räknas på just nu: eget datum, annars hela månaden (t.o.m. senast
  // tillåtna dag). Det är det Skapa gör en rapport på.
  const shown = range ?? defaultRange(month as IsoMonth, today, type);
  const lastDay = latestRangeEnd(type, today);
  // Förvalt i datumfälten: butikernas rapporter nästa betalperiod (14:e–13:e). Skiljer det sig
  // från det som visas blir utkastet "inte visat än", och sidan laddas om på betalperioden
  // (efter pausen nedan) innan Skapa går att trycka.
  const initial = range ?? paymentPeriod ?? shown;
  const [from, setFrom] = useState(params.get("fran") ?? initial.start);
  const [to, setTo] = useState(params.get("till") ?? initial.end);
  const draftError = mode === "range" ? rangeError(from, to, today, type) : null;
  // Inmatat men inte visat än: utkastet skapas på det som visas, så Skapa väntar.
  const dirty = mode === "range" && (from !== shown.start || to !== shown.end);
  // Dela (dela-läget) och de andra knapparna väntar tills datumet visas.
  useRangePending(dirty || navigating);

  // Senast begärda adress, tills sidan har laddats om med den.
  const requested = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    requested.current = null;
  }, [params]);

  function go(next: {
    typ?: ReportType;
    manad?: string;
    butiken?: string | null;
    fran?: string | null;
    till?: string | null;
    agare?: string | null;
  }) {
    // Två val tätt efter varandra (månad, sedan butik): det andra bygger på det första
    // även när sidan inte hunnit laddas om, annars faller det första valet bort.
    const base = requested.current;
    const q = new URLSearchParams((base ?? params).toString());
    q.delete("mottagare");
    q.delete("period");
    const typeNext = next.typ ?? (base?.get("typ") as ReportType | null) ?? type;
    q.set("typ", typeNext);
    q.set("manad", next.manad ?? base?.get("manad") ?? month);
    const fran = next.fran === undefined ? q.get("fran") : next.fran;
    const till = next.till === undefined ? q.get("till") : next.till;
    if (fran && till && allowsRange(typeNext)) {
      q.set("fran", fran);
      q.set("till", till);
      q.set("manad", fran.slice(0, 7));
    } else {
      q.delete("fran");
      q.delete("till");
    }
    const store = next.butiken === undefined ? (base?.get("butiken") ?? storeId) : next.butiken;
    if (typeNext === "butik" && store) q.set("butiken", store);
    else q.delete("butiken");
    const owner = next.agare === undefined ? (base?.get("agare") ?? ownerId) : next.agare;
    if (typeNext === "samlad" && owner) q.set("agare", owner);
    else q.delete("agare");
    requested.current = q;
    startNavigation(() => router.replace(`/rapporter?${q.toString()}`, { scroll: false }));
  }

  // Ett giltigt inskrivet datum visas av sig självt efter en kort paus: förhandsvisningen
  // och rapporten räknas på det ägaren skrev in, utan att Visa måste tryckas.
  const ready = dirty && !draftError && !navigating;
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => go({ fran: from, till: to }), 800);
    return () => clearTimeout(timer);
    // go läser adressen när den körs; bara datumen ska starta om väntan.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, from, to]);

  function create() {
    setError(null);
    startTransition(async () => {
      const result = await createReport({
        type,
        month: range ? range.start.slice(0, 7) : month,
        from: range?.start ?? null,
        to: range?.end ?? null,
        storeId: type === "butik" ? storeId : null,
        ownerId: type === "samlad" ? ownerId : null,
        storeIds: type === "samlad" ? (group?.stores.map((x) => x.id) ?? null) : null,
        greeting: type === "butik" || type === "samlad" ? text : null,
        comment: type === "delagare" ? text : null,
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setText("");
      toast({
        title: currentId ? "Ny version skapad" : "Utkast skapat",
        description: "Granska och godkänn.",
        tone: "ok",
      });
      router.refresh();
    });
  }

  const group = groups.find((g) => g.id === ownerId) ?? null;
  const textLabel =
    type === "butik" || type === "samlad"
      ? "Personlig hälsning"
      : type === "delagare"
        ? "Egen kommentar"
        : null;

  return (
    <div
      className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-12"
      aria-busy={navigating || undefined}
    >
      <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
        <div className="flex flex-col gap-1.5">
          <span className="label text-muted" id={`${textId}-typ`}>
            Mottagare
          </span>
          <Segmented
            label="Rapporttyp"
            options={TYPES}
            value={type}
            onChange={(v) =>
              go({
                typ: v,
                butiken: v === "butik" ? storeId : null,
                agare: v === "samlad" ? ownerId : null,
              })
            }
          />
        </div>
        {mode === "month" || !canRange ? (
          <Select
            label="Månad"
            options={months}
            value={month}
            onChange={(e) => go({ manad: e.target.value, fran: null, till: null })}
          />
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!draftError) go({ fran: from, till: to });
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              <Input
                label="Från"
                type="date"
                value={from}
                max={lastDay}
                onChange={(e) => setFrom(e.target.value)}
              />
              <Input
                label="Till"
                type="date"
                value={to}
                max={lastDay}
                onChange={(e) => setTo(e.target.value)}
              />
            </div>
            {draftError || rangeProblem ? (
              <p role="alert" className="text-sm text-v2-crit-text">
                {draftError ?? rangeProblem}
              </p>
            ) : null}
            <div>
              <Button type="submit" variant="secondary" disabled={Boolean(draftError) || !dirty}>
                Visa
              </Button>
            </div>
          </form>
        )}
        {canRange ? (
          <button
            type="button"
            role="switch"
            aria-checked={mode === "range"}
            onClick={() => {
              const next = mode === "range" ? "month" : "range";
              setMode(next);
              if (next === "month" && (range || rangeProblem)) go({ fran: null, till: null });
            }}
            className="label inline-flex h-8 w-fit items-center gap-2 rounded-sm text-muted transition-colors duration-fast ease-instrument hover:text-fg max-md:min-h-11"
          >
            <span
              aria-hidden
              className={cn(
                "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border border-line-strong transition-colors duration-fast",
                mode === "range" ? "bg-fg" : "bg-transparent",
              )}
            >
              <span
                className={cn(
                  "absolute size-2.5 rounded-full transition-transform duration-fast ease-instrument",
                  mode === "range" ? "translate-x-3.5 bg-bg" : "translate-x-0.5 bg-muted",
                )}
              />
            </span>
            Eget datum
          </button>
        ) : null}
        {overlap ? (
          <p role="status" className="flex items-center gap-2 text-sm text-v2-crit-text">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-v2-crit-icon" />
            {overlap}
          </p>
        ) : null}
        {type === "butik" ? (
          stores.length > 0 ? (
            <Select
              label="Butik"
              options={stores.map((s) => ({ value: s.id, label: s.name }))}
              value={storeId ?? ""}
              onChange={(e) => go({ butiken: e.target.value })}
            />
          ) : (
            <p className="text-sm text-muted">
              Ingen butik hade en automat under {range ? "perioden" : "månaden"}.
            </p>
          )
        ) : null}
        {type === "samlad" ? (
          groups.length > 0 ? (
            <>
              <Select
                label="Butiksägare"
                options={groups.map((g) => ({
                  value: g.id,
                  label: `${g.name} (${g.stores.length === 1 ? "1 butik" : `${g.stores.length} butiker`})`,
                }))}
                value={ownerId ?? ""}
                onChange={(e) => go({ agare: e.target.value })}
              />
              {group ? (
                <p className="text-sm text-muted">
                  En rapport för {group.stores.map((x) => x.name).join(", ")}.
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-sm text-muted">
              Ingen butiksägare hade en butik med automat under {range ? "perioden" : "månaden"}.
              Lägg till ägare under Butiker.
            </p>
          )
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-4 lg:col-span-7">
        {textLabel && canEdit ? (
          <TextArea
            id={textId}
            label={textLabel}
            hint={
              type === "butik"
                ? "Visas för butiken."
                : type === "samlad"
                  ? "Visas för butiksägaren."
                  : "En rad = en punkt."
            }
            value={text}
            maxLength={type === "delagare" ? 2000 : 1000}
            rows={4}
            onChange={(e) => setText(e.target.value)}
          />
        ) : null}
        {type === "bokforing" ? (
          <p className="text-sm text-muted">PDF, Excel och fil till Fortnox.</p>
        ) : null}
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              onClick={create}
              loading={pending}
              // Medan sidan byter månad eller butik gäller knappen fortfarande det förra valet.
              disabled={!canCreate || dirty || navigating}
              iconLeft="plus"
            >
              {currentId ? "Skapa ny version" : "Skapa utkast"}
            </Button>
            {currentId ? (
              <a
                href={`/rapport/${currentId}`}
                className="rounded-xs text-sm text-muted underline-offset-4 transition-colors duration-fast ease-instrument hover:text-fg hover:underline max-md:tap"
              >
                Öppna senaste versionen →
              </a>
            ) : null}
          </div>
        ) : currentId ? (
          <a
            href={`/rapport/${currentId}`}
            className="rounded-xs text-sm text-muted underline-offset-4 hover:text-fg hover:underline"
          >
            Öppna rapporten →
          </a>
        ) : (
          <p className="text-sm text-muted">Ägaren skapar och skickar.</p>
        )}
        {error ? <StateMessage kind="error" compact message={error} className="px-0" /> : null}
        {type === "butik" && canEdit ? (
          <OwnerReports
            owners={owners}
            month={month}
            range={range}
            greeting={text}
            disabled={dirty}
          />
        ) : null}
      </div>
    </div>
  );
}
