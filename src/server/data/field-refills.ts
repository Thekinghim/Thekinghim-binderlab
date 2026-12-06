/**
 * Påfyllningar från fältet (kön i webbläsaren), bundet till en given användare: testbart
 * utan Next (test/db/fyll-pa.test.ts). Server action syncRefills i
 * src/app/(app)/drift/actions.ts är ett tunt omslag kring den här.
 *
 * Varje påfyllning sparas i en egen transaktion via register_refill_once: samma klient-id
 * igen ger "duplicate" och inget nytt. Packen dras ur valt lager (fromLocationId), annars
 * automatens "Fylls på från", annars standardlagret. Ett avvisat inskick (t.ex. för lite i vårt lager)
 * kommer tillbaka med ett svenskt felmeddelande. Rollen kontrolleras mot databasen här och
 * i funktionen (ägare, admin, påfyllare); allt skrivs som användaren med RLS.
 */

import { closedMonthMessage } from "@/server/periods/model";
import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { requireRoleFor, withUserDbFor, type SessionUser } from "@/server/access";
import { safeErrorForLog } from "@/server/errors";
import type { Viewer } from "@/server/data/core/loaders";

/** Rollerna som registrerar påfyllningar (samma som register_refill). */
export const FIELD_REFILL_ROLES = ["owner", "admin", "refiller"] as const;

const uuid = z.string().uuid();

const refillItem = z.object({
  clientId: uuid,
  machineId: uuid,
  titleId: uuid,
  quantity: z.number().int().min(1).max(10000),
  fromWarehouse: z.boolean(),
  /** Lagret packen togs från. Utelämnat = automatens "Fylls på från", annars standardlagret. */
  fromLocationId: uuid.optional(),
  occurredAt: z.string().datetime({ offset: true }),
  note: z.string().max(500).optional(),
});

export interface RefillSyncResult {
  readonly clientId: string;
  /**
   * "retry": ett tillfälligt fel (tidsgräns, bruten anslutning). Inget sparades; påfyllningen
   * ligger kvar i kön och skickas igen. "rejected": databasen sa nej (för lite i lagret,
   * stängd månad, behörighet): ett nytt försök ger samma svar.
   */
  readonly status: "saved" | "duplicate" | "rejected" | "retry";
  readonly error?: string;
}

/** Texten för ett tillfälligt fel (påfyllningen ligger kvar och skickas igen). */
export const RETRY_MESSAGE = "Kunde inte sparas just nu. Appen försöker igen själv.";

/**
 * Tillfälligt fel: ingen felkod från databasen (tidsgräns i poolen, bruten anslutning), eller
 * en kod för anslutning (08), resurser (53), avbrott och tidsgräns (57) eller en krock mellan
 * transaktioner (40). Allt annat från databasen är ett svar som inte ändras av ett nytt försök.
 */
export function isTransientDbError(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return true;
  return /^(08|53|57|40)/.test(code);
}

function pgMessage(error: unknown): string | null {
  const e = error as {
    code?: string;
    message?: string;
    cause?: { code?: string; message?: string };
  };
  const code = e?.code ?? e?.cause?.code;
  const message = e?.cause?.message ?? e?.message;
  if (code === "BL004") return message ? closedMonthMessage(message) : null;
  if (code === "22023" || code === "42501" || code === "BL020") {
    return message ?? null;
  }
  return null;
}

/** Sparar köade påfyllningar. `ok: false` bara när listan i sig är ogiltig. */
export async function syncRefillsFor(
  viewer: Viewer,
  items: unknown,
): Promise<{ ok: boolean; results: RefillSyncResult[]; savedMachineIds: string[] }> {
  await requireRoleFor(viewer.user, viewer.organization.id, FIELD_REFILL_ROLES);
  return saveRefillItems(viewer.user, viewer.organization.id, items);
}

