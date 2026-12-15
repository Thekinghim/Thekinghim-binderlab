/**
 * Varningen före godkännande och utskick av en butiksrapport (butik och samlad): titlar
 * sålda i rapportens butiker från 1 nov. 2026 utan pris mot kund. Butikens andel räknas då
 * på vårt inköpspris (ägarens reservregel, docs/berakningar.md), och rapportens rad Inköp
 * visar det priset för butiken. Beloppen ändras inte.
 *
 * Varningen är bara ägarens (Rapporter, ägare och admin). Den sparas aldrig i
 * ögonblicksbilden, som är det butiken får (rapporten, PDF:en, e-posten och portalen).
 */

import { shareFallbackWarning, type ShareFallbackWarning } from "@/analytics/todos/share-fallback";
import { monthPeriod } from "@/domain";

import type { SnapshotInput } from "./snapshot";

/** Varningen för underlaget till en butiksrapport, eller null (annan typ, inget att varna för). */
export function snapshotShareFallbackWarning(input: SnapshotInput): ShareFallbackWarning | null {
  const storeIds =
    input.type === "butik"
      ? input.storeId
        ? [input.storeId]
        : []
      : input.type === "samlad"
        ? (input.groupStores ?? []).flatMap((g) => (g.storeId ? [g.storeId] : []))
        : [];
  if (storeIds.length === 0) return null;
  const names = new Map(input.sources.titles.map((t) => [t.id, t.name]));
  return shareFallbackWarning(
    input.sources,
    input.period ?? monthPeriod(input.month),
    (id) => names.get(id) ?? id,
    storeIds,
  );
}
