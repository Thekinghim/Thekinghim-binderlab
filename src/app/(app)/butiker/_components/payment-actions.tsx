"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { addDays } from "@/domain";
import { dayRangeText, parseKrInput } from "@/server/settlements/advance";

import { paymentPrefill } from "../_lib/payment-period";
import { exactKr } from "../_lib/settlement-headline";
import {
  deleteStorePayment,
  previewStorePayment,
  registerStorePayment,
  setStorePaymentSettled,
} from "../settlement-actions";

interface PreviewPart {
  month: string;
  start: string;
  end: string;
  amountOre: number;
  effect: string;
}

/**
 * "Registrera betalning": en betalning till en butik för en egen period (betalperioden är
 * den 14:e–13:e och förväljs, se paymentPrefill). Först visas hur den delas per månad
 * (servern räknar), sedan sparas den. Inget sparas på en uppdelning som ägaren inte har sett.
 */
export function RegisterPaymentButton({
  stores,
  today,
  defaultStoreId = null,
  paidThrough = {},
}: {
  stores: readonly { id: string; name: string }[];
  today: string;
  defaultStoreId?: string | null;
  /** Senaste betalda periodens slutdag per butik (för den förvalda perioden). */
  paidThrough?: Readonly<Record<string, string>>;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [storeId, setStoreId] = useState(defaultStoreId ?? stores[0]?.id ?? "");
  const [paidOn, setPaidOn] = useState(today);
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [note, setNote] = useState("");
  const [final, setFinal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewPart[] | null>(null);
  const [overlap, setOverlap] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const yesterday = addDays(today, -1);

  const prefill = (id: string) => {
    const p = paymentPrefill(paidThrough, id, today);
    setFrom(p.from);
    setTo(p.to);
  };

  const input = () => {
    const amountOre = parseKrInput(amount);
    if (amountOre === null) return { error: "Skriv beloppet i kronor, t.ex. 10 089,32." };
    if (!from || !to) return { error: "Välj perioden betalningen gäller." };
    return {
      value: {
        storeId,
        paidOn,
        amountOre,
        periodStart: from,
        periodEnd: to,
        note: note.trim() ? note.trim() : null,
        settledInFull: final,
      },
    };
  };

  const showSplit = () => {
    const i = input();
    if ("error" in i) {
      setError(i.error ?? null);
      return;
    }
    start(async () => {
      const res = await previewStorePayment(i.value);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setError(null);
      setOverlap(res.data.overlap);
      setPreview(res.data.parts);
    });
  };

  const save = () => {
    const i = input();
    if ("error" in i || !preview) return;
    start(async () => {
      const res = await registerStorePayment(
        i.value,
        preview.map((p) => p.amountOre),
      );
      if (!res.ok) {
        setError(res.error);
        setPreview(null);
        return;
      }
      setOpen(false);
      router.refresh();
      toast({
        title: `Klart! ${exactKr(i.value.amountOre)} till ${res.data.storeName} är registrerad.`,
        description:
          [res.data.settledText, res.data.closedText].filter(Boolean).join(" ") || undefined,
        tone: "ok",
      });
    });
  };

  const amountOre = parseKrInput(amount);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          setError(null);
          setPreview(null);
          setPaidOn(today);
          prefill(storeId);
          setOpen(true);
        }}
      >
        Registrera betalning
      </Button>
      <Modal
        open={open}
        onClose={() => (pending ? undefined : setOpen(false))}
        dismissible={!pending}
        eyebrow="Betalning till butik"
        title={preview ? "Så delas betalningen" : "Registrera betalning"}
        description={
          preview
            ? `${amountOre !== null ? exactKr(amountOre) : ""} för ${dayRangeText({ start: from, end: to }).replace(/\.$/, "")}. Det som gäller en månad dras av på den månadens avräkning.`
            : "Det du har betalat till butiken och vilka dagar det gällde."
        }
        size="sm"
        footer={
          preview ? (
            <>
              <Button variant="secondary" onClick={() => setPreview(null)} disabled={pending}>
                Ändra
              </Button>
              <Button variant="primary" loading={pending} onClick={save}>
                Registrera
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
                Avbryt
              </Button>
              <Button variant="primary" loading={pending} onClick={showSplit}>
                Fortsätt
              </Button>
            </>
          )
        }
      >
        {preview ? (
          <div className="flex flex-col gap-3" data-payment-preview>
            <ul className="flex flex-col border-t border-line">
              {preview.map((p) => (
                <li
                  key={p.month}
                  className="flex items-start justify-between gap-4 border-b border-line py-2"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-base text-fg">{dayRangeText(p)}</span>
                    <span className="text-sm text-muted">{p.effect}</span>
                  </span>
                  <span className="tnum shrink-0 text-base text-fg">{exactKr(p.amountOre)}</span>
                </li>
              ))}
            </ul>
            {overlap ? (
              <p role="status" className="text-sm text-signal-fg" data-payment-overlap>
                {overlap}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-signal-fg">
                {error}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-4" data-payment-form>
            <Select
              label="Butik"
              value={storeId}
              onChange={(e) => {
                setStoreId(e.target.value);
                prefill(e.target.value);
              }}
              options={stores.map((s) => ({ value: s.id, label: s.name }))}
              wrapperClassName="w-full"
            />
            <Input
              label="Belopp"
              inputMode="decimal"
              autoComplete="off"
              placeholder="10 089,32"
              suffix="kr"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              wrapperClassName="w-full"
            />
            <Input
              label="Betald den"
              type="date"
              value={paidOn}
              max={today}
              onChange={(e) => setPaidOn(e.target.value)}
              wrapperClassName="w-full"
            />
            <div className="grid grid-cols-2 gap-3">
              <Input
                label="Gäller från"
                type="date"
                value={from}
                max={yesterday}
                onChange={(e) => setFrom(e.target.value)}
                wrapperClassName="w-full"
              />
              <Input
                label="Till och med"
                type="date"
                value={to}
                min={from || undefined}
                max={yesterday}
                onChange={(e) => setTo(e.target.value)}
                wrapperClassName="w-full"
              />
            </div>
            <Input
              label="Anteckning (valfri)"
              autoComplete="off"
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              error={error ?? undefined}
              wrapperClassName="w-full"
            />
            <label className="flex min-h-11 items-start gap-3 text-base text-fg md:min-h-0">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={final}
                onChange={(e) => setFinal(e.target.checked)}
              />
              <span className="flex flex-col">
                <span>Slutbetalning för perioden</span>
                <span className="text-sm text-muted">
                  Ni är överens om att beloppet gäller hela perioden.
                </span>
              </span>
            </label>
          </div>
        )}
      </Modal>
    </>
  );
}

/** "Ta bort" en felaktig betalning. Frågar först. */
export function DeletePaymentButton({
  id,
  storeName,
  amountOre,
  periodLabel,
  blocked,
}: {
  id: string;
  storeName: string;
  amountOre: number;
  /** "14 okt.–14 nov." */
  periodLabel: string;
  /** Varför den inte kan tas bort nu (stängd månad), annars null. */
  blocked: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const confirm = () =>
    start(async () => {
      const res = await deleteStorePayment(id);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      router.refresh();
      toast({
        title: "Betalningen är borttagen.",
        description: res.data.reopenedText ?? undefined,
        tone: "ok",
      });
    });
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label={`Ta bort betalningen till ${storeName} för ${periodLabel}`}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Ta bort
      </Button>
      <Modal
        open={open}
        onClose={() => (pending ? undefined : setOpen(false))}
        dismissible={!pending}
        eyebrow="Betalning till butik"
        title={`Ta bort ${exactKr(amountOre)} till ${storeName}?`}
        description={`Betalningen för ${periodLabel} försvinner. Avräkningar som var betalda med den blir obetalda igen.`}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              Avbryt
            </Button>
            <Button
              variant="danger"
              loading={pending}
              disabled={blocked !== null}
              onClick={confirm}
            >
              Ja, ta bort
            </Button>
          </>
        }
      >
        {blocked || error ? (
          <p role="alert" className="text-sm text-signal-fg">
            {error ?? blocked}
          </p>
        ) : null}
      </Modal>
    </>
  );
}

