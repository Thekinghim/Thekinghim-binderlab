"use client";

/**
 * "Priser i Vndy" på automatens sida (fliken Lager): försäljningspriset per vara i automaten.
 * Bara ägare och admin (kortet visas bara när servern skickar priserna, och åtgärden
 * kontrollerar rollen själv). Alla synliga fack med varan får priset.
 *
 * Först "Förhandsgranska": facken som ändras med gammalt → nytt pris, inköpspriset, marginalen
 * och prisvaktens varningar (stoppar inte). Sedan "Skicka till Vndy", som bara skickar om
 * facken i Vndy är som i förhandsvisningen.
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Badge } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Notice } from "@/components/v2/notice";
import { priceKrText } from "@/server/vndy/lane-text";
import type { VndyLaneView } from "@/server/vndy/lanes-view";
import type { VndyPricePreview } from "@/server/vndy/price-set";

import { previewVndyPrice, saveVndyPrice } from "../fack-actions";

interface ProductRow {
  readonly productId: string;
  readonly name: string;
  readonly slots: readonly number[];
  readonly prices: readonly number[];
  readonly unitCostOre: number | null;
}

/** Varorna i automatens synliga fack, en rad per vara. */
function productRows(lanes: readonly VndyLaneView[]): ProductRow[] {
  const by = new Map<
    string,
    { name: string; slots: number[]; prices: Set<number>; cost: number | null }
  >();
  for (const l of lanes) {
    if (l.hidden || !l.productId) continue;
    const row = by.get(l.productId) ?? {
      name: l.title ?? l.product ?? "Okänd vara",
      slots: [],
      prices: new Set<number>(),
      cost: l.unitCostOre ?? null,
    };
    row.slots.push(l.slotNo);
    if (l.priceOre !== null && l.priceOre !== undefined) row.prices.add(l.priceOre);
    by.set(l.productId, row);
  }
  return [...by.entries()]
    .map(([productId, r]) => ({
      productId,
      name: r.name,
      slots: r.slots.sort((a, b) => a - b),
      prices: [...r.prices].sort((a, b) => a - b),
      unitCostOre: r.cost,
    }))
    .sort((a, b) => (a.slots[0] ?? 0) - (b.slots[0] ?? 0));
}

function marginText(priceOre: number, costOre: number | null): string {
  if (costOre === null) return "–";
  const m = priceOre - costOre;
  const pct = Math.round((m / priceOre) * 1000) / 10;
  return `${priceKrText(m)} (${String(pct).replace(".", ",")} %)`;
}

/** Priset som det står i fältet från början: "149" eller "149,50". */
function priceField(ore: number | undefined): string {
  if (ore === undefined) return "";
  return ore % 100 === 0 ? String(ore / 100) : (ore / 100).toFixed(2).replace(".", ",");
}

export function VndyPriceEditor({
  machineId,
  lanes,
}: {
  machineId: string;
  lanes: readonly VndyLaneView[];
}) {
  const rows = productRows(lanes);
  const [open, setOpen] = useState<string | null>(null);
  if (rows.length === 0) {
    return <p className="ops-p">Inga varor i automatens synliga fack.</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <table className="v2-table w-full text-v2-sm">
          <thead>
            <tr>
              <th scope="col">Vara</th>
              <th scope="col">Fack</th>
              <th scope="col" className="text-right">
                Pris
              </th>
              <th scope="col" className="text-right">
                Inköpspris
              </th>
              <th scope="col" className="text-right">
                Marginal
              </th>
              <th scope="col">
                <span className="sr-only">Ändra</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.productId}>
                <td>{r.name}</td>
                <td className="tnum">{r.slots.join(", ")}</td>
                <td className="tnum text-right">
                  {r.prices.length === 0 ? "–" : r.prices.map(priceKrText).join(" / ")}
                </td>
                <td className="tnum text-right">
                  {r.unitCostOre === null ? "–" : priceKrText(r.unitCostOre)}
                </td>
                <td className="tnum text-right">
                  {r.prices.length === 1 ? marginText(r.prices[0]!, r.unitCostOre) : "–"}
                </td>
                <td className="text-right">
                  <Button
                    size="sm"
                    variant={open === r.productId ? "plain" : "default"}
                    onClick={() => setOpen(open === r.productId ? null : r.productId)}
                  >
                    {open === r.productId ? "Stäng" : "Ändra pris"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open ? (
        <PriceForm
          key={open}
          machineId={machineId}
          row={rows.find((r) => r.productId === open)!}
          onDone={() => setOpen(null)}
        />
      ) : null}
      <p className="text-v2-xs text-v2-mute">
        Priset sätts för varan i hela automaten: alla synliga fack med varan får det. Upp till 1000
        kr ändras facken direkt; över 1000 kr går det via planogrammet i Vndy (bara när utkastet där
        är tomt).
      </p>
    </div>
  );
}

