/**
 * Automatens bilder (Egen app): våra egna uppladdade packbilder till temats bannrar.
 * Samma mönster som kampanjbilderna (src/server/campaigns/images.ts):
 *
 * - supabase (standard i preview och production): den publika bucketen 'kiosk-media'.
 *   Automaten hämtar bilden utan inloggning från
 *   {SUPABASE_URL}/storage/v1/object/public/kiosk-media/{sökväg}. Servern laddar upp med
 *   systemnyckeln; inga klientpolicyer finns.
 * - local (standard i development och testerna): disk under .data/kiosk-media. Adressen pekar
 *   då på appens egen bildväg (/automater/tema/bild/{id}), som kräver inloggning: en riktig
 *   automat kan inte hämta den, så bilder provas mot supabase-läget.
 *
 * Sökvägen är "{organization_id}/{sha256}.{ext}": servern namnger filen, samma bild får samma
 * namn och skrivs aldrig över. Appens sidor visar alltid bilden via /automater/tema/bild/{id}
 * (inloggning och roll kontrolleras där; CSP tillåter bara 'self').
 *
 * Bilderna i public/packs (och src/lib/pack-image.ts) skickas aldrig till automaten: de är
 * delvis andras produktbilder. Bara det som laddats upp här hamnar i automatens tema.
 */

import "server-only";

import path from "node:path";

import { createClient } from "@supabase/supabase-js";

import { CAMPAIGN_IMAGE_TYPES, type CampaignImageType } from "@/server/campaigns/model";
import {
  isValidStoragePath,
  LocalFileStore,
  SupabaseFileStore,
  type FileStore,
} from "@/import/file-store";

export const KIOSK_MEDIA_BUCKET = "kiosk-media";

type Env = Readonly<Record<string, string | undefined>>;

export type KioskMediaStoreKind = "local" | "supabase";

export function kioskMediaStoreKind(env: Env = process.env): KioskMediaStoreKind {
  const v = (env.KIOSK_MEDIA_STORAGE ?? env.CAMPAIGN_STORAGE ?? "").trim().toLowerCase();
  if (v === "local" || v === "supabase") return v;
  return (env.APP_ENV ?? "development") === "development" ? "local" : "supabase";
}

export function kioskMediaPath(
  organizationId: string,
  sha256: string,
  type: CampaignImageType,
): string {
  const p = `${organizationId}/${sha256}.${CAMPAIGN_IMAGE_TYPES[type]}`;
  if (!isValidStoragePath(p) || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new RangeError(`Ogiltig sökväg för automatens bild: ${p}`);
  }
  return p;
}

/** Lagringen (systemnyckeln i supabase-läget; disk lokalt). */
export function kioskMediaStore(env: Env = process.env): FileStore {
  if (kioskMediaStoreKind(env) === "local") {
    return new LocalFileStore(
      path.resolve(
        /*turbopackIgnore: true*/
        env.KIOSK_MEDIA_STORAGE_DIR?.trim() || path.join(process.cwd(), ".data", "kiosk-media"),
      ),
    );
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
    throw new Error("SUPABASE_URL och SUPABASE_SECRET_KEY krävs för automatens bilder.");
  }
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return new SupabaseFileStore(client, KIOSK_MEDIA_BUCKET);
}

/** Webbens egen bildväg (förhandsvisningen). */
export function kioskMediaPreviewPath(mediaId: string): string {
  return `/automater/tema/bild/${mediaId}`;
}

/** Adressen som automaten får i temat. */
export function kioskMediaPublicUrl(
  storagePath: string,
  mediaId: string,
  env: Env = process.env,
): string {
  if (kioskMediaStoreKind(env) === "supabase") {
    const base = (env.SUPABASE_URL ?? "").replace(/\/+$/, "");
    return `${base}/storage/v1/object/public/${KIOSK_MEDIA_BUCKET}/${storagePath}`;
  }
  const app = (env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  return `${app}${kioskMediaPreviewPath(mediaId)}`;
}
