"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import type { Role } from "@/components/shell/nav";
import type { ShellMachine, ShellStore } from "@/components/shell/period-bar";
import type { SyncState } from "@/components/shell/side-nav";
import { newerSync, type SyncSnapshot } from "@/components/shell/sync-stamp";

/** Det sidhuvudet behöver från skalet (V2). */
export type V2ShellInfo = {
  readonly role: Role;
  /** Senaste synk från Awish (ISO), för "Uppdaterad 10:43". */
  readonly syncedAt?: string;
  readonly syncState?: SyncState;
  /** När servern läste synkläget (ISO), se ShellSyncSnapshot. */
  readonly checkedAt?: string;
  /** Öppnar kommandomenyn (Ctrl K). */
  readonly openCommand: () => void;
  /** Organisationens tidszon. */
  readonly timeZone: string;
  /** Butiker och automater för sidhuvudets filter (V2Page med `filters`). */
  readonly stores?: ReadonlyArray<ShellStore>;
  readonly machines?: ReadonlyArray<ShellMachine>;
  /** Vyknappen "Med VMB": användarens id (null för roller utan ekonomi). */
  readonly vmbUserKey?: string | null;
};

const ShellContext = createContext<V2ShellInfo | null>(null);
const ReportSyncContext = createContext<((s: SyncSnapshot) => void) | null>(null);

export function V2ShellProvider({ value, children }: { value: V2ShellInfo; children: ReactNode }) {
  // Sidans ögonblicksbild av synkläget (ShellSyncSnapshot): skalet ritas inte om när man byter
  // sida, så den senast lästa vinner (newerSync).
  const [live, setLive] = useState<SyncSnapshot | null>(null);
  const merged = useMemo(() => newerSync(value, live), [value, live]);
  return (
    <ReportSyncContext.Provider value={setLive}>
      <ShellContext.Provider value={merged}>{children}</ShellContext.Provider>
    </ReportSyncContext.Provider>
  );
}

/**
 * Sidans ögonblicksbild av synkläget till skalet (sidhuvudet, chipet och punkten på Mer), så
 * att de säger samma sak som sidans banner också efter en navigering i appen. Ritar inget.
 */
export function ShellSyncSnapshot({ syncedAt, syncState, checkedAt }: SyncSnapshot) {
  const report = useContext(ReportSyncContext);
  useEffect(() => {
    report?.({ syncedAt, syncState, checkedAt });
  }, [report, syncedAt, syncState, checkedAt]);
  return null;
}

/** Skalets uppgifter, eller null utanför V2-skalet (Fyll på, tester). */
export function useV2Shell(): V2ShellInfo | null {
  return useContext(ShellContext);
}
