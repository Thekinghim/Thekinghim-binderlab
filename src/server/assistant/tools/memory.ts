/**
 * Organisationens minne (tabellen assistant_memories, 20270102000100_assistent_v2.sql):
 * bestående fakta som ägaren berättar ("kontot utan namn är <namn>", "vi kör alltid 50/50
 * med nya butiker"). Läggs i systemprompten när ett samtal börjar. Bara ägare och admin,
 * aldrig i en demo. Ett rättat inköpspris sparas inte här: det föreslås som åtgärden
 * inkopspris, eftersom inköpspriserna i appen är sanningen.
 */

import "server-only";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { assistantMemories, type AssistantMemoryKind } from "@/db/schema";
import { isUuid, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

import { defineTool, ToolInputError, type ToolContext } from "./common";

/** Högst så många minnen (och tecken) i systemprompten, nyast först. */
export const MEMORY_PROMPT_LIMIT = 50;
export const MEMORY_PROMPT_CHARS = 4000;

export interface MemoryRecord {
  readonly id: string;
  readonly text: string;
  readonly kind: AssistantMemoryKind;
  readonly createdAt: string;
}

/** Minnet för organisationen (ägare och admin; andra får en tom lista av RLS). */
export async function loadMemoriesFor(
  viewer: Viewer,
  limit = MEMORY_PROMPT_LIMIT,
): Promise<MemoryRecord[]> {
  const rows = await withUserDbFor(viewer.user, (tx) =>
    tx
      .select()
      .from(assistantMemories)
      .where(
        and(
          eq(assistantMemories.organizationId, viewer.organization.id),
          isNull(assistantMemories.archivedAt),
        ),
      )
      .orderBy(desc(assistantMemories.createdAt))
      .limit(limit),
  );
  return rows.map((r) => ({
    id: r.id,
    text: r.text,
    kind: r.kind,
    createdAt: r.createdAt.toISOString(),
  }));
}

/** Minnet som text till systemprompten (högst MEMORY_PROMPT_CHARS tecken), eller "". */
export function memoryPromptText(memories: readonly MemoryRecord[]): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of memories) {
    const line = `- [${m.kind}] ${m.text.replace(/\s+/g, " ").trim()} (id ${m.id.slice(0, 8)})`;
    if (used + line.length > MEMORY_PROMPT_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length > 0 ? lines.join("\n") : "";
}

/** Sparar ett minne (ägare och admin under RLS). Ersätter ett äldre om `replaces` anges. */
export async function saveMemoryFor(
  viewer: Viewer,
  input: {
    text: string;
    kind: AssistantMemoryKind;
    replaces?: string | null;
    sourceLogId?: string | null;
  },
): Promise<MemoryRecord> {
  const orgId = viewer.organization.id;
  return withUserDbFor(viewer.user, async (tx) => {
    const prefix = (input.replaces ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^0-9a-f-]/g, "");
    if (prefix.length >= 8) {
      await tx.execute(sql`
        update public.assistant_memories set archived_at = now()
        where organization_id = ${orgId}::uuid and archived_at is null
          and id::text like ${`${prefix}%`}`);
    }
    const [row] = await tx
      .insert(assistantMemories)
      .values({
        organizationId: orgId,
        text: input.text.trim(),
        kind: input.kind,
        sourceLogId: input.sourceLogId && isUuid(input.sourceLogId) ? input.sourceLogId : null,
      })
      .returning();
    return {
      id: row!.id,
      text: row!.text,
      kind: row!.kind,
      createdAt: row!.createdAt.toISOString(),
    };
  });
}

/** Glömmer ett minne (arkiverar). Id:t får vara de första 8 tecknen. */
export async function forgetMemoryFor(viewer: Viewer, id: string): Promise<boolean> {
  const prefix = id
    .trim()
    .toLowerCase()
    .replace(/[^0-9a-f-]/g, "");
  if (prefix.length < 8) return false;
  const rows = await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        update public.assistant_memories set archived_at = now()
        where organization_id = ${viewer.organization.id}::uuid and archived_at is null
          and id::text like ${`${prefix}%`}
        returning id`),
    ),
  );
  return rows.length > 0;
}

/** Ändrar texten i ett minne (Inställningar → Assistentens minne). */
export async function updateMemoryFor(viewer: Viewer, id: string, text: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const clean = text.trim();
  if (clean.length < 2 || clean.length > 300) return false;
  const rows = await withUserDbFor(viewer.user, (tx) =>
    tx
      .update(assistantMemories)
      .set({ text: clean })
      .where(
        and(
          eq(assistantMemories.organizationId, viewer.organization.id),
          eq(assistantMemories.id, id),
          isNull(assistantMemories.archivedAt),
        ),
      )
      .returning({ id: assistantMemories.id }),
  );
  return rows.length > 0;
}

const KINDS = ["namn", "kostnad", "preferens", "fakta"] as const;

const saveInput = z
  .object({
    text: z
      .string()
      .min(2)
      .max(300)
      .describe(
        "Faktat som en kort mening, med användarens egna ord: 'Kontot utan namn är <namn>'.",
      ),
    typ: z
      .enum(KINDS)
      .describe(
        "namn (vem är vem), kostnad (kostnader utanför inköpspriserna), preferens (hur ägaren vill ha svaren eller jobba), fakta (annat bestående).",
      ),
    ersatter: z
      .string()
      .min(8)
      .max(36)
      .optional()
      .describe("Id (minst 8 tecken) för ett äldre minne som det här ersätter."),
  })
  .strict();

export const saveMemoryTool = defineTool({
  name: "spara_minne",
  title: "Spara i minnet",
  label: () => "Sparar i minnet",
  description:
    "Sparar ett bestående faktum som användaren själv berättat, så att du minns det i kommande samtal: vem ett konto eller namn är, en kostnad utanför inköpspriserna, hur ägaren vill ha svaren. Spara inte hypoteser, enstaka tal, siffror ur verktygen eller sådant som redan finns i appen. Ett rättat inköpspris ska INTE sparas här: föreslå åtgärden inkopspris med foresla_atgard. Sparas direkt; användaren ser 'Sparat i minnet · Ångra'.",
  roles: ["owner", "admin"],
  available: (ctx) => ctx.demo !== true,
  input: saveInput,
  async run(ctx: ToolContext, input) {
    const saved = await saveMemoryFor(ctx.viewer, {
      text: input.text,
      kind: input.typ,
      replaces: input.ersatter ?? null,
    });
    return {
      summary: `Sparat i minnet: ${saved.text}`,
      data: { id: saved.id.slice(0, 8), text: saved.text, typ: saved.kind },
      figures: [],
      links: [],
      memory: { id: saved.id, text: saved.text, kind: saved.kind },
    };
  },
});

const forgetInput = z
  .object({ id: z.string().min(8).max(36).describe("Minnets id (minst de första 8 tecknen).") })
  .strict();

export const forgetMemoryTool = defineTool({
  name: "glom_minne",
  title: "Glöm",
  label: () => "Glömmer",
  description:
    "Tar bort ett minne när användaren säger att det är fel eller inte gäller längre. Ange id från minneslistan i systemprompten.",
  roles: ["owner", "admin"],
  available: (ctx) => ctx.demo !== true,
  input: forgetInput,
  async run(ctx: ToolContext, input) {
    const ok = await forgetMemoryFor(ctx.viewer, input.id);
    if (!ok) throw new ToolInputError("Hittar inget sådant minne.");
    return { summary: "Minnet är borttaget.", data: { id: input.id }, figures: [], links: [] };
  },
});
