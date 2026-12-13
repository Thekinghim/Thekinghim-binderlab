"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";

import { addLoomisPayout } from "../actions";
import { FormError } from "./bits";

/**
 * "Lägg in utbetalning från Loomis": beloppet som kom in, dagen och dagarna den gäller,
 * inskrivet för hand (ingen rapport från Loomis Pay läses in än). Utbetalningen visas under
 * Kortsystem; den ingår inte i Nayax-avstämningen.
 */
export function LoomisPayout({
  today,
  period: initial,
}: {
  today: string;
  /** Förvald period (den visade, högst till i dag). */
  period: { start: string; end: string };
}) {
  const router = useRouter();
  const toast = useToast();
  const [period, setPeriod] = useState(initial);
  const [amount, setAmount] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [error, setError] = useState<string>();
  const [pending, startTransition] = useTransition();

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!amount.trim()) {
      setError("Skriv beloppet som kom in.");
      return;
    }
    if (!period.start || !period.end) {
      setError("Välj första och sista dag.");
      return;
    }
    setError(undefined);
    startTransition(async () => {
      const res = await addLoomisPayout({ ...period, amount, paidOn }).catch(() => ({
        ok: false as const,
        error: "Ingen kontakt med servern. Försök igen.",
      }));
      if (!res.ok) {
        setError(res.error);
        return;
      }
      toast({ title: `Utbetalningen är sparad (${res.data.reference})`, tone: "ok" });
      setAmount("");
      router.refresh();
    });
  };

  return (
    <form onSubmit={submit} noValidate data-loomis-payout className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Input
          label="Belopp som kom in"
          inputMode="decimal"
          suffix="kr"
          autoComplete="off"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
        <Input
          label="Dag pengarna kom"
          type="date"
          max={today}
          value={paidOn}
          onChange={(e) => setPaidOn(e.target.value)}
        />
        <Input
          label="Första dag"
          type="date"
          max={today}
          value={period.start}
          onChange={(e) => setPeriod({ ...period, start: e.target.value })}
        />
        <Input
          label="Sista dag"
          type="date"
          max={today}
          value={period.end}
          onChange={(e) => setPeriod({ ...period, end: e.target.value })}
        />
      </div>
      <FormError message={error} />
      <div>
        <Button
          type="submit"
          variant="primary"
          loading={pending}
          className="min-h-11 max-md:w-full"
        >
          Spara
        </Button>
      </div>
    </form>
  );
}
