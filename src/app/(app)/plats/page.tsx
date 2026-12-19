import type { Metadata } from "next";

import { V2Page } from "@/components/v2/shell/page";
import {
  OPERATOR_ROLES,
  requireContextRole,
  requireRoute,
  requireViewer,
} from "@/server/data/core";
import { loadPlatsFor } from "@/server/plats/store";

import { PlatsPanel } from "./plats-panel";

export const metadata: Metadata = { title: "Var är vi" };

/**
 * "Var är vi": ägare och admin ser varandras plats på en karta, direkt i Binderlab (ingen
 * annan app). Båda måste godkänna (src/server/plats/store.ts).
 */
export default async function PlatsPage() {
  const ctx = await requireRoute("installningar");
  await requireContextRole(OPERATOR_ROLES);
  const viewer = await requireViewer();
  const view = await loadPlatsFor(viewer);
  return (
    <V2Page title="Var är vi" sub="Se var ni är just nu, på en karta.">
      <PlatsPanel initial={view} scope={`${ctx.organization.id}:${viewer.user.email}`} />
    </V2Page>
  );
}
