"use client";

import { useState, useTransition } from "react";

import { Badge } from "@/components/v2/badge";
import { Button, ButtonLink } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Field, Input, Select } from "@/components/v2/field";
import { Sheet, SheetClose } from "@/components/v2/sheet";
import { toastUndo, toastV2 } from "@/components/v2/toast";
import type { AdvanceRow } from "@/server/payouts/advances";

import { dayMonth, krExact } from "../../_components/fmt";
import { advanceLeftOre, advanceSummary, dueText, oreToField, parseKr } from "../_lib/model";
import {
  addPartnerAdvance,
  payPartnerAdvance,
  removePartnerAdvance,
  undoPartnerAdvancePayment,
} from "../actions";

function Footer({
  pending,
  onConfirm,
  label,
}: {
  pending: boolean;
  onConfirm: () => void;
  label: string;
}) {
  return (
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
        onClick={onConfirm}
        data-testid="advance-confirm"
      >
        {label}
      </Button>
    </>
  );
}

function AddSheet({ partner, today }: { partner: string; today: string }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"outlay" | "request">("outlay");
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [max, setMax] = useState("");
  const [day, setDay] = useState(today);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const outlay = kind === "outlay";

  const save = () => {
    const ore = parseKr(amount);
    const maxOre = !outlay && max.trim() !== "" ? parseKr(max) : null;
    if (title.trim() === "") return setError("Skriv vad det gäller.");
    if (ore === null || ore <= 0) return setError("Skriv ett belopp över 0 kr.");
    if (!outlay && max.trim() !== "" && (maxOre === null || maxOre < ore)) {
      return setError("Det högsta beloppet ska vara minst lika stort som det lägsta.");
    }
    if (day === "") return setError("Välj ett datum.");
    start(async () => {
      const res = await addPartnerAdvance({
        kind,
        title: title.trim(),
        amountOre: ore,
        amountMaxOre: maxOre,
        happenedOn: outlay ? day : today,
        dueOn: outlay ? null : day,
      });
      if (!res.ok) return setError(res.error);
      setOpen(false);
      toastV2("Sparat");
    });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next) {
          setKind("outlay");
          setTitle("");
          setAmount("");
          setMax("");
          setDay(today);
          setError(null);
        }
        setOpen(next);
      }}
      trigger={
        <Button size="md" touch data-testid="add-advance">
          Lägg till
        </Button>
      }
      title={`Pengar till ${partner}`}
      dismissible={!pending}
      footer={<Footer pending={pending} onConfirm={save} label="Spara" />}
    >
      <div className="ut-form">
        <Field label="Vad är det?">
          {(p) => (
            <Select
              {...p}
              value={kind}
              onChange={(e) => setKind(e.target.value === "request" ? "request" : "outlay")}
            >
              <option value="outlay">{partner} har lagt ut pengar</option>
              <option value="request">{partner} behöver pengar till ett datum</option>
            </Select>
          )}
        </Field>
        <Field label="Vad gäller det?">
          {(p) => (
            <Input
              {...p}
              value={title}
              maxLength={200}
              placeholder={outlay ? "Till exempel: swishade en kund" : "Till exempel: nya varor"}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="advance-title"
            />
          )}
        </Field>
        <Field label={outlay ? "Belopp" : "Belopp, minst"}>
          {(p) => (
            <Input
              {...p}
              inputMode="decimal"
              suffix="kr"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              data-testid="advance-amount"
            />
          )}
        </Field>
        {outlay ? null : (
          <Field label="Högst (om du vill)">
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                suffix="kr"
                value={max}
                onChange={(e) => setMax(e.target.value)}
              />
            )}
          </Field>
        )}
        <Field label={outlay ? "Dagen" : "Senast"}>
          {(p) => (
            <Input
              {...p}
              type="date"
              value={day}
              max={outlay ? today : undefined}
              onChange={(e) => setDay(e.target.value)}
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

function PayAdvance({ row, partner, today }: { row: AdvanceRow; partner: string; today: string }) {
  const left = advanceLeftOre(row);
  const most = (row.amountMaxOre ?? row.amountOre) - row.paidOre;
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(today);
  const [amount, setAmount] = useState(oreToField(left));
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const save = () => {
    const ore = parseKr(amount);
    if (ore === null || ore <= 0) return setError("Skriv ett belopp över 0 kr.");
    if (ore > most) return setError(`Det går att betala högst ${krExact(most)}.`);
    start(async () => {
      const res = await payPartnerAdvance({ id: row.id, amountOre: ore, paidOn: day });
      if (!res.ok) return setError(res.error);
      setOpen(false);
      toastUndo(`${krExact(ore)} till ${partner} är markerat som betalt`, undefined, () => {
        void undoPartnerAdvancePayment({ id: row.id, amountOre: ore }).then((u) => {
          if (!u.ok) toastV2(u.error, { tone: "critical" });
        });
      });
    });
  };

  const remove = () =>
    start(async () => {
      const res = await removePartnerAdvance(row.id);
      if (!res.ok) return setError(res.error);
      setOpen(false);
      toastV2("Borttaget");
    });

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next) {
          setDay(today);
          setAmount(oreToField(left));
          setError(null);
        }
        setOpen(next);
      }}
      trigger={
        <Button size="md" variant="act" touch data-testid="pay-advance">
          Markera som betald
        </Button>
      }
      title="Markera som betald"
      description={`${row.title} · ${krExact(left)} kvar`}
      dismissible={!pending}
      footer={<Footer pending={pending} onConfirm={save} label="Klar" />}
    >
      <div className="ut-form">
        <p className="ut-hint">
          Betala först {partner} i banken eller med Swish. Här skriver du bara upp att det är gjort.
        </p>
        <Field label="Dagen">
          {(p) => (
            <Input
              {...p}
              type="date"
              value={day}
              max={today}
              onChange={(e) => setDay(e.target.value)}
            />
          )}
        </Field>
        <Field label="Belopp" hint="Betalar du bara en del? Ändra beloppet.">
          {(p) => (
            <Input
              {...p}
              inputMode="decimal"
              suffix="kr"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          )}
        </Field>
        {row.paidOre === 0 ? (
          <Button size="md" touch disabled={pending} onClick={remove}>
            Ta bort raden
          </Button>
        ) : null}
        {error ? (
          <p role="alert" className="ut-err">
            {error}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}

/** Det partnern har lagt ut och ska ha tillbaka, och pengar partnern behöver senast en dag. */
export function AdvancesCard({
  partnerName,
  rows,
  today,
}: {
  partnerName: string | null;
  rows: readonly AdvanceRow[];
  today: string;
}) {
  const partner = partnerName ?? "partnern";
  const { owedOre, open, done } = advanceSummary(rows);
  return (
    <Card title={`Pengar till ${partner}`} count={open.length || null}>
      <div className="ut-rows" data-testid="advances">
        <div className="ut-row">
          <div>
            <div className="nm">Utlägg att betala tillbaka</div>
            <div className="sm">
              {owedOre > 0
                ? `Det ${partner} har betalat åt företaget`
                : "Inget att betala tillbaka just nu"}
            </div>
          </div>
          <div className="am" data-testid="advances-owed">
            {krExact(owedOre)}
          </div>
          <div className="go">
            <AddSheet partner={partner} today={today} />
          </div>
        </div>
        {partnerName ? (
          <div className="ut-row">
            <div>
              <div className="nm">Hitta period till ett belopp</div>
              <div className="sm">
                Välj en startdag och ett belopp. Du får dagarna som passar bäst och en
                sammanställning.
              </div>
            </div>
            <div className="go">
              <ButtonLink href="/pengar/utbetalningar/period" size="sm" data-testid="find-period">
                Hitta period
              </ButtonLink>
            </div>
          </div>
        ) : null}
        {open.map((r) => {
          const due = r.dueOn ? dueText(r.dueOn, today) : null;
          return (
            <div key={r.id} className="ut-row" data-advance={r.title}>
              <div>
                <div className="nm">
                  {r.title}{" "}
                  {due ? (
                    <Badge tone={due.urgent ? "critical" : "warning"}>{due.text}</Badge>
                  ) : null}
                </div>
                <div className="sm">
                  {r.kind === "outlay"
                    ? `Utlägg ${dayMonth(r.happenedOn)}`
                    : `Behövs senast ${dayMonth(r.dueOn ?? r.happenedOn)}. Tas från pengarna för varorna, det är ingen extra skuld.`}
                  {r.paidOre > 0 ? ` ${krExact(r.paidOre)} är betalt.` : ""}
                  {r.note ? ` ${r.note}` : ""}
                </div>
              </div>
              <div className="am">
                {r.amountMaxOre
                  ? `${oreToField(r.amountOre)}–${krExact(r.amountMaxOre)}`
                  : krExact(advanceLeftOre(r))}
              </div>
              <div className="go">
                <PayAdvance row={r} partner={partner} today={today} />
              </div>
            </div>
          );
        })}
      </div>
      {done.length > 0 ? (
        <details className="ut-why" style={{ padding: "0 18px 12px" }}>
          <summary>Betalt ({done.length})</summary>
          {done.map((r) => (
            <div key={r.id} className="ln">
              <span>
                {r.title}
                <small>{r.paidOn ? `Betalt ${dayMonth(r.paidOn)}` : ""}</small>
              </span>
              <b>{krExact(r.paidOre)}</b>
            </div>
          ))}
        </details>
      ) : null}
    </Card>
  );
}
