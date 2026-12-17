/**
 * Tema för Egen app (/automater/<kod>/tema): skärmens färger, hörn, texter, bannrar och
 * vilobild per automat (ägarens beslut: ett tema per automat, med "kopiera från en annan
 * automat"). Ägare och admin ändrar; läsaren ser förhandsvisningen. Påfyllare och butiker
 * får 404 (de ser inga kronor, och förhandsvisningen visar priserna).
 *
 * - Temat (kiosk_themes) och bilderna (kiosk_media) skrivs som användaren med RLS
 *   (withUserDbFor). Filen laddas upp med systemnyckeln (./media.ts), som kampanjbilderna.
 * - "Skicka till automaten" pekar styrningen på temat (theme_id, som användaren) och publicerar
 *   en ny version (reason 'theme') efter samma förhandsvisning och fingeravtryck som Styrning.
 * - Packen i bannrarna är titlar; i automatens config blir de adresser till våra egna
 *   uppladdade bilder, aldrig public/packs (./theme-config.ts).
 */

import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db, Tx } from "@/db/client";
import type { MemberRole } from "@/db/schema";
import type { FileStore } from "@/import/file-store";
import { ECONOMY_ROLES } from "@/server/data/core/types";
import { getRoleFor, requireRoleFor, withUserDbFor } from "@/server/access";
import {
  CAMPAIGN_IMAGE_MAX_BYTES,
  sniffCampaignImage,
  type CampaignImageType,
} from "@/server/campaigns/model";
import type { Viewer } from "@/server/data/core/loaders";
import { isDemoFor } from "@/server/demo/guard";
import { safeErrorForLog } from "@/server/errors";

import { compareSlotCodes, type ConfigBody } from "./config-model";
import { hasKioskFor } from "./load";
import { kioskMediaPath, kioskMediaPreviewPath, kioskMediaStore } from "./media";
import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  keyOf,
  kioskMachineFor,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { previewPublishFor, publishFor, type KioskPublishPreview } from "./publish";
import {
  defaultTheme,
  packTitleIds,
  parseTheme,
  themeSchema,
  themeWarnings,
  type ScreenTheme,
} from "./theme-model";

type Row = Record<string, unknown>;

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** Få kvar: samma gräns som kundskärmen ("Bara 2 kvar"). */
export const LOW_STOCK = 2;

export interface ThemeSlotPreview {
  readonly code: string;
  /** Titeln i facket (bannerns pack visas bara om titeln finns i lager, som i automaten). */
  readonly titleId: string | null;
  readonly name: string;
  /** Öre (null = inget pris). Bara ägare, admin och läsare ser sidan. */
  readonly priceOre: number | null;
  readonly quantity: number | null;
  readonly isPopular: boolean;
  readonly isNew: boolean;
  /** Webbens egen bildväg till titelns uppladdade bild, eller null. */
  readonly imageSrc: string | null;
}

export interface ThemePackOption {
  readonly titleId: string;
  readonly name: string;
  /** Webbens egen bildväg (förhandsvisningen), eller null om ingen bild är uppladdad. */
  readonly imageSrc: string | null;
}

export interface ThemeCopySource {
  readonly machineId: string;
  readonly code: string;
  readonly name: string;
  readonly theme: ScreenTheme;
}

export type ThemePageData =
  | { kind: "demo"; machine: { id: string; code: string; name: string } }
  | { kind: "not_paired"; machine: { id: string; code: string; name: string }; canEdit: boolean }
  | {
      kind: "ready";
      machine: { id: string; code: string; name: string };
      canEdit: boolean;
      /** Det sparade temat, annars standardtemat. */
      theme: ScreenTheme;
      saved: { id: string; updatedAt: string } | null;
      /** Senaste versionen som automaten fått, med eller utan tema. */
      sent: {
        revision: number;
        publishedAt: string;
        ackedAt: string | null;
        themeUpdatedAt: string | null;
      } | null;
      /** Är det sparade temat det som skickats? */
      upToDate: boolean;
      slots: ThemeSlotPreview[];
      titles: ThemePackOption[];
      copyFrom: ThemeCopySource[];
      /** Automatens senaste kontakt (sidhuvudets "Uppdaterad"), eller null. */
      deviceSeenAt: string | null;
      errors: string[];
    };

const VIEW_ROLES: readonly MemberRole[] = ["owner", "admin", "viewer"];

async function rows<T extends Row>(tx: Tx, q: ReturnType<typeof sql>): Promise<T[]> {
  return rowsOf<T>(tx, q);
}