/**
 * "Slutreglerad" på en betalning: butiken och du är överens om att beloppet gäller hela
 * perioden. Frågar först. Ägare och admin.
 */
export function SettledPaymentButton({
  id,
  storeName,
  periodLabel,
  settled,
}: {
  id: string;
  storeName: string;
  /** "14 okt.–14 nov." */
  periodLabel: string;
  settled: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const confirm = () =>
    start(async () => {
      const res = await setStorePaymentSettled(id, !settled);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      router.refresh();
      toast({
        title: settled
          ? "Inte slutreglerad längre."
          : `Slutreglerad: ${storeName}, ${periodLabel}.`,
        description:
          [settled ? null : res.data.agreedText, res.data.settledText].filter(Boolean).join(" ") ||
          undefined,
        tone: "ok",
      });
    });
  return (
    <>
      <Button
        variant={settled ? "ghost" : "secondary"}
        size="sm"
        aria-label={`${settled ? "Ångra slutreglerad" : "Slutreglerad"}: ${storeName}, ${periodLabel}`}
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        {settled ? "Ångra slutreglerad" : "Slutreglerad"}
      </Button>
      <Modal
        open={open}
        onClose={() => (pending ? undefined : setOpen(false))}
        dismissible={!pending}
        eyebrow="Betalning till butik"
        title={settled ? "Ångra slutreglerad?" : `Är ${periodLabel} klart med ${storeName}?`}
        description={
          settled
            ? "Det som betalades räknas som vanligt igen. En skillnad mot appens uträkning syns då som förut."
            : "Beloppet gäller hela perioden. Ingen skillnad räknas för de dagarna, vad appen än räknar senare."
        }
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={pending}>
              Avbryt
            </Button>
            <Button variant="primary" loading={pending} onClick={confirm}>
              {settled ? "Ja, ångra" : "Ja, slutreglerad"}
            </Button>
          </>
        }
      >
        {error ? (
          <p role="alert" className="text-sm text-signal-fg">
            {error}
          </p>
        ) : null}
      </Modal>
    </>
  );
}