/**
 * Sparar påfyllningarna som användaren, en i taget via register_refill_once. Rollen och
 * automaten kontrolleras i databasen (appens roller, eller butikspåfyllaren för sina
 * automater). Används av syncRefillsFor och av butikens Fyll på (/pafyll).
 */
export async function saveRefillItems(
  user: SessionUser,
  orgId: string,
  items: unknown,
): Promise<{ ok: boolean; results: RefillSyncResult[]; savedMachineIds: string[] }> {
  const list = z.array(z.unknown()).max(200).safeParse(items);
  if (!list.success) return { ok: false, results: [], savedMachineIds: [] };
  const results: RefillSyncResult[] = [];
  const savedMachines = new Set<string>();
  for (const raw of list.data) {
    const parsed = refillItem.safeParse(raw);
    const clientId =
      typeof raw === "object" && raw !== null && "clientId" in raw
        ? String((raw as { clientId: unknown }).clientId)
        : "";
    if (!parsed.success) {
      results.push({ clientId, status: "rejected", error: "Påfyllningen saknar uppgifter." });
      continue;
    }
    const it = parsed.data;
    try {
      const rows = await withUserDbFor(user, (tx) =>
        tx.execute(sql`select stock_event_id, duplicate from public.register_refill_once(
          ${orgId}::uuid, ${it.clientId}::uuid, ${it.machineId}::uuid, ${it.titleId}::uuid,
          ${it.quantity}::integer, ${it.fromWarehouse}::boolean, ${it.occurredAt}::timestamptz,
          ${it.note ?? null}::text, ${it.fromWarehouse ? (it.fromLocationId ?? null) : null}::uuid)`),
      );
      const row = Array.from(rows)[0] as { duplicate?: boolean } | undefined;
      results.push({ clientId: it.clientId, status: row?.duplicate ? "duplicate" : "saved" });
      if (!row?.duplicate) savedMachines.add(it.machineId);
    } catch (error) {
      const known = pgMessage(error);
      if (known === null && isTransientDbError(error)) {
        console.error("[påfyllning] tillfälligt fel, försöks igen:", safeErrorForLog(error));
        results.push({ clientId: it.clientId, status: "retry", error: RETRY_MESSAGE });
        continue;
      }
      results.push({
        clientId: it.clientId,
        status: "rejected",
        error: known ?? "Påfyllningen kunde inte sparas. Säg till ägaren.",
      });
    }
  }
  return { ok: true, results, savedMachineIds: [...savedMachines] };
}

/**
 * Ångra efter Klar i Fyll på: motbokar påfyllningarna (klient-id) som användaren själv
 * sparat de senaste 30 minuterna (public.undo_field_refills). Svarar med antal ångrade pack,
 * eller ett svenskt fel ("För sent att ångra …").
 */
export async function undoRefillsFor(
  viewer: Viewer,
  clientIds: unknown,
): Promise<{ ok: true; packs: number } | { ok: false; error: string }> {
  await requireRoleFor(viewer.user, viewer.organization.id, FIELD_REFILL_ROLES);
  return undoRefillItems(viewer.user, viewer.organization.id, clientIds);
}

/** Ångra som användaren (databasen kontrollerar roll, ägare av inskicket och automat). */
export async function undoRefillItems(
  user: SessionUser,
  orgId: string,
  clientIds: unknown,
): Promise<{ ok: true; packs: number } | { ok: false; error: string }> {
  const ids = z.array(uuid).min(1).max(200).safeParse(clientIds);
  if (!ids.success) return { ok: false, error: "Inget att ångra." };
  try {
    const rows = await withUserDbFor(user, (tx) =>
      tx.execute(
        sql`select public.undo_field_refills(${orgId}::uuid, ${`{${ids.data.join(",")}}`}::uuid[]) as packs`,
      ),
    );
    const row = Array.from(rows)[0] as { packs?: number | string } | undefined;
    return { ok: true, packs: Number(row?.packs ?? 0) };
  } catch (error) {
    return { ok: false, error: pgMessage(error) ?? "Kunde inte ångra. Försök igen." };
  }
}
