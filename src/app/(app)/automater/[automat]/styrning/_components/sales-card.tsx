"use client";

import { Button } from "@/components/v2/button";
import { Card } from "@/components/v2/card";

import { ConfirmSheet, type PreviewView } from "../../styr/_components/confirm";
import { startKioskOrdersAction } from "../actions";
import { useKioskFlow } from "./use-kiosk-flow";

/**
 * Försäljningen: läses den från automaten (Egen app) eller från Nayax? Ägaren slår på
 * "Börja läsa försäljning från automaten" en gång. Från den tiden blir automatens köp order och
 * Nayax-köp i automaten blir det inte, så att inget köp räknas två gånger. Tidigare köp
 * räknades av Nayax och ändras inte.
 */
export function SalesCard({
  machineId,
  code,
  ordersFrom,
  confirmed,
  canEdit,
}: {
  machineId: string;
  code: string;
  /** Sedan när (text), eller null. */
  ordersFrom: string | null;
  confirmed: boolean;
  canEdit: boolean;
}) {
  const flow = useKioskFlow<PreviewView>();
  return (
    <Card title="Försäljning" id="forsaljning">
      <div className="flex flex-col gap-3 px-[18px] pt-3 pb-4 max-[900px]:px-4">
        {ordersFrom ? (
          <p className="ops-p">
            Försäljningen läses från automaten sedan {ordersFrom}. Nayax-köp i {code} räknas inte
            som order från den tiden. Köp som behöver granskas står under Att göra.
          </p>
        ) : (
          <>
            <p className="ops-p">
              Försäljningen läses från Nayax. När automatens app säljer på riktigt kan du läsa köpen
              direkt från automaten i stället: varje pack blir en order med fack och titel.
            </p>
            {canEdit ? (
              <div>
                <Button
                  touch
                  disabled={!confirmed}
                  onClick={() =>
                    flow.start({
                      lines: [
                        `Från nu blir köpen i ${code} order från automaten.`,
                        `Nayax-köp i ${code} blir inte order från samma tid (de sparas för avstämningen).`,
                        "Tidigare köp ändras inte. Testköp blir aldrig order.",
                      ],
                      warnings: ["Det går inte att ångra."],
                      blocking: null,
                      confirm: null,
                      typed: code,
                    })
                  }
                >
                  Börja läsa försäljning från automaten…
                </Button>
                {!confirmed ? (
                  <p className="mt-2 text-v2-sm text-v2-mute">
                    Bekräfta kopplingen under Datakällor först.
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
      <ConfirmSheet
        open={flow.open}
        onOpenChange={flow.onOpenChange}
        title={`Läs försäljningen från ${code}?`}
        preview={flow.preview}
        loading={flow.loading}
        loadingText="Läser…"
        error={flow.error}
        pending={flow.pending}
        confirmLabel="Börja läsa"
        typedVerb="bekräfta"
        onConfirm={({ typed }) => flow.apply(() => startKioskOrdersAction({ machineId, typed }))}
      />
    </Card>
  );
}