/** Data till temasidan, eller null (404). */
export async function loadThemePage(viewer: Viewer, code: string): Promise<ThemePageData | null> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (!role || !VIEW_ROLES.includes(role)) return null;
  const orgId = viewer.organization.id;
  const machine = await withUserDbFor(viewer.user, async (tx) => {
    const [row] = await rows<{ id: string; code: string; name: string }>(
      tx,
      sql`select id::text as id, code, name from public.machines
          where organization_id = ${orgId}::uuid and lower(code) = lower(${code}) and archived_at is null
          limit 1`,
    );
    return row ?? null;
  });
  if (!machine) return null;
  const canEdit = role === "owner" || role === "admin";
  if (await isDemoFor(viewer.user, orgId)) return { kind: "demo", machine };
  if (!(await hasKioskFor(viewer, machine.id))) return { kind: "not_paired", machine, canEdit };

  const errors: string[] = [];
  async function keep<T>(what: string, fallback: T, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await withUserDbFor(viewer.user, fn);
    } catch (error) {
      console.error("[automat-tema]", what, safeErrorForLog(error));
      errors.push(`${what} gick inte att läsa just nu.`);
      return fallback;
    }
  }

  const [saved, sent, media, slots, titles, copyFrom, deviceSeenAt] = await Promise.all([
    keep(
      "Temat",
      null as { id: string; updatedAt: string; theme: ScreenTheme } | null,
      async (tx) => {
        const [t] = await rows<Row>(
          tx,
          sql`select id::text as id, theme, updated_at from public.kiosk_themes
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and archived_at is null
            limit 1`,
        );
        if (!t) return null;
        const parsed = themeSchema.safeParse(t.theme);
        if (!parsed.success) {
          errors.push("Det sparade temat är ogiltigt. Standardtemat visas.");
          return null;
        }
        return { id: String(t.id), updatedAt: iso(t.updated_at) ?? "", theme: parsed.data };
      },
    ),
    keep("Versionen", null as Extract<ThemePageData, { kind: "ready" }>["sent"], async (tx) => {
      const [c] = await rows<Row>(
        tx,
        sql`select revision, published_at, acked_at, body from public.kiosk_configs
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
            order by revision desc limit 1`,
      );
      if (!c) return null;
      const body = c.body as Partial<ConfigBody> | null;
      return {
        revision: Number(c.revision),
        publishedAt: iso(c.published_at) ?? "",
        ackedAt: iso(c.acked_at),
        themeUpdatedAt: body?.theme?.themeUpdatedAt ?? null,
      };
    }),
    keep("Bilderna", new Map<string, string>(), async (tx) => {
      const list = await rows<{ id: string; title_id: string }>(
        tx,
        sql`select id::text as id, title_id::text as title_id from public.kiosk_media
            where organization_id = ${orgId}::uuid and archived_at is null`,
      );
      return new Map(list.map((m) => [m.title_id, kioskMediaPreviewPath(m.id)]));
    }),
    keep("Facken", [] as Row[], (tx) =>
      rows<Row>(
        tx,
        sql`select s.slot_code, s.title_id::text as title_id, t.name as title_name, s.display_name,
                   p.price_ore, s.quantity, s.is_popular, s.is_new
            from public.kiosk_slots s
            left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
            left join public.kiosk_slot_prices p on p.organization_id = s.organization_id and p.slot_id = s.id
            where s.organization_id = ${orgId}::uuid and s.machine_id = ${machine.id}::uuid
              and s.archived_at is null and s.hidden = false`,
      ),
    ),
    keep("Titlarna", [] as { id: string; name: string }[], (tx) =>
      rows<{ id: string; name: string }>(
        tx,
        sql`select id::text as id, name from public.titles
            where organization_id = ${orgId}::uuid and archived_at is null and merged_into_id is null
            order by name limit 3000`,
      ),
    ),
    keep("Andra automaters teman", [] as ThemeCopySource[], async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`select m.id::text as machine_id, m.code, m.name, t.theme
            from public.kiosk_themes t
            join public.machines m on m.organization_id = t.organization_id and m.id = t.machine_id
            where t.organization_id = ${orgId}::uuid and t.archived_at is null
              and t.machine_id <> ${machine.id}::uuid and m.archived_at is null
            order by m.code limit 50`,
      );
      const out: ThemeCopySource[] = [];
      for (const r of list) {
        const parsed = themeSchema.safeParse(r.theme);
        if (parsed.success) {
          out.push({
            machineId: String(r.machine_id),
            code: String(r.code),
            name: String(r.name),
            theme: parsed.data,
          });
        }
      }
      return out;
    }),
    keep("Automatens kontakt", null as string | null, async (tx) => {
      const [d] = await rows<Row>(
        tx,
        sql`select last_seen_at from public.kiosk_devices
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and revoked_at is null
            limit 1`,
      );
      return iso(d?.last_seen_at);
    }),
  ]);

  return {
    kind: "ready",
    machine,
    canEdit,
    theme: saved?.theme ?? defaultTheme(),
    saved: saved ? { id: saved.id, updatedAt: saved.updatedAt } : null,
    sent,
    upToDate: saved !== null && sent?.themeUpdatedAt === saved.updatedAt,
    slots: slots
      .map((s): ThemeSlotPreview => ({
        code: String(s.slot_code),
        titleId: s.title_id ? String(s.title_id) : null,
        // Binderlabs titel före automatens eget namn (samma regel som versionen till automaten).
        name:
          (s.title_name as string | null) ??
          (s.display_name as string | null) ??
          `Fack ${String(s.slot_code)}`,
        priceOre: s.price_ore === null || s.price_ore === undefined ? null : Number(s.price_ore),
        quantity: s.quantity === null || s.quantity === undefined ? null : Number(s.quantity),
        isPopular: s.is_popular === true,
        isNew: s.is_new === true,
        imageSrc: s.title_id ? (media.get(String(s.title_id)) ?? null) : null,
      }))
      .sort((a, b) => compareSlotCodes(a.code, b.code)),
    titles: titles.map((t) => ({ titleId: t.id, name: t.name, imageSrc: media.get(t.id) ?? null })),
    copyFrom,
    deviceSeenAt,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Spara
// ---------------------------------------------------------------------------

export const saveThemeSchema = z.object({
  machineId: z.string().uuid("Automaten saknas."),
  theme: z.unknown(),
  /** Automaten som temat kopierades från (bara för loggen). */
  copiedFrom: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string(),
});

/** Sparar automatens tema (utkastet; inget skickas till automaten). */
export async function saveKioskThemeFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<{ themeId: string; updatedAt: string; warnings: string[] }> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = saveThemeSchema.parse(raw);
  const key = `theme:${keyOf(input.idempotencyKey)}`;
  const theme = parseTheme(input.theme);
  const machine = await kioskMachineFor(viewer, input.machineId);
  const orgId = viewer.organization.id;
  const titleIds = packTitleIds(theme);
  const saved = await withUserDbFor(viewer.user, async (tx) => {
    if (titleIds.length > 0) {
      const found = await rows<{ id: string }>(
        tx,
        sql`select id::text as id from public.titles
            where organization_id = ${orgId}::uuid
              and id in (select jsonb_array_elements_text(${JSON.stringify(titleIds)}::jsonb)::uuid)`,
      );
      if (found.length !== titleIds.length)
        throw new KioskPanelError("Ett pack i bannrarna finns inte längre.");
    }
    let copied: string | null = null;
    if (input.copiedFrom) {
      const [m] = await rows<{ code: string }>(
        tx,
        sql`select code from public.machines
            where organization_id = ${orgId}::uuid and id = ${input.copiedFrom}::uuid`,
      );
      copied = m?.code ?? null;
    }
    const [row] = await rows<{ id: string; updated_at: unknown }>(
      tx,
      sql`insert into public.kiosk_themes (organization_id, machine_id, name, theme)
          values (${orgId}::uuid, ${machine.id}::uuid, ${`Tema ${machine.code}`.slice(0, 60)},
                  ${JSON.stringify(theme)}::jsonb)
          on conflict (organization_id, machine_id) where archived_at is null
          do update set theme = excluded.theme
          returning id::text as id, updated_at`,
    );
    if (!row) throw new KioskPanelError("Temat gick inte att spara.");
    return { id: row.id, updatedAt: iso(row.updated_at) ?? new Date().toISOString(), copied };
  });
  await logKioskAction(serviceDbOf(deps), {
    orgId,
    machineId: machine.id,
    actorId: viewer.user.userId,
    actorRole: role,
    kind: "theme",
    request: saved.copied ? { saved: true, copiedFrom: saved.copied } : { saved: true },
    idempotencyKey: key,
  });
  return { themeId: saved.id, updatedAt: saved.updatedAt, warnings: themeWarnings(theme) };
}

