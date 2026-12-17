/**
 * Styrning → Fack: utkastet för automatens fack (titel, namn, pris, kapacitet, dold) och nya
 * eller arkiverade fack. Bara ägare och admin, skrivs som användaren med RLS (kiosk_slots,
 * kiosk_slot_prices). Utkastet når automaten först när någon trycker "Skicka till automaten"
 * (./publish.ts publishFor). Antalet i facket skrivs aldrig härifrån (BL142).
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  kioskMachineFor,
  requireKioskRole,
  rowsOf,
} from "./panel-common";

/** Samma tak som automatens PlanogramLoader.MAX_PRICE_ORE. */
export const MAX_PRICE_ORE = 9_999_900;

const slotDraft = z.object({
  slotId: z.string().uuid(),
  titleId: z.string().uuid().nullable(),
  displayName: z.string().trim().max(80, "Namnet får vara högst 80 tecken.").nullable().optional(),
  /** Utelämnat = priset ändras inte. 0 = inte till salu. */
  priceOre: z
    .number()
    .int("Priset ska vara i hela öre.")
    .min(0, "Priset kan inte vara negativt.")
    .max(MAX_PRICE_ORE, "Priset får vara högst 99 999 kr.")
    .optional(),
  capacity: z
    .number()
    .int()
    .min(1, "Kapaciteten är minst 1.")
    .max(999, "Högst 999 pack.")
    .nullable(),
  hidden: z.boolean(),
});

export const saveKioskSlotsSchema = z.object({
  machineId: z.string().uuid(),
  rows: z.array(slotDraft).min(1, "Inget att spara.").max(200),
});

export const addKioskSlotSchema = z.object({
  machineId: z.string().uuid(),
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][0-9]{1,2}$/, "Facket skrivs som en bokstav och en siffra, t.ex. A1."),
  motorAddr: z.number().int().min(0).max(255, "Motoradressen är 0–255."),
  motorSlot: z.number().int().min(0).max(255, "Motorplatsen är 0–255."),
});

export const archiveKioskSlotSchema = z.object({
  machineId: z.string().uuid(),
  slotId: z.string().uuid(),
});

function isUniqueViolation(error: unknown): boolean {
  let e: unknown = error;
  for (let i = 0; i < 4 && e && typeof e === "object"; i += 1) {
    if ((e as { code?: unknown }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Sparar utkastet för facken. Svarar antalet fack. */
export async function saveKioskSlotsFor(viewer: Viewer, raw: unknown): Promise<{ saved: number }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = saveKioskSlotsSchema.parse(raw);
  const orgId = viewer.organization.id;
  const machine = await kioskMachineFor(viewer, input.machineId);
  const titleIds = [...new Set(input.rows.map((r) => r.titleId).filter((t): t is string => !!t))];
  return withUserDbFor(viewer.user, async (tx) => {
    if (titleIds.length > 0) {
      const found = await rowsOf<{ id: string }>(
        tx,
        sql`select id::text as id from public.titles
            where organization_id = ${orgId}::uuid and archived_at is null and merged_into_id is null
              and id in (select jsonb_array_elements_text(${JSON.stringify(titleIds)}::jsonb)::uuid)`,
      );
      if (found.length !== titleIds.length)
        throw new KioskPanelError("En titel finns inte längre.");
    }
    let saved = 0;
    for (const r of input.rows) {
      const updated = await rowsOf<{ id: string }>(
        tx,
        sql`update public.kiosk_slots
            set title_id = ${r.titleId}::uuid,
                display_name = ${r.displayName === undefined ? sql`display_name` : r.displayName?.trim() || null},
                capacity = ${r.capacity}::int, hidden = ${r.hidden}
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and id = ${r.slotId}::uuid and archived_at is null
            returning id::text as id`,
      );
      if (updated.length === 0)
        throw new KioskPanelError("Ett fack finns inte längre. Ladda om sidan.");
      if (r.priceOre !== undefined) {
        await tx.execute(
          sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore)
              values (${orgId}::uuid, ${machine.id}::uuid, ${r.slotId}::uuid, ${r.priceOre}::bigint)
              on conflict (organization_id, slot_id) do update set price_ore = excluded.price_ore
              where kiosk_slot_prices.price_ore is distinct from excluded.price_ore`,
        );
      }
      saved += 1;
    }
    return { saved };
  });
}

/** Ett nytt fack (kod och motor). Svarar fackets id. */
export async function addKioskSlotFor(viewer: Viewer, raw: unknown): Promise<{ slotId: string }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = addKioskSlotSchema.parse(raw);
  const orgId = viewer.organization.id;
  const machine = await kioskMachineFor(viewer, input.machineId);
  try {
    return await withUserDbFor(viewer.user, async (tx) => {
      const [row] = await rowsOf<{ id: string }>(
        tx,
        sql`insert into public.kiosk_slots (organization_id, machine_id, slot_code, motor_addr, motor_slot)
            values (${orgId}::uuid, ${machine.id}::uuid, ${input.code}, ${input.motorAddr}, ${input.motorSlot})
            returning id::text as id`,
      );
      if (!row) throw new KioskPanelError("Facket gick inte att lägga till.");
      return { slotId: row.id };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new KioskPanelError(
        `Fack ${input.code} eller motorn ${input.motorAddr}/${input.motorSlot} finns redan.`,
      );
    }
    throw error;
  }
}

/** Arkiverar ett fack (raderas aldrig; koden kan användas igen). */
export async function archiveKioskSlotFor(viewer: Viewer, raw: unknown): Promise<void> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = archiveKioskSlotSchema.parse(raw);
  const machine = await kioskMachineFor(viewer, input.machineId);
  const done = await withUserDbFor(viewer.user, async (tx) =>
    rowsOf<{ id: string }>(
      tx,
      sql`update public.kiosk_slots set archived_at = now()
          where organization_id = ${viewer.organization.id}::uuid and machine_id = ${machine.id}::uuid
            and id = ${input.slotId}::uuid and archived_at is null
          returning id::text as id`,
    ),
  );
  if (done.length === 0) throw new KioskPanelError("Facket finns inte längre.");
}
