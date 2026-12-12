"use client";

/**
 * Facken i en Vndy-automat: kapacitet (pack som får plats) och räknestatus per fack.
 * Ägare, admin och påfyllare ändrar; läsaren ser. Priset visas bara när servern skickar det
 * (ägare och admin). Inget skickas till Vndy härifrån (priset ändras under "Priser i Vndy").
 */

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Badge, type BadgeTone } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Notice } from "@/components/v2/notice";
import { formatInt, formatSek, NBSP } from "@/lib/format";
import type { VndyCountStatus } from "@/server/vndy/lane-model";
import { COUNT_STATUS_LABEL } from "@/server/vndy/lane-text";
import type { VndyLaneView } from "@/server/vndy/lanes-view";
import { priceFlagText } from "@/server/vndy/lane-text";

import { acceptLanePrice, saveLaneSettings } from "../fack-actions";

const TONE: Record<VndyCountStatus, BadgeTone> = {
  raknat: "success",
  uppskattat: "info",
  behover_raknas: "warning",
};

export function CountStatusBadge({ status }: { status: VndyCountStatus | null }) {
  if (!status) return null;
  return <Badge tone={TONE[status]}>{COUNT_STATUS_LABEL[status]}</Badge>;
}

interface Draft {
  capacity: string;
  countStatus: VndyCountStatus | "";
}

function initial(l: VndyLaneView): Draft {
  return {
    capacity: l.capacity === null ? "" : String(l.capacity),
    countStatus: l.countStatus ?? "",
  };
}

