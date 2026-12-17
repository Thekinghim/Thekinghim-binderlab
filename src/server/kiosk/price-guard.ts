/**
 * Prisvakten för automater med Egen app (reglerna i src/domain/price-guard.ts, med fackkoden
 * som nyckel och titeln som vara).
 *
 * Utkastet (kiosk_slots + kiosk_slot_prices) jämförs med titelns inköpspris i dag
 * (purchase_price_periods) och titelns vanliga pris i organisationens andra automater
 * (machine_sale_prices). Förhandsvisningen före "Skicka till automaten" visar varningarna
 * (bara för ägare och admin); efter en publicering blir de larm (public.alerts, typen
 * price_guard, nyckeln 'price_guard:<automat>:<fack>') för ägare och admin, utan belopp i
 * rubrik och text. "OK, avsiktligt" sparas i kiosk_price_acks (./price-ack.ts).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { guardFlags, type GuardAck, type GuardFlag, type GuardSlot } from "@/domain/price-guard";
import { formatSek } from "@/lib/format";
import { raiseAndNotify, safely } from "@/server/monitoring/failures";

type Row = Record<string, unknown>;
type Executor = Db | Tx;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export const KIOSK_PRICE_GUARD_RULE =
  "Prisvakten: priset i ett fack i automaten avviker. Stängs när priset eller titeln ändras, eller när ägaren trycker OK, avsiktligt.";

export function kioskPriceGuardKey(machineId: string, slotCode: string): string {
  return `price_guard:${machineId}:${slotCode}`;
}

export interface KioskPriceGuard {
  readonly flags: readonly GuardFlag[];
  readonly acks: ReadonlyMap<string, GuardAck>;
}

/** Facken i utkastet som avviker. Systemroll eller ägare/admin (RLS). */
export async function loadKioskPriceGuard(
  db: Executor,
  org: string,
  machineId: string,
  at: Date,
): Promise<KioskPriceGuard> {
  const rows = await q<{
    code: string;
    title_id: string | null;
    price_ore: unknown;
    hidden: boolean;
  }>(
    db,
    sql`select s.slot_code as code, s.title_id::text as title_id, p.price_ore, s.hidden
        from public.kiosk_slots s
        left join public.kiosk_slot_prices p on p.organization_id = s.organization_id and p.slot_id = s.id
        where s.organization_id = ${org}::uuid and s.machine_id = ${machineId}::uuid
          and s.archived_at is null`,
  );
  const slots: GuardSlot[] = rows.map((r) => ({
    slotKey: r.code,
    productKey: r.title_id,
    titleId: r.title_id,
    // 0 = inte till salu: granskas inte.
    priceOre:
      r.price_ore === null || r.price_ore === undefined || Number(r.price_ore) === 0
        ? null
        : Number(r.price_ore),
    hidden: r.hidden === true,
  }));
  const titleIds = [...new Set(slots.map((s) => s.titleId).filter((t): t is string => !!t))];
  const titlesJson = JSON.stringify(titleIds);
  const costs = titleIds.length
    ? await q<{ title_id: string; unit_cost_ore: unknown }>(
        db,
        sql`select p.title_id::text as title_id, p.unit_cost_ore
            from public.purchase_price_periods p
            join public.organizations o on o.id = p.organization_id
            where p.organization_id = ${org}::uuid
              and p.title_id in (select (e #>> '{}')::uuid from jsonb_array_elements(${titlesJson}::jsonb) e)
              and p.valid_from <= (${at.toISOString()}::timestamptz at time zone o.timezone)::date
              and (p.valid_to is null
                   or p.valid_to >= (${at.toISOString()}::timestamptz at time zone o.timezone)::date)`,
      )
    : [];
  const others = titleIds.length
    ? await q<{ title_id: string; price_ore: unknown }>(
        db,
        sql`select s.title_id::text as title_id, s.price_ore
            from public.machine_sale_prices s
            join public.machines m on m.organization_id = s.organization_id and m.id = s.machine_id
            where s.organization_id = ${org}::uuid and s.machine_id <> ${machineId}::uuid
              and m.archived_at is null
              and s.title_id in (select (e #>> '{}')::uuid from jsonb_array_elements(${titlesJson}::jsonb) e)`,
      )
    : [];
  const ackRows = await q<{ slot_code: string; title_id: string; price_ore: unknown }>(
    db,
    sql`select slot_code, title_id::text as title_id, price_ore from public.kiosk_price_acks
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  const unitCost = new Map(costs.map((c) => [c.title_id, Number(c.unit_cost_ore)]));
  const otherPrices = new Map<string, number[]>();
  for (const o of others) {
    otherPrices.set(o.title_id, [...(otherPrices.get(o.title_id) ?? []), Number(o.price_ore)]);
  }
  const acks = new Map<string, GuardAck>(
    ackRows.map((a) => [
      a.slot_code,
      { slotKey: a.slot_code, productKey: a.title_id, priceOre: Number(a.price_ore) },
    ]),
  );
  return { flags: guardFlags(slots, unitCost, otherPrices, acks), acks };
}

/** Varningen i förhandsvisningen (ägare och admin; har belopp). */
export function kioskPriceWarning(f: GuardFlag): string {
  if (f.rule === "under_inkop") {
    return `${f.slotKey}: ${formatSek(f.priceOre / 100)} är under inköpspriset${
      f.unitCostOre !== null ? ` (${formatSek(f.unitCostOre / 100)})` : ""
    }.`;
  }
  return `${f.slotKey}: ${formatSek(f.priceOre / 100)} är högst hälften av det vanliga priset${
    f.refPriceOre !== null ? ` (${formatSek(f.refPriceOre / 100)})` : ""
  }.`;
}

/**
 * Efter en publicering: larm för facken som avviker, och de som inte längre gör det stängs.
 * Systemroll. Kastar aldrig.
 */
export async function syncKioskPriceAlerts(
  db: Db,
  input: { org: string; machineId: string; code: string; now?: Date },
): Promise<{ flagged: number }> {
  const now = input.now ?? new Date();
  return safely(
    "prisvakten för Egen app",
    async () => {
      const { flags } = await loadKioskPriceGuard(db, input.org, input.machineId, now);
      const keep = new Set<string>();
      for (const f of flags) {
        const key = kioskPriceGuardKey(input.machineId, f.slotKey);
        keep.add(key);
        await raiseAndNotify(
          db,
          {
            organizationId: input.org,
            kind: "price_guard",
            key,
            severity: f.severity,
            title: `Fack ${f.slotKey} i ${input.code}: priset avviker – kontrollera`,
            detail:
              "Priset i automaten avviker. Kontrollera facket under Styrning: ändra priset där eller tryck OK, avsiktligt.",
            rule: KIOSK_PRICE_GUARD_RULE,
            link: `/automater/${encodeURIComponent(input.code.toLowerCase())}/styrning#fack-${f.slotKey}`,
            now,
          },
          { roles: ["owner", "admin"] },
        );
      }
      await db.execute(sql`
        update public.alerts
        set status = 'closed', closed_at = ${now.toISOString()}::timestamptz
        where organization_id = ${input.org}::uuid
          and kind = 'price_guard' and alert_group = 'system' and status = 'open'
          and incident_key like ${`price_guard:${input.machineId}:%`}
          and not (incident_key = any (${`{${[...keep].map((k) => `"${k}"`).join(",")}}`}::text[]))`);
      return { flagged: flags.length };
    },
    { flagged: 0 },
  );
}
