/**
 * Ändrade en Awish-körning för en organisation något som appens sparade lägen visar (Hem,
 * menyns räknare, flottan, rutten)? Nya order, nya inventeringar, pack ur vårt lager,
 * preliminära order, nya titlar eller ett fack som blev tomt. Då rensas de sparade lägena
 * (nästa sida räknar om); annars markeras de bara som gamla och läses om i bakgrunden
 * (cron-routen, core/staleAppData).
 */

export interface SyncChangeInput {
  readonly summary?: { readonly new?: number; readonly conflict?: number } | null;
  readonly stock?: {
    readonly counts?: number;
    readonly warehouseOut?: number;
    readonly missingSales?: number;
    readonly titlesCreated?: number;
  } | null;
  readonly stockDropped?: readonly string[];
  readonly alertCheckDue?: boolean;
}

export function awishSyncChangedData(s: SyncChangeInput): boolean {
  return (
    (s.summary?.new ?? 0) > 0 ||
    (s.summary?.conflict ?? 0) > 0 ||
    (s.stock?.counts ?? 0) > 0 ||
    (s.stock?.warehouseOut ?? 0) > 0 ||
    (s.stock?.missingSales ?? 0) > 0 ||
    (s.stock?.titlesCreated ?? 0) > 0 ||
    (s.stockDropped?.length ?? 0) > 0 ||
    s.alertCheckDue === true
  );
}
