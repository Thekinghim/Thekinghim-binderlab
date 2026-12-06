"use server";

/**
 * Vyknappen "Visa butikernas andel" (Före andel / Efter andel): sparar personens val på
 * profilen, så att det gäller på alla enheter (src/server/store-share/pref.ts). Klienten
 * skriver samtidigt kakan och laddar om sidan (useStoreShareView), så att talen räknas om.
 * Bara ägare, admin och läsare.
 */

import { z } from "zod";

import { currentViewer } from "@/server/accounting/session";
import { saveStoreShareChoiceFor } from "@/server/store-share/pref";

const input = z.object({ on: z.boolean() }).strict();

export async function saveStoreShareView(
  raw: unknown,
): Promise<{ ok: true; on: boolean } | { ok: false; error: string }> {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Okänt val." };
  return saveStoreShareChoiceFor(await currentViewer(), parsed.data.on);
}
