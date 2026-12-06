"use client";

import { createContext, use, useEffect, useState, type ReactNode } from "react";

/**
 * Ett eget datum som är inskrivet men inte visat än. Sidan räknar förhandsvisningen och
 * rapporten på datumet i adressen (?fran=&till=); det som står i fälten gäller först när det
 * har visats. Så länge det inte har det får inget skapa en rapport: annars skapas den för
 * det som visas (månaden), inte för det ägaren skrev in. Builder säger till (useRangePending),
 * Dela läser (useRangeDraft).
 */
interface RangeDraft {
  readonly pending: boolean;
  readonly setPending: (pending: boolean) => void;
}

const RangeDraftContext = createContext<RangeDraft>({ pending: false, setPending: () => {} });

export function RangeDraftProvider({
  children,
  initialPending = false,
}: {
  children: ReactNode;
  /** Bara för tester. */
  initialPending?: boolean;
}) {
  const [pending, setPending] = useState(initialPending);
  return <RangeDraftContext value={{ pending, setPending }}>{children}</RangeDraftContext>;
}

/** Är ett inskrivet datum ännu inte visat? */
export function useRangeDraft(): boolean {
  return use(RangeDraftContext).pending;
}

/** Säger till när fälten har ett datum som inte visas än (och slutar när komponenten försvinner). */
export function useRangePending(pending: boolean): void {
  const { setPending } = use(RangeDraftContext);
  useEffect(() => {
    setPending(pending);
  }, [pending, setPending]);
  useEffect(() => () => setPending(false), [setPending]);
}
