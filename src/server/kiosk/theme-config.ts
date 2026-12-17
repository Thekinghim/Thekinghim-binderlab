/**
 * Temat i automatens config (steg 4): automatens sparade tema när ägaren skickar det, annars
 * det som redan är skickat. Packen blir adresser till våra egna uppladdade bilder (kiosk_media),
 * aldrig public/packs. Läses av publiceringen (./publish.ts) med systemrollen, alltid för
 * organisationen och automaten som anroparen redan kontrollerats för.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";

import { kioskMediaPublicUrl } from "./media";
import {
  packTitleIds,
  resolveConfigTheme,
  themeSchema,
  type ConfigTheme,
  type ThemeImage,
} from "./theme-model";

type Executor = Db | Tx;

async function q<T extends Record<string, unknown>>(
  db: Executor,
  query: ReturnType<typeof sql>,
): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

/**
 * Temat för automatens nästa version, eller null (automaten behåller sitt eget).
 *
 * - `saved`: automatens sparade tema (utkastet), med packens bilder lösta nu. Bara Tema →
 *   "Skicka till automaten" och dess förhandsvisning läser det.
 * - annars: temat i den senast publicerade versionen, oförändrat. Att spara temat ändrar alltså
 *   inget i automaten förrän ägaren skickar det; ett stopp, ett kommando eller ett beslut tar
 *   aldrig med ett sparat men inte skickat tema.
 */
export async function loadConfigTheme(
  db: Executor,
  orgId: string,
  machineId: string,
  opts: { saved?: boolean } = {},
): Promise<ConfigTheme | null> {
  if (!opts.saved) {
    const [sent] = await q<{ theme: ConfigTheme | null }>(
      db,
      sql`select body->'theme' as theme from public.kiosk_configs
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          order by revision desc limit 1`,
    );
    return sent?.theme ?? null;
  }
  const [row] = await q<{ id: string; theme: unknown; updated_at: unknown }>(
    db,
    sql`select id::text as id, theme, updated_at from public.kiosk_themes
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          and archived_at is null
        limit 1`,
  );
  if (!row) return null;
  const parsed = themeSchema.safeParse(row.theme);
  if (!parsed.success) {
    // Sparade teman är kontrollerade; ett ogiltigt skickas aldrig (automaten behåller sitt).
    console.error("[automat-tema] ogiltigt sparat tema", safeErrorForLog(parsed.error));
    return null;
  }
  const titleIds = packTitleIds(parsed.data);
  const images = new Map<string, ThemeImage>();
  if (titleIds.length > 0) {
    const media = await q<{
      id: string;
      title_id: string;
      storage_path: string;
      sha256: string;
      content_type: string;
    }>(
      db,
      sql`select id::text as id, title_id::text as title_id, storage_path, sha256, content_type
          from public.kiosk_media
          where organization_id = ${orgId}::uuid and archived_at is null
            and title_id in (select jsonb_array_elements_text(${JSON.stringify(titleIds)}::jsonb)::uuid)`,
    );
    for (const m of media) {
      images.set(m.title_id, {
        url: kioskMediaPublicUrl(m.storage_path, m.id),
        sha256: m.sha256,
        contentType: m.content_type,
      });
    }
  }
  return resolveConfigTheme(parsed.data, {
    themeId: row.id,
    updatedAt: iso(row.updated_at),
    images,
  });
}
