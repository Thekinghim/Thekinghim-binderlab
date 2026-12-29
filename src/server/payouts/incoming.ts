/**
 * "Pengar på väg in" (Pengar → Utbetalningar): vad Nayax och Loomis Pay har betalat ut och
 * ungefär vad de ska betala än. Per kortsystem:
 *
 * - Senaste utbetalningen och det som kommit in den här månaden (payouts).
 * - Sålt sedan den sista dagen som en utbetalning täcker, till och med i dag, minus en
 *   beräknad kortavgift. Det är en uppskattning: vi läser varken Nayax eller Loomis konto.
 *
 * Utan någon inskriven utbetalning vet vi inte vad som redan kommit: då visas bara det som
 * sålts den här månaden, aldrig som pengar på väg.
 *
 * Loomis-automaternas försäljning räknas på Vndys dagssummor, levererat + skuld till kund
 * (kunden har betalat båda; det kortterminalen drog tillbaka ingår inte). Dagar utan
 * dagssumma räknas på orderna. Ägare och admin.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Tx } from "@/db/client";
import { addDays, monthOf, type IsoDate } from "@/domain";
import { applyBp } from "@/domain/money";
import type { CoverageDay } from "@/domain/payout-coverage";
import { CARD_PROVIDERS, type CardProvider } from "@/lib/card-provider";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import { payoutDate } from "@/server/accounting/card-providers";
import { queryPayouts, type PayoutRecord } from "@/server/accounting/queries";
import { businessToday, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";

import { expectedByDay, loadDayTotalsTx, loadOrgPayoutContextTx } from "./inputs";

/** Ungefärlig avgift hos Loomis Pay (3 %). Rapporten läses inte in, så det är en uppskattning. */
export const LOOMIS_FEE_BP = 300;

/** Så långt bakåt läses Loomis-köpen när ingen utbetalning är inskriven än. */
const FIRST_DAYS = 92;

export interface DayRange {
  readonly start: IsoDate;
  readonly end: IsoDate;
}

export interface IncomingProvider {
  readonly provider: CardProvider;
  /** Senaste utbetalningen, eller null när ingen är inskriven. */
  readonly last: {
    readonly amountOre: number;
    readonly date: IsoDate;
    /** Sista försäljningsdagen som någon utbetalning täcker. */
    readonly coveredTo: IsoDate;
  } | null;
  /** Inkommet den här månaden. */
  readonly receivedMonthOre: number;
  /** Första dagen som räknas i `soldOre`. */
  readonly from: IsoDate;
  /** Sålt från och med `from` till och med i dag. */
  readonly soldOre: number;
  /** Ungefär det som ska komma; null när ingen utbetalning är inskriven. */
  readonly expectedOre: number | null;
  /**
   * Loomis: dagar mellan två utbetalningar som ingen täcker, när något såldes (inte med i
   * `expectedOre`). Nayax har sin egen varning på sidan.
   */
  readonly gaps: readonly (DayRange & { readonly soldOre: number })[];
  /** Loomis: väntat per dag från den första obetalda dagen (formuläret gissar perioden). */
  readonly days: readonly CoverageDay[];
  /** Första dagen som `days` är läst från. */
  readonly daysFrom: IsoDate;
}

export interface IncomingView {
  readonly today: IsoDate;
  readonly providers: readonly IncomingProvider[];
  /** Summan på väg; null när något kortsystem saknar utbetalning. */
  readonly totalOre: number | null;
}

/** Det utbetalningarna säger om ett kortsystem, och första dagen som inte är betald. */
export function providerPayouts(
  payouts: readonly PayoutRecord[],
  provider: CardProvider,
  today: IsoDate,
): Pick<IncomingProvider, "last" | "receivedMonthOre" | "from"> {
  const mine = payouts.filter((p) => p.provider === provider);
  const month = monthOf(today);
  const receivedMonthOre = mine
    .filter((p) => monthOf(payoutDate(p)) === month && payoutDate(p) <= today)
    .reduce((sum, p) => sum + p.amountOre, 0);
  if (mine.length === 0) return { last: null, receivedMonthOre, from: `${month}-01` };
  const latest = mine.reduce((a, b) => (payoutDate(b) >= payoutDate(a) ? b : a));
  const coveredTo = mine.reduce<IsoDate>(
    (end, p) => (p.periodEnd > end ? p.periodEnd : end),
    mine[0]!.periodEnd,
  );
  return {
    last: { amountOre: latest.amountOre, date: payoutDate(latest), coveredTo },
    receivedMonthOre,
    from: addDays(coveredTo, 1),
  };
}

/**
 * Dagarna mellan första och sista betalda dagen som ingen utbetalning täcker (en utbetalning
 * som inte kommit, eller som glömts här). Dagarna före den första utbetalningen räknas inte.
 */
export function uncoveredRanges(
  payouts: readonly Pick<PayoutRecord, "periodStart" | "periodEnd">[],
): DayRange[] {
  const sorted = [...payouts].sort((a, b) => (a.periodStart < b.periodStart ? -1 : 1));
  const out: DayRange[] = [];
  let end: IsoDate | null = null;
  for (const p of sorted) {
    if (end !== null && p.periodStart > addDays(end, 1)) {
      out.push({ start: addDays(end, 1), end: addDays(p.periodStart, -1) });
    }
    if (end === null || p.periodEnd > end) end = p.periodEnd;
  }
  return out;
}

