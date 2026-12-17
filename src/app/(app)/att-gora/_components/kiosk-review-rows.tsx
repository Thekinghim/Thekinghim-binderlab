"use client";

/**
 * "Att granska" på Att göra: köp i automater med Egen app som bara delvis eller osäkert
 * lämnades ut (src/server/kiosk/review.ts). Ägaren väljer vilka pack som återbetalas och
 * godkänner (ett kundärende, återbetalningen görs i Nayax) eller säger nej. Beslutet skickas
 * till automaten. Bara ägare och admin (listan är tom för andra roller och ritas inte).
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/v2/button";
import { Textarea } from "@/components/v2/field";
import { Notice } from "@/components/v2/notice";
import { PackImage } from "@/components/v2/pack-image";
import { Sheet, SheetClose } from "@/components/v2/sheet";
import { toastV2 } from "@/components/v2/toast";
import { formatKronor } from "@/lib/format";

import { decideKioskReview } from "../actions";

export interface KioskReviewRowView {
  readonly id: string;
  readonly machineCode: string;
  readonly machineName: string;
  readonly reference: string;
  /** Tiden som text (t.ex. "i dag 14:02"). */
  readonly when: string;
  readonly paidOre: number | null;
  readonly deliveredOre: number | null;
  readonly refundOre: number;
  /** title: Binderlabs titel i facket (före automatens namn), eller null. */
  readonly items: readonly {
    code: string;
    name: string;
    title?: string | null;
    priceOre: number;
    result: string;
  }[];
  readonly fault: string | null;
}

const ITEM_TEXT: Record<string, string> = {
  DELIVERED: "Levererad",
  UNCERTAIN: "Osäker",
  NOT_DELIVERED: "Ej levererad",
  NOT_ATTEMPTED: "Inte försökt",
};

const kr = (ore: number) => formatKronor(ore / 100);

/** "2 av 3 levererade" (bara säkert levererade). */
export function deliveredLine(items: KioskReviewRowView["items"]): string {
  if (items.length === 0) return "Osäker utlämning";
  return `${items.filter((i) => i.result === "DELIVERED").length} av ${items.length} levererade`;
}

/** Packen som föreslås för återbetalning: de som inte säkert lämnades ut. */
export function defaultRefundItems(items: KioskReviewRowView["items"]): number[] {
  return items.flatMap((i, index) => (i.result === "DELIVERED" ? [] : [index]));
}

