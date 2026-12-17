/**
 * Temat i automatens config (steg 4): temat som styrningen pekar på (kiosk_machine_controls.
 * theme_id) med packen som adresser till våra egna uppladdade bilder (kiosk_media), aldrig
 * public/packs. Läses av publiceringen (./publish.ts) med systemrollen, alltid för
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

async function q<T extends Record<string, unknown>>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

function iso(value: unknown): string {
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
}

/**
 * Temat för automaten, eller null (automaten behåller sitt eget). Med `saved` läses automatens
 * sparade tema även när det inte skickats än (förhandsvisningen före "Skicka till automaten").
 */
export async function loadConfigTheme(
  db: Executor,
  orgId: string,
  machineId: string,
  opts: { saved?: boolean } = {},
): Promise<ConfigTheme | null> {
  const [row] = opts.saved
    ? await q<{ id: string; theme: unknown; updated_at: unknown }>(
        db,
        sql`select id::text as id, theme, updated_at from public.kiosk_themes
            where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
              and archived_at is null
            limit 1`,
      )
    : await q<{ id: string; theme: unknown; updated_at: unknown }>(
        db,
        sql`select t.id::text as id, t.theme, t.updated_at
            from public.kiosk_machine_controls c
            join public.kiosk_themes t
              on t.organization_id = c.organization_id and t.machine_id = c.machine_id and t.id = c.theme_id
            where c.organization_id = ${orgId}::uuid and c.machine_id = ${machineId}::uuid
              and t.archived_at is null`,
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
    const media = await q<{ id: string; title_id: string; storage_path: string; sha256: string; content_type: string }>(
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
  return resolveConfigTheme(parsed.data, { themeId: row.id, updatedAt: iso(row.updated_at), images });
}