export function VndyLaneEditor({
  machineId,
  lanes,
  canEdit,
}: {
  machineId: string;
  lanes: readonly VndyLaneView[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const [drafts, setDrafts] = useState<Record<number, Draft>>(() =>
    Object.fromEntries(lanes.map((l) => [l.slotNo, initial(l)])),
  );
  const [message, setMessage] = useState<{ tone: "success" | "critical"; text: string } | null>(
    null,
  );
  const [pending, start] = useTransition();

  const changed = lanes.filter((l) => {
    const d = drafts[l.slotNo];
    const i = initial(l);
    return d && (d.capacity.trim() !== i.capacity || d.countStatus !== i.countStatus);
  });

  const save = () => {
    const payload = changed.map((l) => {
      const d = drafts[l.slotNo]!;
      const i = initial(l);
      const out: { slotNo: number; capacity?: number | null; countStatus?: string | null } = {
        slotNo: l.slotNo,
      };
      if (d.capacity.trim() !== i.capacity) {
        out.capacity = d.capacity.trim() === "" ? null : Number(d.capacity.trim());
      }
      if (d.countStatus !== i.countStatus) out.countStatus = d.countStatus || null;
      return out;
    });
    start(async () => {
      const r = await saveLaneSettings({ machineId, lanes: payload });
      if (r.ok) {
        setMessage({
          tone: "success",
          text: `Sparat för ${formatInt(r.saved)}${NBSP}$fack.`,
        });
        router.refresh();
      } else {
        setMessage({ tone: "critical", text: r.error });
      }
    });
  };

  const showPrice = lanes.some((l) => l.priceOre !== undefined);
  const flagged = lanes.filter((l) => l.priceFlag);

  const accept = (l: VndyLaneView) => {
    if (l.productId === null || l.productId === undefined) return;
    if (l.priceOre === null || l.priceOre === undefined) return;
    const productId = l.productId;
    const priceOre = l.priceOre;
    start(async () => {
      const r = await acceptLanePrice({ machineId, slotNo: l.slotNo, productId, priceOre });
      if (r.ok) {
        setMessage({
          tone: "success",
          text: `Priset i fack ${l.slotNo} är godkänt. Prisvakten larmar igen om varan eller priset ändras.`,
        });
        router.refresh();
      } else {
        setMessage({ tone: "critical", text: r.error });
      }
    });
  };

  return (
    <div className="flex flex-col gap-3">
      {flagged.length > 0 ? (
        <Notice tone="warning">
          {flagged.length === 1
            ? `Fack ${flagged[0]!.slotNo} säljer under inköpspris eller långt under vanligt pris. Ändra priset under Priser i Vndy nedan eller tryck OK, avsiktligt.`
            : `${formatInt(flagged.length)} fack säljer under inköpspris eller långt under vanligt pris. Ändra priset under Priser i Vndy nedan eller tryck OK, avsiktligt.`}
        </Notice>
      ) : null}
      <div className="overflow-x-auto">
        <table className="v2-table w-full text-v2-sm">
          <thead>
            <tr>
              <th scope="col">Fack</th>
              <th scope="col">Titel</th>
              <th scope="col" className="text-right">
                Antal
              </th>
              {showPrice ? (
                <th scope="col" className="text-right">
                  Pris
                </th>
              ) : null}
              <th scope="col">Kapacitet</th>
              <th scope="col">Räknestatus</th>
            </tr>
          </thead>
          <tbody>
            {lanes.map((l) => {
              const d = drafts[l.slotNo] ?? initial(l);
              const cap = d.capacity.trim() === "" ? null : Number(d.capacity.trim());
              const over = cap !== null && l.quantity !== null && l.quantity > cap;
              return (
                <tr key={l.slotNo} id={`fack-${l.slotNo}`}>
                  <td className="tnum">{l.slotNo}</td>
                  <td>
                    {l.title ?? l.product ?? "Okänd vara"}
                    {l.hidden ? <span className="text-v2-mute"> · dolt</span> : null}
                  </td>
                  <td className="tnum text-right">
                    {l.quantity === null ? "–" : formatInt(l.quantity)}
                  </td>
                  {showPrice ? (
                    <td className="tnum text-right">
                      {l.priceOre === null || l.priceOre === undefined
                        ? "–"
                        : formatSek(l.priceOre / 100)}
                      {l.priceFlag ? (
                        <span className="mt-1 flex flex-col items-end gap-1">
                          <Badge
                            tone={l.priceFlag.severity === "critical" ? "critical" : "warning"}
                          >
                            {priceFlagText(l.priceFlag)}
                          </Badge>
                          {canEdit ? (
                            <Button
                              variant="quiet"
                              size="sm"
                              pending={pending}
                              onClick={() => accept(l)}
                            >
                              OK, avsiktligt
                            </Button>
                          ) : null}
                        </span>
                      ) : l.priceAcked ? (
                        <span className="block text-v2-xs text-v2-mute">OK, avsiktligt</span>
                      ) : null}
                    </td>
                  ) : null}
                  <td>
                    {canEdit ? (
                      <input
                        aria-label={`Kapacitet fack ${l.slotNo}`}
                        className="v2-input tnum w-20"
                        inputMode="numeric"
                        type="number"
                        min={1}
                        max={999}
                        value={d.capacity}
                        placeholder="okänd"
                        onChange={(e) =>
                          setDrafts((p) => ({
                            ...p,
                            [l.slotNo]: { ...d, capacity: e.target.value },
                          }))
                        }
                      />
                    ) : (
                      <span className="tnum">{l.capacity ?? "okänd"}</span>
                    )}
                    {over ? (
                      <span className="block text-v2-xs text-v2-mute">
                        Lägre än antalet nu ({formatInt(l.quantity ?? 0)})
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {canEdit ? (
                      <select
                        aria-label={`Räknestatus fack ${l.slotNo}`}
                        className="v2-input"
                        value={d.countStatus}
                        onChange={(e) =>
                          setDrafts((p) => ({
                            ...p,
                            [l.slotNo]: {
                              ...d,
                              countStatus: e.target.value as VndyCountStatus | "",
                            },
                          }))
                        }
                      >
                        <option value="">Ingen status</option>
                        <option value="raknat">{COUNT_STATUS_LABEL.raknat}</option>
                        <option value="uppskattat">{COUNT_STATUS_LABEL.uppskattat}</option>
                        <option value="behover_raknas">{COUNT_STATUS_LABEL.behover_raknas}</option>
                      </select>
                    ) : (
                      <CountStatusBadge status={l.countStatus} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {canEdit ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="act"
            touch
            pending={pending}
            disabled={changed.length === 0}
            onClick={save}
          >
            Spara facken
          </Button>
          <span className="text-v2-xs text-v2-mute">
            Kapaciteten används i Fyll på (Fullt, ta med N st). Den skickas inte till Vndy.
          </span>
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
