"use client";

import { useEffect } from "react";

import { saveStoreShareView } from "@/server/actions/store-share";

import { storeShareSyncAction } from "./period-state";
import { readStoreShareCookie, writeStoreShareCookie } from "./use-period";

/**
 * Håller kakan med vyknappen "Visa butikernas andel" i takt med personens sparade val
 * (profiles.store_share_view), när appen laddas. Kakan är bara en snabb kopia: servern räknar
 * redan med det sparade valet (requestStoreShareState), så att datorn och telefonen visar
 * samma marginal.
 *
 * Har personen inget sparat val men den här webbläsaren valde "på" förut (kakan från före
 * valet sparades per person), sparas det en gång, så att alla enheter visar samma sak.
 * Bara ekonomiroller (`saved` undefined = ingen knapp, inget görs).
 */
export function StoreShareSync({ saved }: { saved: boolean | null | undefined }) {
  useEffect(() => {
    if (saved === undefined) return;
    const action = storeShareSyncAction(saved, readStoreShareCookie());
    if (action.kind === "cookie") writeStoreShareCookie(action.on);
    else if (action.kind === "save") {
      void saveStoreShareView({ on: action.on }).catch(() => {
        // Sparas nästa gång appen laddas; kakan gäller i den här webbläsaren så länge.
      });
    }
  }, [saved]);
  return null;
}
