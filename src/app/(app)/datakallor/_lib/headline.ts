/**
 * Svaret högst upp på Datakällor: EN kort mening. Det som behöver göras går
 * först (automater att koppla, hämtning som stoppat); annars hur ny datan är
 * (den senaste orderns tid, inte när någon senast laddade upp: en gammal export
 * ska inte se färsk ut). `aside` är en kort grå rad under. Ren funktion.
 *
 * Om hämtningen fungerar avgör skalets synkläge (SyncInfo.state, samma regel som vakten och
 * bannern på sidorna): ingen egen timgräns här. En gammal order betyder inget när hämtningen
 * går (natten utan köp).
 */

import { formatInt, NBSP } from "@/lib/format";

import { formatWhen, plural } from "./display";
import type { DatakallorData, SourceView } from "./types";

/** Skalets synkläge (SyncInfo.state). */
export type HeadlineSyncState = "ok" | "stale" | "failed" | "no-orders";

/** Den senaste orderns tid bland källorna (ISO), eller null. */
export function latestOrderOf(sources: readonly SourceView[]): string | null {
  return (
    sources
      .map((s) => s.latestOrderAt)
      .filter((t): t is string => t !== null)
      .sort()
      .at(-1) ?? null
  );
}

export interface Headline {
  readonly title: string;
  readonly aside: string;
  /** Det som kräver åtgärd, för att välja ton. */
  readonly tone: "ok" | "warning" | "critical" | "neutral";
}

export function headlineOf(data: DatakallorData, sync: HeadlineSyncState = "ok"): Headline {
  const now = new Date(data.now);
  const active = data.sources.filter((s) => !s.archived);
  if (active.length === 0) {
    return { title: "Ingen datakälla ännu.", aside: "Koppla Awish nedan.", tone: "neutral" };
  }

  const latest = latestOrderOf(active);
  const failing = active.some((s) => s.status === "error");
  const dataUntil = latest ? `Data till ${formatWhen(latest, data.timeZone, now)}.` : null;

  // Ett avbrott går före kön: sidan som svarar "fungerar källan?" är röd när inget hämtas,
  // också när en ny automat väntar på att kopplas (kön syns ändå överst på sidan).
  if (failing) {
    return { title: "Hämtningen stoppade.", aside: dataUntil ?? "", tone: "critical" };
  }
  if (sync === "failed") {
    return { title: "Awish svarar inte.", aside: dataUntil ?? "", tone: "critical" };
  }
  if (sync === "stale") {
    return { title: "Hämtningen står still.", aside: dataUntil ?? "", tone: "critical" };
  }

  const queuedOrders = data.queue.reduce((sum, q) => sum + q.pendingOrders, 0);
  if (data.queue.length > 0) {
    return {
      title: `${plural(data.queue.length, "automat", "automater")} att koppla.`,
      aside:
        queuedOrders > 0
          ? `${plural(queuedOrders, "order", "order")} saknar automat.`
          : (dataUntil ?? ""),
      tone: "warning",
    };
  }

  const last = data.imports[0];
  if (last && last.status === "failed") {
    return { title: "Senaste importen misslyckades.", aside: dataUntil ?? "", tone: "critical" };
  }
  if (!dataUntil) {
    return { title: "Inga order ännu.", aside: "Koppla Awish nedan.", tone: "neutral" };
  }
  if (last && (last.rowsConflict > 0 || last.rowsError > 0)) {
    const parts = [
      `${formatInt(last.rowsNew)} nya`,
      last.rowsConflict > 0 ? plural(last.rowsConflict, "konflikt", "konflikter") : null,
      last.rowsError > 0 ? `${formatInt(last.rowsError)}${NBSP}fel` : null,
    ].filter(Boolean);
    return { title: dataUntil, aside: `Senaste importen: ${parts.join(", ")}.`, tone: "warning" };
  }
  const orders = active.reduce((sum, s) => sum + s.orders, 0);
  return { title: dataUntil, aside: `${plural(orders, "order", "order")}.`, tone: "ok" };
}
