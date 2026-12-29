"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/v2/button";
import { Field, Input } from "@/components/v2/field";
import { Sheet, SheetClose } from "@/components/v2/sheet";
import { toastV2 } from "@/components/v2/toast";
import { addDays } from "@/domain/dates";
import { inferCoverage, type CoverageDay } from "@/domain/payout-coverage";

import { addLoomisPayout } from "../../../ekonomi/actions";
import { kr } from "../../_components/fmt";
import { parseKr } from "../_lib/model";

/**
 * "Lägg in utbetalning från Loomis": beloppet som kom, dagen, och dagarna det gäller. Sista
 * dagen gissas ur beloppet och det som sålts per dag (som för Nayax), tills den ändras.
 */
export function LoomisSheet({
  today,
  from,
  until,
  days,
  daysFrom,
}: {
  today: string;
  /** Första dagen som ingen utbetalning täcker. */
  from: string;
  /** Sista dagen som gissningen får välja (nästa betalda dag börjar efter den). */
  until: string;
  /** Väntat från Loomis per dag. */
  days: readonly CoverageDay[];
  /** Första dagen i `days`: börjar perioden tidigare gissar vi inte. */
  daysFrom: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [start, setStart] = useState(from);
  /** null = inte vald av användaren: gissningen gäller. */
  const [chosenEnd, setChosenEnd] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();

  const ore = parseKr(amount);
  const limit = start > until ? today : until;
  const guess =
    ore !== null && ore > 0 && paidOn && start && start >= daysFrom
      ? inferCoverage({
          days: days.filter((d) => d.date >= start && d.date <= limit),
          lastCoveredEnd: addDays(start, -1),
          paidOn: paidOn > limit ? addDays(limit, 1) : paidOn,
          amountOre: ore,
        })
      : null;
  const guessed = guess?.ok && guess.expectedNetOre > 0 ? guess : null;
  const end = chosenEnd ?? guessed?.to ?? "";

  const reset = () => {
    setAmount("");
    setPaidOn(today);
    setStart(from);
    setChosenEnd(null);
    setError(null);
  };

  const save = () => {
    if (amount.trim() === "") return setError("Skriv beloppet som kom in.");
    if (!paidOn || !start || !end)
      return setError("Välj alla tre dagarna. Den sista dagen står i Loomis.");
    setError(null);
    run(async () => {
      const res = await addLoomisPayout({ start, end, amount, paidOn }).catch(() => ({
        ok: false as const,
        error: "Ingen kontakt med servern. Försök igen.",
      }));
      if (!res.ok) return setError(res.error);
      setOpen(false);
      toastV2("Sparat");
      router.refresh();
    });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next) reset();
        setOpen(next);
      }}
      trigger={
        <Button size="md" touch data-testid="add-loomis">
          Lägg in utbetalning från Loomis
        </Button>
      }
      title="Utbetalning från Loomis"
      dismissible={!pending}
      footer={
        <>
          <SheetClose asChild>
            <Button size="lg" disabled={pending}>
              Avbryt
            </Button>
          </SheetClose>
          <Button
            size="lg"
            variant="act"
            pending={pending}
            onClick={save}
            data-testid="loomis-confirm"
          >
            Spara
          </Button>
        </>
      }
    >
      <div className="ut-form">
        <Field label="Belopp som kom in på kontot">
          {(p) => (
            <Input
              {...p}
              inputMode="decimal"
              suffix="kr"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setError(null);
              }}
              data-testid="loomis-amount"
            />
          )}
        </Field>
        <Field label="Dagen pengarna kom">
          {(p) => (
            <Input
              {...p}
              type="date"
              max={today}
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
            />
          )}
        </Field>
        <Field label="Gäller köp från och med">
          {(p) => (
            <Input
              {...p}
              type="date"
              max={today}
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          )}
        </Field>
        <Field
          label="Gäller köp till och med"
          hint={
            chosenEnd === null && guessed
              ? `Vi gissade dagen: till och med då borde Loomis ha betalat ca ${kr(guessed.expectedNetOre)}. Ändra om det är fel.`
              : "Sista dagen med köp som är med i utbetalningen."
          }
        >
          {(p) => (
            <Input
              {...p}
              type="date"
              max={today}
              value={end}
              onChange={(e) => setChosenEnd(e.target.value)}
            />
          )}
        </Field>
        {error ? (
          <p role="alert" className="ut-err">
            {error}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}