// ---------------------------------------------------------------------------
// Bilderna (våra egna packbilder)
// ---------------------------------------------------------------------------

export const uploadImageSchema = z.object({ titleId: z.string().uuid("Välj ett pack.") });

/** Laddar upp en bild till ett pack (titel). Ersätter titelns tidigare bild. */
export async function uploadKioskPackImageFor(
  viewer: Viewer,
  raw: unknown,
  image: Uint8Array | null,
  deps: { store?: FileStore; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<{ mediaId: string; imageSrc: string }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = uploadImageSchema.parse(raw);
  if (!image || image.byteLength === 0) throw new KioskPanelError("Välj en bild.");
  if (image.byteLength > CAMPAIGN_IMAGE_MAX_BYTES)
    throw new KioskPanelError("Bilden är för stor (högst 3 MB).");
  const type = sniffCampaignImage(image);
  if (!type) throw new KioskPanelError("Bilden måste vara PNG, JPG eller WebP.");
  const orgId = viewer.organization.id;
  const title = await withUserDbFor(viewer.user, async (tx) => {
    const [t] = await rows<{ id: string }>(
      tx,
      sql`select id::text as id from public.titles
          where organization_id = ${orgId}::uuid and id = ${input.titleId}::uuid and archived_at is null`,
    );
    return t ?? null;
  });
  if (!title) throw new KioskPanelError("Okänt pack.");
  const sha = createHash("sha256").update(image).digest("hex");
  const path = kioskMediaPath(orgId, sha, type);
  await (deps.store ?? kioskMediaStore(deps.env)).put(path, image, type);
  const mediaId = await withUserDbFor(viewer.user, async (tx) => {
    const [same] = await rows<{ id: string }>(
      tx,
      sql`select id::text as id from public.kiosk_media
          where organization_id = ${orgId}::uuid and title_id = ${title.id}::uuid
            and archived_at is null and sha256 = ${sha}`,
    );
    if (same) return same.id;
    await tx.execute(
      sql`update public.kiosk_media set archived_at = now()
          where organization_id = ${orgId}::uuid and title_id = ${title.id}::uuid and archived_at is null`,
    );
    const [row] = await rows<{ id: string }>(
      tx,
      sql`insert into public.kiosk_media (organization_id, title_id, content_type, byte_size, sha256, storage_path)
          values (${orgId}::uuid, ${title.id}::uuid, ${type}, ${image.byteLength}, ${sha}, ${path})
          returning id::text as id`,
    );
    if (!row) throw new KioskPanelError("Bilden gick inte att spara.");
    return row.id;
  });
  return { mediaId, imageSrc: kioskMediaPreviewPath(mediaId) };
}

/** Bilden för webbens bildväg: bara i användarens organisation (RLS), ägare, admin och läsare. */
export async function readKioskMediaFor(
  viewer: Viewer,
  mediaId: string,
  deps: { store?: FileStore; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<{ bytes: Uint8Array; type: CampaignImageType } | null> {
  const orgId = viewer.organization.id;
  await requireRoleFor(viewer.user, orgId, ECONOMY_ROLES);
  const [row] = await withUserDbFor(viewer.user, (tx) =>
    rows<{ storage_path: string; content_type: CampaignImageType }>(
      tx,
      sql`select storage_path, content_type from public.kiosk_media
          where organization_id = ${orgId}::uuid and id = ${mediaId}::uuid`,
    ),
  );
  if (!row) return null;
  let bytes: Uint8Array;
  try {
    bytes = await (deps.store ?? kioskMediaStore(deps.env)).get(row.storage_path);
  } catch {
    return null;
  }
  if (sniffCampaignImage(bytes) !== row.content_type) return null;
  return { bytes, type: row.content_type };
}

// ---------------------------------------------------------------------------
// Skicka till automaten
// ---------------------------------------------------------------------------

/** Förhandsvisningen: automatens sparade tema plus resten av utkastet (samma som Styrning). */
export async function previewThemePublishFor(
  viewer: Viewer,
  machineIdRaw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<KioskPublishPreview> {
  return previewPublishFor(viewer, machineIdRaw, deps, { savedTheme: true });
}

/** Pekar styrningen på automatens tema och skickar en ny version (reason 'theme'). */
export async function publishThemeFor(
  viewer: Viewer,
  machineIdRaw: unknown,
  confirm: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<{ revision: number; replayed: boolean; message: string }> {
  return publishFor(viewer, machineIdRaw, confirm, deps, {
    reason: "theme",
    async before(machine) {
      const orgId = viewer.organization.id;
      await withUserDbFor(viewer.user, async (tx) => {
        const [t] = await rows<{ id: string }>(
          tx,
          sql`select id::text as id from public.kiosk_themes
              where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
                and archived_at is null`,
        );
        if (!t) throw new KioskPanelError("Spara temat först.");
        await tx.execute(
          sql`insert into public.kiosk_machine_controls (organization_id, machine_id, theme_id)
              values (${orgId}::uuid, ${machine.id}::uuid, ${t.id}::uuid)
              on conflict (organization_id, machine_id) do update set theme_id = excluded.theme_id
              where kiosk_machine_controls.theme_id is distinct from excluded.theme_id`,
        );
      });
    },
  });
}
