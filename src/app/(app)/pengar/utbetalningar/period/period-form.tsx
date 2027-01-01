"use client";

import { Button } from "@/components/v2/button";
import { Field, Input } from "@/components/v2/field";

/** Startdag och belopp. Ett vanligt GET-formulär: svaret har en egen adress. */
export function PeriodForm({
  from,
  amount,
  max,
  error,
}: {
  from: string;
  amount: string;
  max: string;
  error: string | null;
}) {
  return (
    <form className="ut-form ut-pad" action="/pengar/utbetalningar/period">
      <Field label="Från och med">
        {(p) => <Input {...p} type="date" name="fran" max={max} required defaultValue={from} />}
      </Field>
      <Field label="Belopp partnern behöver">
        {(p) => (
          <Input
            {...p}
            name="belopp"
            inputMode="decimal"
            suffix="kr"
            required
            defaultValue={amount}
          />
        )}
      </Field>
      {error ? (
        <p role="alert" className="ut-err">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="lg" variant="act">
        Räkna ut
      </Button>
    </form>
  );
}
