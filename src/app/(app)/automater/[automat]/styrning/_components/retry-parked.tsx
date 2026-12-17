"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

import { Button } from "@/components/v2/button";
import { toastV2 } from "@/components/v2/toast";

import { retryParkedEventsAction } from "../actions";

/**
 * "Försök igen" för händelser som inte gick att räkna in (Logg). Ett parkerat köp blir varken
 * order från automaten eller från Nayax förrän det räknas in.
 */
export function RetryParkedButton({ machineId }: { machineId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      size="sm"
      touch
      pending={pending}
      onClick={() =>
        startTransition(async () => {
          try {
            const res = await retryParkedEventsAction({ machineId });
            if (res.ok) {
              toastV2(res.data.message, { tone: "success" });
              router.refresh();
            } else {
              toastV2(res.error, { tone: "critical" });
            }
          } catch {
            toastV2("Det gick inte just nu. Försök igen.", { tone: "critical" });
          }
        })
      }
    >
      Försök räkna in igen
    </Button>
  );
}
