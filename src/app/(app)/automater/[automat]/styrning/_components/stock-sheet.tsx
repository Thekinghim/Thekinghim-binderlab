"use client";

/**
 * "Ändra antal…" i ett fack: påfyllning, inventering eller svinn, alltid typat (aldrig
 * härlett ur ett nytt antal). Skickas till automaten som ett kommando; lagret ändras först när
 * automaten bekräftat. Används i Styrning och i Fyll på → Fack (påfyllaren: inga kronor här).
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/v2/button";
import { Input } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { Segmented } from "@/components/v2/segmented";
import { Sheet, SheetClose } from "@/components/v2/sheet";
import { Stepper } from "@/components/v2/stepper";
import { toastV2 } from "@/components/v2/toast";
import { formatInt } from "@/lib/format";
import {
  commandLine,
  quantityAfter,
  stockCommandProblem,
  type StockCommandKind,
} from "@/server/kiosk/commands-model";

import { stockCommandAction } from "../actions";
import { newKey } from "./use-kiosk-flow";

export interface StockSlot {
  readonly id: string;
  readonly code: string;
  readonly title: string | null;
  readonly quantity: number | null;
  readonly capacity: number | null;
}

const KIND_OPTIONS: ReadonlyArray<{ value: StockCommandKind; label: string }> = [
  { value: "refill", label: "Påfyllning" },
  { value: "count", label: "Inventering" },
  { value: "waste", label: "Svinn" },
];

export function StockSheet({
  machineId,
  slot,
  origin = "panel",
  open,
  onOpenChange,
}: {
  machineId: string;
  slot: StockSlot | null;
  origin?: "panel" | "fyll_pa";
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [kind, setKind] = useState<StockCommandKind>("refill");
  const [n, setN] = useState(1);
  const [note, setNote] = useState("");
  const [key, setKey] = useState(newKey);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const current = slot?.quantity ?? null;
  const problem = slot ? stockCommandProblem(kind, n, current) : "Välj ett fack.";
  const after = quantityAfter(kind, n, current);

  const reset = () => {
    setKind("refill");
    setN(1);
    setNote("");
    setError(null);
    setKey(newKey());
  };

  const send = () => {
    if (!slot || problem) return;
    setError(null);
    start(async () => {
      try {
        const r = await stockCommandAction({
          machineId,
          slotId: slot.id,
          kind,
          quantity: n,
          // Inventeringen är absolut: ingen jämförelse (köp sedan sidan laddades gör den aldrig fel).
          expectedQuantity: kind === "count" ? null : current,
          note: note.trim() || null,
          origin,
          idempotencyKey: key,
        });
        if (r.ok) {
          onOpenChange(false);
          reset();
          toastV2(r.data.message, { tone: "success" });
          router.refresh();
        } else {
          setError(r.error);
        }
      } catch {
        setError("Vi vet inte om det skickades. Ladda om sidan innan du försöker igen.");
      }
    });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (!o) reset();
        onOpenChange(o);
      }}
      dismissible={!pending}
      title={slot ? `Ändra antal i ${slot.code}` : "Ändra antal"}
      description={slot?.title ?? undefined}
      footer={
        <>
          <SheetClose asChild>
            <Button touch disabled={pending}>
              Avbryt
            </Button>
          </SheetClose>
          <Button touch variant="act" disabled={problem !== null} pending={pending} onClick={send}>
            Skicka till automaten
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Segmented
          ariaLabel="Vad har hänt i facket?"
          options={KIND_OPTIONS}
          value={kind}
          onChange={(k) => {
            setKind(k);
            setN(k === "count" ? (current ?? 0) : 1);
          }}
        />
        <p className="text-v2-sm text-v2-mute">
          {kind === "refill"
            ? "Pack du har lagt i facket."
            : kind === "count"
              ? "Antalet du har räknat i facket."
              : "Pack som tagits ur facket (trasiga, tappade …)."}
        </p>
        <div className="flex flex-wrap items-center gap-4">
          <Stepper
            value={n}
            onChange={setN}
            min={0}
            max={999}
            label={slot ? `Antal i ${slot.code}` : "Antal"}
            inputId="kiosk-stock-n"
          />
          <span className="tnum text-v2-sm text-v2-mute">
            Nu {current === null ? "okänt" : formatInt(current)} → {formatInt(after)}
            {slot?.capacity ? ` av ${formatInt(slot.capacity)}` : ""}
          </span>
        </div>
        {kind === "refill" && slot?.capacity && after > slot.capacity ? (
          <Notice tone="warning">
            Mer än kapaciteten ({formatInt(slot.capacity)}). Stämmer antalet?
          </Notice>
        ) : null}
        <div className="v2-field">
          <label htmlFor="kiosk-stock-note">
            {kind === "waste" ? "Orsak" : "Notering (valfri)"}
          </label>
          <Input
            id="kiosk-stock-note"
            maxLength={200}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        {slot && !problem ? (
          <p className="text-v2-sm">
            {commandLine(kind, n, slot.code)}. Lagret ändras när automaten har bekräftat.
          </p>
        ) : null}
        {problem && slot ? <p className="text-v2-sm text-v2-mute">{problem}</p> : null}
        {error ? <Notice tone="critical" title={error} live /> : null}
      </div>
    </Sheet>
  );
}
