/**
 * Prisvakten: "OK, avsiktligt" för ett Vndy-fack (public.vndy_price_acks, ./price-guard.ts).
 *
 * Ägaren eller admin godkänner priset i ett fack för en viss vara och ett visst pris. Raden
 * sparas som användaren (RLS: bara ägare och admin), och facket larmar inte så länge varan
 * och priset är samma. Larmet stängs direkt (systemrollen). Byts varan eller priset i Vndy
 * larmar vakten igen vid nästa läsning. Inget skrivs till Vndy.
 *
 * Varan och priset som skickas med måste vara samma som i senaste läsningen, så att ingen
 * godkänner ett pris som har hunnit ändras sedan sidan visades.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { resolveSystemAlert } from "@/server/monitoring/system-alerts";

import { priceGuardKey } from "./price-guard-model";
import { query } from "./source";

export class PriceAckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PriceAckError";
  }
}

export interface PriceAckInput {
  readonly machineId: string;
  readonly slotNo: number;
  readonly productId: string;
  readonly priceOre: number;
  readonly note: string | null;
}

/** Kontrollerar indata. */
export function cleanPriceAck(input: unknown): PriceAckInput {
  const o = (input ?? {}) as Record<string, unknown>;
  const machineId = typeof o.machineId === "string" ? o.machineId : "";
  if (!/^[0-9a-f-]{36}$/i.test(machineId)) throw new PriceAckError("Automaten saknas.");
  const slotNo = o.slotNo;
  if (typeof slotNo !== "number" || !Number.isInteger(slotNo) || slotNo < 0 || slotNo > 10000) {
    throw new PriceAckError("Ogiltigt facknummer.");
  }
  const productId = typeof o.productId === "string" ? o.productId.trim() : "";
  if (productId === "" || productId.length > 120) throw new PriceAckError("Varan saknas.");
  const priceOre = o.priceOre;
  if (
    typeof priceOre !== "number" ||
    !Number.isSafeInteger(priceOre) ||
    priceOre < 0 ||
    priceOre > 100_000_000
  ) {
    throw new PriceAckError("Ogiltigt pris.");
  }
  const rawNote = typeof o.note === "string" ? o.note.trim() : "";
  if (rawNote.length > 300) throw new PriceAckError("Anteckningen får vara högst 300 tecken.");
  return { machineId, slotNo, productId, priceOre, note: rawNote === "" ? null : rawNote };
}

/** Godkänner priset i facket ("OK, avsiktligt") och stänger larmet. Ägare och admin. */
export async function acceptVndyLanePriceFor(
  viewer: Viewer,
  input: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const a = cleanPriceAck(input);
  const org = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    const [lane] = await query<{ product_id: string | null; price_ore: unknown }>(
      tx,
      sql`select l.product_id, l.price_ore
          from public.vndy_lanes l
          join public.source_machines sm
            on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
          where l.organization_id = ${org}::uuid and sm.machine_id = ${a.machineId}::uuid
            and l.slot_no = ${a.slotNo}
          limit 1`,
    );
    if (!lane) throw new PriceAckError(`Fack ${a.slotNo} finns inte i automaten.`);
    const price =
      lane.price_ore === null || lane.price_ore === undefined ? null : Number(lane.price_ore);
    if (lane.product_id !== a.productId || price !== a.priceOre) {
      throw new PriceAckError(
        "Varan eller priset i facket har ändrats sedan sidan visades. Ladda om och försök igen.",
      );
    }
    await tx.execute(
      sql`insert into public.vndy_price_acks
            (organization_id, machine_id, slot_no, product_id, price_ore, note)
          values (${org}::uuid, ${a.machineId}::uuid, ${a.slotNo}, ${a.productId},
                  ${a.priceOre}::bigint, ${a.note}::text)
          on conflict (organization_id, machine_id, slot_no) do update
            set product_id = excluded.product_id, price_ore = excluded.price_ore,
                note = excluded.note`,
    );
  });
  await resolveSystemAlert(
    deps.serviceDb ?? getServiceDb(),
    org,
    priceGuardKey(a.machineId, a.slotNo),
    deps.now ?? new Date(),
  );
}
