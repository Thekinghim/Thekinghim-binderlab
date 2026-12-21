/**
 * Vndys försäljningsrapport per automat och dag i public.vndy_daily_totals
 * (20270119000000_vndy_dagssummor.sql). Butiksrapporten och avräkningen räknar butikens
 * ersättning på det som levererades (src/reports/undelivered.ts): ett köp med status
 * NEEDS_REFUND blir order för hela köpet, men Vndy säger inte per köp vad som kom ut, bara per
 * dag i rapporten.
 *
 * Läses efter köpen för varje kopplad automat (GET /reports/sales?from&to&machineIds), de
 * senaste VNDY_SALES_REPORT_DAYS dagarna och första gången från automatens första köp. Varje
 * dag i svaret sparas, också dagar utan försäljning (0 kr levererat är en uppgift). Högst en
 * gång per VNDY_SALES_REPORT_EVERY_S och automat (utom "Hämta nu"). Bara GET.
 *
 * Ett svar som gäller andra automater än den som frågades (filtret ignorerat) sparas aldrig:
 * då vore summan alla automaters.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";

import { VndyError, type VndyApi } from "./client";
import type { VndySourceMachine } from "./import";
import {
  loadVndySource,
  query,
  vndyMachineState,
  writeVndyMachineState,
  type VndySourceRow,
} from "./source";

/** Så många dagar bakåt (med i dag) läses varje gång. */
export const VNDY_SALES_REPORT_DAYS = 45;
/** Rapporten läses om högst så här ofta per automat (sekunder). */
export const VNDY_SALES_REPORT_EVERY_S = 15 * 60;

/** Dagen i Europe/Stockholm. */
export function stockholmDay(at: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export interface VndySalesReportResult {
  /** Falskt när rapporten inte lästes nu (läst nyss, eller automaten är inte kopplad). */
  readonly read: boolean;
  /** Sparade dagar. */
  readonly days: number;
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * Läser försäljningsrapporten för en kopplad automat och sparar dagarna. Kastar VndyError
 * (anroparen loggar; ett fel här stoppar inte resten av synken).
 */
export async function syncVndySalesReport(
  deps: { db: Db; now?: () => Date },
  source: VndySourceRow,
  sm: VndySourceMachine,
  api: VndyApi,
  options: { force?: boolean } = {},
): Promise<VndySalesReportResult> {
  const now = deps.now ?? (() => new Date());
  if (!sm.machineId) return { read: false, days: 0, from: null, to: null };
  const fresh = await loadVndySource(deps.db, source.id);
  const state = vndyMachineState(fresh?.config ?? source.config, sm.externalId);
  const lastAt = typeof state.salesReportAt === "string" ? Date.parse(state.salesReportAt) : NaN;
  if (
    !options.force &&
    Number.isFinite(lastAt) &&
    now().getTime() - lastAt < VNDY_SALES_REPORT_EVERY_S * 1000
  ) {
    return { read: false, days: 0, from: null, to: null };
  }

  const to = stockholmDay(now());
  let from = addDays(to, -(VNDY_SALES_REPORT_DAYS - 1));
  // Första gången: från automatens första köp (dagarna före fönstret saknas annars).
  const [have] = await query<{ n: number }>(
    deps.db,
    sql`select count(*)::int as n from public.vndy_daily_totals
        where organization_id = ${source.organization_id}::uuid
          and data_source_id = ${source.id}::uuid
          and source_machine_id = ${sm.id}::uuid`,
  );
  if ((have?.n ?? 0) === 0) {
    const [first] = await query<{ first: string | null }>(
      deps.db,
      sql`select (min(created_at_source) at time zone 'Europe/Stockholm')::date::text as first
          from public.vndy_transactions
          where organization_id = ${source.organization_id}::uuid
            and data_source_id = ${source.id}::uuid
            and source_machine_id = ${sm.id}::uuid`,
    );
    if (first?.first && first.first < from) from = first.first;
  }

  const report = await api.salesReport(sm.externalId, { from, to });
  if (report.machineIds.length > 0 && report.machineIds.some((id) => id !== sm.externalId)) {
    throw new VndyError(
      "format",
      "Vndys försäljningsrapport gällde fler automater än den frågade.",
    );
  }
  const days = report.days.filter((d) => d.day >= from && d.day <= to);
  if (days.length > 0) {
    await deps.db.execute(
      sql`insert into public.vndy_daily_totals as d (organization_id, data_source_id,
            source_machine_id, day, sales, delivered_ore, owed_ore, voided_ore, synced_at)
          select ${source.organization_id}::uuid, ${source.id}::uuid, ${sm.id}::uuid,
                 x.day, x.sales, x.delivered_ore, x.owed_ore, x.voided_ore, ${now().toISOString()}::timestamptz
          from unnest(
            ${`{${days.map((d) => d.day).join(",")}}`}::date[],
            ${`{${days.map((d) => d.sales).join(",")}}`}::int[],
            ${`{${days.map((d) => d.deliveredOre).join(",")}}`}::bigint[],
            ${`{${days.map((d) => d.owedOre).join(",")}}`}::bigint[],
            ${`{${days.map((d) => d.voidedOre).join(",")}}`}::bigint[]
          ) as x(day, sales, delivered_ore, owed_ore, voided_ore)
          on conflict (organization_id, data_source_id, source_machine_id, day) do update
            set sales = excluded.sales, delivered_ore = excluded.delivered_ore,
                owed_ore = excluded.owed_ore, voided_ore = excluded.voided_ore,
                synced_at = excluded.synced_at`,
    );
  }
  await writeVndyMachineState(deps.db, source.id, sm.externalId, {
    salesReportAt: now().toISOString(),
    salesReportFrom: from,
    salesReportTo: to,
  });
  return { read: true, days: days.length, from, to };
}