/**
 * Betalt av kunderna i Loomis-automaterna per dag (se filhuvudet). Dagssumman ersätter bara
 * ordern från samma källa. En dagssumma som lästes innan dagen var slut kan ligga efter
 * köpen: då gäller den största av dem.
 */
async function loomisSoldByDayTx(
  tx: Tx,
  orgId: string,
  from: IsoDate,
  to: IsoDate,
): Promise<Map<IsoDate, number>> {
  const rows = Array.from(
    await tx.execute(sql`
      with loomis as (
        select m.id from public.machines m
        where m.organization_id = ${orgId}::uuid and m.payment_provider = 'loomis'
      ),
      totals as (
        select d.data_source_id, d.source_machine_id, d.day,
               d.delivered_ore + d.owed_ore as ore,
               (d.synced_at at time zone 'Europe/Stockholm')::date > d.day as final
        from public.vndy_daily_totals d
        join public.source_machines sm
          on sm.organization_id = d.organization_id and sm.id = d.source_machine_id
        join public.data_sources ds
          on ds.organization_id = d.organization_id and ds.id = d.data_source_id
        where d.organization_id = ${orgId}::uuid
          and d.day between ${from}::date and ${to}::date
          and sm.machine_id in (select id from loomis)
          and ds.archived_at is null
      ),
      bought as (
        select o.data_source_id, o.source_machine_id, o.business_date as day,
               sum(o.amount_ore) as ore
        from public.orders o
        where o.organization_id = ${orgId}::uuid
          and o.business_date between ${from}::date and ${to}::date
          and o.machine_id in (select id from loomis)
          and o.test_purchase_at is null
        group by 1, 2, 3
      )
      select coalesce(t.day, b.day)::text as day,
             sum(case when t.day is null then b.ore
                      when t.final then t.ore
                      else greatest(t.ore, coalesce(b.ore, 0)) end)::bigint as ore
      from totals t
      full join bought b
        on b.data_source_id = t.data_source_id and b.source_machine_id = t.source_machine_id
           and b.day = t.day
      group by 1`),
  ) as { day: string; ore: string | number }[];
  return new Map(rows.map((r) => [r.day as IsoDate, Number(r.ore)]));
}

export async function loadIncomingFor(
  viewer: Viewer,
  now: Date = new Date(),
): Promise<IncomingView> {
  const orgId = viewer.organization.id;
  await requireRoleFor(viewer.user, orgId, OPERATOR_ROLES);
  const today = businessToday(now, viewer.organization.timezone);
  return withUserDbFor(viewer.user, async (tx) => {
    const payouts = await queryPayouts(tx, orgId, null, "all");
    const machines = Array.from(
      await tx.execute(sql`
        select distinct payment_provider as provider from public.machines
        where organization_id = ${orgId}::uuid and archived_at is null`),
    ) as { provider: string }[];
    const providers: IncomingProvider[] = [];
    for (const provider of CARD_PROVIDERS) {
      const base = providerPayouts(payouts, provider, today);
      if (!base.last && !machines.some((m) => m.provider === provider)) continue;
      let soldOre = 0;
      let netOre = 0;
      let gaps: IncomingProvider["gaps"] = [];
      let days: CoverageDay[] = [];
      let daysFrom = base.from;
      if (provider === "nayax") {
        if (base.from <= today) {
          const ctx = await loadOrgPayoutContextTx(tx, orgId);
          const groups = await loadDayTotalsTx(tx, ctx, base.from, today, { nayaxOnly: true });
          soldOre = groups.reduce((sum, g) => sum + g.grossOre, 0);
          netOre = [...expectedByDay(groups, ctx.refundsVia).values()].reduce((a, v) => a + v, 0);
        }
      } else {
        const open = uncoveredRanges(payouts.filter((p) => p.provider === provider));
        // Första utbetalningen kan gälla äldre köp än den här månaden.
        const first = open[0]?.start ?? (base.last ? base.from : addDays(today, -FIRST_DAYS));
        daysFrom = first;
        const byDay =
          first <= today
            ? await loomisSoldByDayTx(tx, orgId, first, today)
            : new Map<IsoDate, number>();
        const sold = (r: DayRange) =>
          [...byDay].reduce((sum, [d, ore]) => (d >= r.start && d <= r.end ? sum + ore : sum), 0);
        soldOre = sold({ start: base.from, end: today });
        netOre = soldOre - applyBp(soldOre, LOOMIS_FEE_BP);
        gaps = open.map((r) => ({ ...r, soldOre: sold(r) })).filter((r) => r.soldOre > 0);
        days = [...byDay]
          .map(([date, ore]) => ({ date, expectedNetOre: ore - applyBp(ore, LOOMIS_FEE_BP) }))
          .sort((a, b) => (a.date < b.date ? -1 : 1));
      }
      providers.push({
        provider,
        ...base,
        soldOre,
        expectedOre: base.last ? Math.max(0, netOre) : null,
        gaps,
        days,
        daysFrom,
      });
    }
    return {
      today,
      providers,
      totalOre: providers.every((p) => p.expectedOre !== null)
        ? providers.reduce((sum, p) => sum + (p.expectedOre ?? 0), 0)
        : null,
    };
  });
}
