/**
 * Prisvakten för Egen app: "OK, avsiktligt" för ett fack (public.kiosk_price_acks). Ägare och
 * admin; raden sparas som användaren (RLS). Titeln och priset måste vara samma som i utkastet
 * just nu, så att ingen godkänner ett pris som hunnit ändras. Larmet stängs direkt.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { resolveSystemAlert } from "@/server/monitoring/system-alerts";

import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  kioskMachineFor,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { kioskPriceGuardKey } from "./price-guard";

export const kioskPriceAckSchema = z.object({
  machineId: z.string().uuid(),
  slotCode: z.string().regex(/^[A-Z][0-9]{1,2}$/, "Ogiltigt fack."),
  titleId: z.string().uuid(),
  priceOre: z.number().int().min(0).max(9_999_900),
  note: z.string().trim().max(300, "Högst 300 tecken.").nullable().optional(),
});

export async function acceptKioskPriceFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<void> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const a = kioskPriceAckSchema.parse(raw);
  const machine = await kioskMachineFor(viewer, a.machineId);
  const org = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    const [slot] = await rowsOf<{ title_id: string | null; price_ore: unknown }>(
      tx,
      sql`select s.title_id::text as title_id, p.price_ore
          from public.kiosk_slots s
          left join public.kiosk_slot_prices p on p.organization_id = s.organization_id and p.slot_id = s.id
          where s.organization_id = ${org}::uuid and s.machine_id = ${machine.id}::uuid
            and s.slot_code = ${a.slotCode} and s.archived_at is null`,
    );
    if (!slot) throw new KioskPanelError(`Fack ${a.slotCode} finns inte i automaten.`);
    const price =
      slot.price_ore === null || slot.price_ore === undefined ? null : Number(slot.price_ore);
    if (slot.title_id !== a.titleId || price !== a.priceOre) {
      throw new KioskPanelError(
        "Titeln eller priset i facket har ändrats. Ladda om och försök igen.",
      );
    }
    await tx.execute(
      sql`insert into public.kiosk_price_acks (organization_id, machine_id, slot_code, title_id, price_ore, note)
          values (${org}::uuid, ${machine.id}::uuid, ${a.slotCode}, ${a.titleId}::uuid,
                  ${a.priceOre}::bigint, ${a.note?.trim() || null})
          on conflict (organization_id, machine_id, slot_code) do update
            set title_id = excluded.title_id, price_ore = excluded.price_ore, note = excluded.note`,
    );
  });
  await resolveSystemAlert(
    serviceDbOf(deps),
    org,
    kioskPriceGuardKey(machine.id, a.slotCode),
    deps.now ?? new Date(),
  );
}