function PriceForm({
  machineId,
  row,
  onDone,
}: {
  machineId: string;
  row: ProductRow;
  onDone: () => void;
}) {
  const router = useRouter();
  const [price, setPrice] = useState(
    priceField(row.prices.length === 1 ? row.prices[0] : undefined),
  );
  const [preview, setPreview] = useState<VndyPricePreview | null>(null);
  const [message, setMessage] = useState<{
    tone: "success" | "warning" | "critical";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState<"preview" | "send" | null>(null);
  const [pending, start] = useTransition();

  const input = () => ({ machineId, productId: row.productId, price });

  const doPreview = () => {
    if (busy) return;
    setBusy("preview");
    setMessage(null);
    start(async () => {
      try {
        const r = await previewVndyPrice(input());
        if (r.ok) setPreview(r.data);
        else {
          setPreview(null);
          setMessage({ tone: "critical", text: r.error });
        }
      } finally {
        setBusy(null);
      }
    });
  };

  const send = () => {
    if (busy || !preview) return;
    setBusy("send");
    start(async () => {
      try {
        const r = await saveVndyPrice({ ...input(), fingerprint: preview.fingerprint });
        setPreview(null);
        if (r.ok) {
          setMessage({
            tone: r.data.status === "partial" ? "warning" : "success",
            text: r.data.message,
          });
          router.refresh();
        } else {
          setMessage({ tone: "critical", text: r.error });
          router.refresh();
        }
      } finally {
        setBusy(null);
      }
    });
  };

  return (
    <div className="flex flex-col gap-3 rounded-md border border-v2-line2 p-3">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          doPreview();
        }}
      >
        <label className="flex flex-col gap-1 text-v2-sm">
          <span className="font-[650]">Nytt pris för {row.name}</span>
          <span className="flex items-center gap-2">
            <input
              aria-label={`Nytt pris för ${row.name} i kronor`}
              className="v2-input tnum w-28"
              inputMode="decimal"
              autoComplete="off"
              value={price}
              onChange={(e) => {
                setPrice(e.target.value);
                setPreview(null);
                setMessage(null);
              }}
            />
            <span className="text-v2-mute">kr</span>
          </span>
        </label>
        <Button
          type="submit"
          variant={preview ? "default" : "act"}
          touch
          pending={busy === "preview"}
          disabled={pending}
        >
          Förhandsgranska
        </Button>
        <Button type="button" variant="quiet" onClick={onDone}>
          Avbryt
        </Button>
      </form>
      {preview ? <PreviewBox preview={preview} /> : null}
      {preview && !preview.blocking && !preview.nothingToDo ? (
        <div>
          <Button variant="act" touch pending={busy === "send"} disabled={pending} onClick={send}>
            Skicka till Vndy
          </Button>
        </div>
      ) : null}
      {message ? (
        <Notice tone={message.tone} live>
          {message.text}
        </Notice>
      ) : null}
    </div>
  );
}

function PreviewBox({ preview }: { preview: VndyPricePreview }) {
  return (
    <div className="flex flex-col gap-2 text-v2-sm">
      {preview.blocking ? <Notice tone="critical">{preview.blocking}</Notice> : null}
      {preview.nothingToDo ? (
        <Notice tone="info">
          Priset är redan {priceKrText(preview.priceOre)} i alla fack med varan.
        </Notice>
      ) : null}
      {preview.warnings.map((w, i) => (
        <Notice key={i} tone={w.severity === "critical" ? "critical" : "warning"}>
          {w.text} Du kan skicka priset ändå.
        </Notice>
      ))}
      <ul className="flex flex-col divide-y divide-v2-line2">
        {preview.lanes.map((l) => (
          <li key={l.slotNo} className="flex flex-wrap items-center gap-x-2 py-1.5">
            <span className="tnum font-[650]">Fack {l.slotNo}</span>
            <span className="tnum">
              {l.fromOre === null ? "inget pris" : priceKrText(l.fromOre)} → {priceKrText(l.toOre)}
            </span>
            {l.fromOre === l.toOre ? <Badge tone="neutral">Oförändrat</Badge> : null}
          </li>
        ))}
      </ul>
      <p className="tnum">
        Inköpspris: {preview.unitCostOre === null ? "saknas" : priceKrText(preview.unitCostOre)}
        {" · "}Marginal: {marginText(preview.priceOre, preview.unitCostOre)}
      </p>
      {preview.hiddenSlots.length > 0 ? (
        <p className="text-v2-mute">
          Dolda fack med varan ändras inte: {preview.hiddenSlots.join(", ")}.
        </p>
      ) : null}
      {preview.route === "planogram" && !preview.blocking && !preview.nothingToDo ? (
        <p className="text-v2-mute">
          Över 1000 kr: priset läggs i planogrammets utkast i Vndy och tillämpas direkt.
        </p>
      ) : null}
    </div>
  );
}
