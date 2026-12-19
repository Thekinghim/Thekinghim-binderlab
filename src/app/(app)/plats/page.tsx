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
 * "Var är vi": ägare och admin ser varandras plats i realtid på en karta. Telefonen skickar
 * platsen med den fria appen OwnTracks, även när den är låst (src/server/plats).
 */
export default async function PlatsPage() {
  await requireRoute("installningar");
  await requireContextRole(OPERATOR_ROLES);
  const view = await loadPlatsFor(await requireViewer());
  return (
    <V2Page title="Var är vi" sub="Se var ni är just nu, på en karta.">
      <PlatsPanel initial={view} />
    </V2Page>
  );
}