/** Beloppet för de valda packen (aldrig mer än det betalda), samma som på servern. */
export function chosenRefundOre(row: KioskReviewRowView, chosen: readonly number[]): number {
  if (row.items.length === 0) return row.refundOre;
  const sum = [...new Set(chosen)].reduce((s, i) => s + (row.items[i]?.priceOre ?? 0), 0);
  return row.paidOre !== null ? Math.min(sum, row.paidOre) : sum;
}

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export function KioskReviewRows({
  rows,
  total,
}: {
  rows: readonly KioskReviewRowView[];
  total: number;
}) {
  const [open, setOpen] = useState<KioskReviewRowView | null>(null);
  if (rows.length === 0) return null;
  return (
    <section
      id="att-granska"
      aria-label="Att granska"
      className="rise mb-0 flex flex-col gap-2 rounded-md border border-line bg-surface px-4 py-3 max-md:px-3 max-md:py-2"
    >
      <p className="text-base text-fg max-md:text-sm">
        <b>Att granska: {total} köp.</b> Automaten kunde inte lämna ut allt. Godkänn en
        återbetalning eller välj ingen återbetalning.
      </p>
      <ul className="flex flex-col divide-y divide-line">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0 text-sm">
              <p className="truncate text-fg">
                <b>{r.machineCode}</b> · köp {r.reference} · {r.when}
              </p>
              {/* Beloppet att återbetala kortas aldrig av; detaljerna får göra det. */}
              <p className="tnum text-fg">
                {deliveredLine(r.items)} · att återbetala{" "}
                <b className="whitespace-nowrap">{kr(r.refundOre)}</b>
              </p>
              <p className="tnum truncate text-muted">
                {[
                  r.paidOre !== null ? `betalt ${kr(r.paidOre)}` : null,
                  r.deliveredOre !== null ? `levererat ${kr(r.deliveredOre)}` : null,
                  r.fault,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            <Button touch size="sm" className="shrink-0" onClick={() => setOpen(r)}>
              Granska
            </Button>
          </li>
        ))}
      </ul>
      {total > rows.length ? (
        <p className="text-sm text-muted">Visar de {rows.length} äldsta.</p>
      ) : null}
      {open ? <ReviewSheet key={open.id} row={open} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}

function ReviewSheet({ row, onClose }: { row: KioskReviewRowView; onClose: () => void }) {
  const router = useRouter();
  const [chosen, setChosen] = useState<number[]>(() => defaultRefundItems(row.items));
  const [note, setNote] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key] = useState(newKey);
  const [pending, startTransition] = useTransition();
  const amount = chosenRefundOre(row, chosen);

  function send(decision: "REFUND_APPROVED" | "NO_REFUND") {
    setError(null);
    startTransition(async () => {
      try {
        const res = await decideKioskReview({
          attemptId: row.id,
          decision,
          ...(decision === "REFUND_APPROVED" && row.items.length > 0
            ? { refundItems: chosen }
            : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
          idempotencyKey: `${key}-${decision === "REFUND_APPROVED" ? "ja" : "nej"}`,
        });
        if (res.ok) {
          toastV2(res.data?.message ?? "Sparat.", { tone: "success" });
          onClose();
          router.refresh();
        } else {
          setError(res.error);
          setConfirming(false);
        }
      } catch {
        setError("Vi vet inte om det sparades. Ladda om sidan innan du försöker igen.");
      }
    });
  }

  return (
    <Sheet
      open
      onOpenChange={(o) => {
        if (!o && !pending) onClose();
      }}
      dismissible={!pending}
      eyebrow={`${row.machineCode} · ${row.machineName}`}
      title={`Köp ${row.reference}`}
      description={`${row.when} · ${deliveredLine(row.items)}`}
      footer={
        confirming ? (
          <>
            <Button touch disabled={pending} onClick={() => setConfirming(false)}>
              Tillbaka
            </Button>
            <Button touch variant="act" pending={pending} onClick={() => send("REFUND_APPROVED")}>
              {`Godkänn ${kr(amount)}`}
            </Button>
          </>
        ) : (
          // Tre knappar får inte plats på en rad på telefonen: Avbryt och nej överst, godkänn
          // i full bredd under (samma ordning för skärmläsaren som på skärmen).
          <div className="grid w-full grid-cols-2 gap-2.5">
            <SheetClose asChild>
              <Button touch disabled={pending}>
                Avbryt
              </Button>
            </SheetClose>
            <Button touch disabled={pending} onClick={() => send("NO_REFUND")}>
              Ingen återbetalning
            </Button>
            <Button
              touch
              variant="act"
              className="col-span-2"
              disabled={pending || amount <= 0}
              onClick={() => setConfirming(true)}
            >
              Godkänn återbetalning…
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <dl className="tnum grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-v2-sm">
          {row.paidOre !== null ? (
            <>
              <dt className="text-v2-mute">Betalt</dt>
              <dd>{kr(row.paidOre)}</dd>
            </>
          ) : null}
          {row.deliveredOre !== null ? (
            <>
              <dt className="text-v2-mute">Levererat</dt>
              <dd>{kr(row.deliveredOre)}</dd>
            </>
          ) : null}
          <dt className="text-v2-mute">Att återbetala</dt>
          <dd>{kr(amount)}</dd>
        </dl>
        {row.fault ? <p className="text-v2-sm text-v2-mute">Fel: {row.fault}</p> : null}
        {row.items.length > 0 ? (
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-v2-sm text-v2-mute">Återbetala för</legend>
            {row.items.map((item, index) => (
              <label
                key={`${item.code}-${index}`}
                className="flex min-h-11 items-center gap-2 text-v2-sm"
              >
                <input
                  type="checkbox"
                  className="size-4"
                  disabled={pending || confirming}
                  checked={chosen.includes(index)}
                  onChange={(e) =>
                    setChosen((c) =>
                      e.target.checked ? [...c, index] : c.filter((x) => x !== index),
                    )
                  }
                />
                <PackImage title={item.title ?? item.name} size="xs" />
                <span className="min-w-0 flex-1 truncate">
                  {item.code} {item.title ?? item.name}
                </span>
                <span className="tnum text-v2-mute">
                  {ITEM_TEXT[item.result] ?? item.result} · {kr(item.priceOre)}
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <div className="v2-field">
          <label htmlFor="kiosk-review-note">Anteckning (valfri)</label>
          <Textarea
            id="kiosk-review-note"
            rows={2}
            maxLength={300}
            value={note}
            disabled={pending}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        {confirming ? (
          <Notice tone="warning" title={`Godkänn återbetalning på ${kr(amount)}?`}>
            <p>
              Ett kundärende skapas och räknas i lönsamheten i dag. Själva återbetalningen till
              kunden gör du i Nayax. Beslutet går inte att ändra.
            </p>
          </Notice>
        ) : (
          <p className="text-v2-sm text-v2-mute">
            Facken räknas om vid nästa besök. Beslutet skickas till automaten.
          </p>
        )}
        {error ? <Notice tone="critical" title={error} live /> : null}
      </div>
    </Sheet>
  );
}
