"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { toastV2 } from "@/components/v2/toast";

import type { KioskActionResult } from "../actions";

/**
 * Bekräfta → skicka för Styrning: arket öppnas, (eventuellt) förhandsvisningen läses, och
 * svaret visas som en notis. Ett fel stannar i arket. Samma mönster som Styr automaten, med
 * texter för Egen app.
 */
export function useKioskFlow<P>() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<P | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function reset() {
    setPreview(null);
    setError(null);
    setLoading(false);
  }

  return {
    open,
    preview,
    loading,
    error,
    pending,
    onOpenChange(o: boolean) {
      setOpen(o);
      if (!o) reset();
    },
    start(load: P | (() => Promise<KioskActionResult<P>>)) {
      reset();
      setOpen(true);
      if (typeof load !== "function") {
        setPreview(load);
        return;
      }
      setLoading(true);
      (load as () => Promise<KioskActionResult<P>>)().then(
        (res) => {
          setLoading(false);
          if (res.ok) setPreview(res.data);
          else setError(res.error);
        },
        () => {
          setLoading(false);
          setError("Det gick inte att läsa just nu. Försök igen.");
        },
      );
    },
    apply(send: (p: P) => Promise<KioskActionResult<{ message: string }>>) {
      const p = preview;
      if (!p) return;
      setError(null);
      startTransition(async () => {
        try {
          const res = await send(p);
          if (res.ok) {
            setOpen(false);
            reset();
            toastV2(res.data.message, { tone: "success" });
            router.refresh();
          } else {
            setError(res.error);
          }
        } catch {
          setError("Vi vet inte om det sparades. Ladda om sidan innan du försöker igen.");
        }
      });
    },
  };
}

/** En ny idempotensnyckel per öppnat ark. */
export function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}
