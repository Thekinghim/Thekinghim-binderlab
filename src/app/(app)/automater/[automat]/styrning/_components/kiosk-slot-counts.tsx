"use client";

/**
 * Fyll på → Fack för en automat med Egen app: antal, kapacitet och läge per fack (inga
 * kronor) och "Ändra antal…" (påfyllning, inventering eller svinn) som skickas till automaten.
 * Ägare, admin och påfyllare.
 */

import { useState } from "react";

import { Badge } from "@/components/v2/badge";
import { Button } from "@/components/v2/button";
import { Notice } from "@/components/v2/notice";
import { formatInt } from "@/lib/format";
import type { KioskSlotCountView } from "@/server/kiosk/load";

import { COUNT_TEXT } from "./slots-model";
import { StockSheet, type StockSlot } from "./stock-sheet";

export function KioskSlotCounts({
  machineId,
  slots,
  canSend,
}: {
  machineId: string;
  slots: readonly KioskSlotCountView[];
  canSend: boolean;
}) {
  const [open, setOpen] = useState<StockSlot | null>(null);
  return (
    <div className="flex flex-col gap-3">
      {!canSend ? (
        <Notice tone="info" title="Automaten är inte kopplad just nu.">
          Antalet kan inte skickas härifrån. Fyll på som vanligt; automaten räknar facken själv.
        </Notice>
      ) : null}
      {/* relative: rubrikens sr-only-text (position: absolute) stannar inne i rutan. */}
      <div className="relative overflow-x-auto">
        <table className="v2-table w-full text-v2-sm">
          <thead>
            <tr>
              <th scope="col">Fack</th>
              <th scope="col">Titel</th>
              <th scope="col" className="text-right">
                Antal
              </th>
              <th scope="col">Läge</th>
              {canSend ? (
                <th scope="col">
                  <span className="sr-only">Ändra</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {slots.map((s) => (
              <tr key={s.id} id={`fack-${s.code}`}>
                <td className="tnum font-[650]">{s.code}</td>
                <td>{s.title ?? <span className="text-v2-mute">Ingen titel</span>}</td>
                <td className="tnum text-right">
                  {s.quantity === null ? "–" : formatInt(s.quantity)}
                  {s.capacity ? (
                    <span className="text-v2-mute"> / {formatInt(s.capacity)}</span>
                  ) : null}
                  {s.pendingCommands > 0 ? (
                    <span className="block text-v2-xs text-v2-mute">Väntar på automaten</span>
                  ) : null}
                </td>
                <td>
                  <span className="flex flex-wrap gap-1">
                    {s.stopped ? <Badge tone="critical">Stoppad</Badge> : null}
                    {s.hidden ? <Badge tone="neutral">Dold</Badge> : null}
                    {s.countStatus ? (
                      <Badge
                        tone={
                          s.countStatus === "raknat"
                            ? "success"
                            : s.countStatus === "uppskattat"
                              ? "info"
                              : "warning"
                        }
                      >
                        {COUNT_TEXT[s.countStatus]}
                      </Badge>
                    ) : null}
                  </span>
                </td>
                {canSend ? (
                  <td className="text-right">
                    <Button
                      size="sm"
                      touch
                      onClick={() =>
                        setOpen({
                          id: s.id,
                          code: s.code,
                          title: s.title,
                          quantity: s.quantity,
                          capacity: s.capacity,
                        })
                      }
                    >
                      Ändra antal…
                    </Button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <StockSheet
        machineId={machineId}
        slot={open}
        origin="fyll_pa"
        open={open !== null}
        onOpenChange={(o) => {
          if (!o) setOpen(null);
        }}
      />
    </div>
  );
}
