"use client";

import { useState } from "react";

import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Textarea } from "@/components/v2/field";

import { ConfirmSheet, type PreviewView } from "../../styr/_components/confirm";
import { startMachineAction, stopMachineAction } from "../actions";
import { newKey, useKioskFlow } from "./use-kiosk-flow";

type Plan = PreviewView & { key: string };

/** Stoppa och starta automaten (ägare och admin). Ett stopp rör aldrig lagret. */
export function MachineStopCard({
  machineId,
  code,
  stopped,
}: {
  machineId: string;
  code: string;
  stopped: boolean;
}) {
  const stop = useKioskFlow<Plan>();
  const start = useKioskFlow<Plan>();
  const [reason, setReason] = useState("");
  const reasonOk = reason.trim().length >= 5 && reason.trim().length <= 200;

  return (
    <Card title="Automaten" id="automaten">
      <div className="flex flex-col gap-3 px-[18px] pt-3 pb-4 max-[900px]:px-4">
        {stopped ? (
          <>
            <p className="ops-p">
              Automaten är stoppad. Kunderna kan inte köpa förrän den startas igen.
            </p>
            <div>
              <Button
                touch
                variant="act"
                onClick={() =>
                  start.start({
                    lines: [`${code} startas igen och säljer som vanligt.`],
                    warnings: [],
                    blocking: null,
                    confirm: null,
                    typed: null,
                    key: newKey(),
                  })
                }
              >
                Starta igen
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p className="text-v2-sm">
              <b>Stoppa automaten.</b> Pågående köp avslutas först. Lagret ändras inte.
            </p>
            <Button
              touch
              className="styr-danger-outline"
              onClick={() => {
                setReason("");
                stop.start({
                  lines: [`${code} slutar sälja tills den startas igen.`],
                  warnings: [],
                  blocking: null,
                  confirm: null,
                  typed: code,
                  key: newKey(),
                });
              }}
            >
              Stoppa automaten…
            </Button>
          </div>
        )}
      </div>

      <ConfirmSheet
        open={stop.open}
        onOpenChange={stop.onOpenChange}
        title={`Stoppa ${code}?`}
        preview={stop.preview}
        loading={stop.loading}
        loadingText="Läser…"
        error={stop.error}
        pending={stop.pending}
        confirmLabel="Stoppa"
        typedVerb="stoppa automaten"
        danger
        extraValid={reasonOk}
        onConfirm={({ typed }) =>
          stop.apply((p) =>
            stopMachineAction({ machineId, typed, reason: reason.trim(), idempotencyKey: p.key }),
          )
        }
      >
        <div className="v2-field">
          <label htmlFor="kiosk-stop-reason">Varför? (visas i loggen)</label>
          <Textarea
            id="kiosk-stop-reason"
            rows={2}
            maxLength={200}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
      </ConfirmSheet>
      <ConfirmSheet
        open={start.open}
        onOpenChange={start.onOpenChange}
        title={`Starta ${code}?`}
        preview={start.preview}
        loading={start.loading}
        loadingText="Läser…"
        error={start.error}
        pending={start.pending}
        confirmLabel="Starta"
        onConfirm={() =>
          start.apply((p) => startMachineAction({ machineId, idempotencyKey: p.key }))
        }
      />
    </Card>
  );
}
