/**
 * Kortsystem (Ekonomi → Kortsystem): vilka pengar som kommer från Nayax och vilka från
 * Loomis Pay. Varje automat har ett kortsystem (machines.payment_provider) och varje
 * utbetalning kommer från ett (payouts.provider).
 *
 * - Sålt: köpen i perioden, räknade på det kortsystem automaten har NU (ingen historik: en
 *   automat som byter system tar med sig sina gamla köp). Köp utan känd automat räknas som
 *   Nayax (standard). Testköp räknas inte.
 * - Inkommet: utbetalningarna vars dag (dagen pengarna kom, annars periodens sista dag)
 *   ligger i perioden.
 *
 * Utbetalningar från Loomis Pay skrivs in för hand här (ingen rapport är inläst än). De får
 * ligga på samma dagar som Nayax utbetalningar, ingår inte i Nayax-avstämningen och får
 * ingen uträkning under Pengar → Utbetalningar.
 */

import "server-only";

import { sql } from "drizzle-orm";

import * as s from "@/db/schema";
import { daysBetween, monthOf, type IsoDate, type IsoMonth, type Period } from "@/domain";
import { CARD_PROVIDERS, cardProviderOf, type CardProvider } from "@/lib/card-provider";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { ECONOMY_ROLES, OPERATOR_ROLES } from "@/server/data/core/types";

import { manualReference, manualSourceHash, overlappingPayout } from "./manual-payout";
import { queryPayouts, type PayoutRecord } from "./queries";

/** Fel som visas för användaren som det är (svensk text). */
export class CardProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardProviderError";
  }
}

export interface ProviderAmounts {
  /** Antal köp i automaterna med kortsystemet. */
  readonly orders: number;
  /** Sålt (betalt belopp inkl. moms), i öre. */
  readonly salesOre: number;
  /** Inkommet på kontot (utbetalningar), i öre. */
  readonly receivedOre: number;
  readonly payouts: number;
}

export interface ProviderSummary extends ProviderAmounts {
  readonly provider: CardProvider;
  /** Automater (ej arkiverade) med kortsystemet. */
  readonly machines: number;
}

export interface ProviderMonth {
  readonly month: IsoMonth;
  readonly byProvider: Readonly<Record<CardProvider, ProviderAmounts>>;
}

export interface CardProviderView {
  readonly period: Period;
  readonly providers: readonly ProviderSummary[];
  /** Månaderna i perioden med något sålt eller inkommet, äldst först. */
  readonly months: readonly ProviderMonth[];
  /** Utbetalningarna i perioden (dagen pengarna kom), nyast först. */
  readonly payouts: readonly PayoutRecord[];
}

/** Dagen utbetalningen räknas på: dagen pengarna kom, annars periodens sista dag. */
export function payoutDate(p: { paidOn: IsoDate | null; periodEnd: IsoDate }): IsoDate {
  return p.paidOn ?? p.periodEnd;
}

const EMPTY: ProviderAmounts = { orders: 0, salesOre: 0, receivedOre: 0, payouts: 0 };

/**
 * Lägger ihop sålt (per månad och kortsystem) och utbetalningarna till vyn. Ren funktion.
 */
export function summarizeProviders(input: {
  readonly period: Period;
  readonly sales: readonly {
    readonly month: IsoMonth;
    readonly provider: CardProvider;
    readonly orders: number;
    readonly salesOre: number;
  }[];
  readonly payouts: readonly PayoutRecord[];
  readonly machines: Readonly<Record<CardProvider, number>>;
}): CardProviderView {
  const { period } = input;
  const months = new Map<IsoMonth, Record<CardProvider, ProviderAmounts>>();
  const cell = (month: IsoMonth) => {
    let m = months.get(month);
    if (!m) {
      m = { nayax: { ...EMPTY }, loomis: { ...EMPTY } };
      months.set(month, m);
    }
    return m;
  };
  for (const row of input.sales) {
    const c = cell(row.month)[row.provider];
    cell(row.month)[row.provider] = {
      ...c,
      orders: c.orders + row.orders,
      salesOre: c.salesOre + row.salesOre,
    };
  }
  const inPeriod = input.payouts.filter((p) => {
    const d = payoutDate(p);
    return d >= period.start && d <= period.end;
  });
  for (const p of inPeriod) {
    const month = monthOf(payoutDate(p));
    const c = cell(month)[p.provider];
    cell(month)[p.provider] = {
      ...c,
      receivedOre: c.receivedOre + p.amountOre,
      payouts: c.payouts + 1,
    };
  }
  const ordered = [...months.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const total = (provider: CardProvider): ProviderAmounts =>
    ordered.reduce<ProviderAmounts>(
      (sum, [, m]) => ({
        orders: sum.orders + m[provider].orders,
        salesOre: sum.salesOre + m[provider].salesOre,
        receivedOre: sum.receivedOre + m[provider].receivedOre,
        payouts: sum.payouts + m[provider].payouts,
      }),
      EMPTY,
    );
  return {
    period,
    providers: CARD_PROVIDERS.map((provider) => ({
      provider,
      machines: input.machines[provider],
      ...total(provider),
    })),
    months: ordered.map(([month, byProvider]) => ({ month, byProvider })),
    payouts: [...inPeriod].sort((a, b) => (payoutDate(a) < payoutDate(b) ? 1 : -1)),
  };
}

/** Sålt och inkommet per kortsystem i perioden. Ägare, admin och läsare. */
export async function loadCardProvidersFor(
  viewer: Viewer,
  period: Period,
): Promise<CardProviderView> {
  const orgId = viewer.organization.id;
  await requireRoleFor(viewer.user, orgId, ECONOMY_ROLES);
  return withUserDbFor(viewer.user, async (tx) => {
    const [sales, machines, payouts] = await Promise.all([
      tx.execute(sql`
        select to_char(o.business_date, 'YYYY-MM') as month,
               coalesce(m.payment_provider, 'nayax') as provider,
               count(*)::int as orders, coalesce(sum(o.amount_ore), 0)::bigint as sales
        from public.orders o
        left join public.machines m
          on m.organization_id = o.organization_id and m.id = o.machine_id
        where o.organization_id = ${orgId}::uuid
          and o.business_date >= ${period.start}::date and o.business_date <= ${period.end}::date
          and o.test_purchase_at is null
        group by 1, 2`),
      tx.execute(sql`
        select m.payment_provider as provider, count(*)::int as n
        from public.machines m
        where m.organization_id = ${orgId}::uuid and m.archived_at is null
        group by 1`),
      queryPayouts(tx, orgId, null, "all"),
    ]);
    const count: Record<CardProvider, number> = { nayax: 0, loomis: 0 };
    for (const r of Array.from(machines) as { provider: string; n: number }[]) {
      count[cardProviderOf(r.provider)] += Number(r.n);
    }
    return summarizeProviders({
      period,
      sales: (
        Array.from(sales) as {
          month: string;
          provider: string;
          orders: number;
          sales: string | number;
        }[]
      ).map((r) => ({
        month: r.month,
        provider: cardProviderOf(r.provider),
        orders: Number(r.orders),
        salesOre: Number(r.sales),
      })),
      payouts,
      machines: count,
    });
  });
}

/** Högsta belopp som går att skriva in (skydd mot en nolla för mycket): 100 miljoner kr. */
const MAX_PAYOUT_ORE = 10_000_000_000;

/** Referensen för en inskriven utbetalning från Loomis Pay: "Loomis 2026-11", "(2)" om upptagen. */
export function loomisReference(period: Period, taken: ReadonlySet<string>): string {
  // manualReference skriver "Inskriven …": bara referenser som börjar med Loomis kan krocka.
  const shifted = new Set(
    [...taken].filter((r) => r.startsWith("Loomis")).map((r) => r.replace(/^Loomis/, "Inskriven")),
  );
  return manualReference(period, shifted).replace(/^Inskriven/, "Loomis");
}

/**
 * Sparar en utbetalning från Loomis Pay som ägaren skrivit in: beloppet som kom in, dagen och
 * perioden den gäller. En rad i payouts (provider = 'loomis', manual = true). Dagar som redan
 * har en utbetalning från Loomis nekas; Nayax utbetalningar på samma dagar spelar ingen roll.
 * Raden går inte att ändra efteråt, bara arkivera. Ägare och admin.
 */
export async function addLoomisPayoutFor(
  viewer: Viewer,
  input: { readonly period: Period; readonly amountOre: number; readonly paidOn: IsoDate },
  today: IsoDate,
): Promise<{ id: string; reference: string }> {
  const orgId = viewer.organization.id;
  const { period, amountOre, paidOn } = input;
  if (period.end < period.start) {
    throw new CardProviderError("Sista dagen kan inte ligga före första dagen.");
  }
  if (daysBetween(period.start, period.end) > 366) {
    throw new CardProviderError("Perioden får vara högst ett år.");
  }
  if (period.end > today) throw new CardProviderError("Perioden kan inte sluta efter i dag.");
  if (!Number.isSafeInteger(amountOre) || amountOre <= 0) {
    throw new CardProviderError("Skriv beloppet som kom in.");
  }
  if (amountOre > MAX_PAYOUT_ORE) {
    throw new CardProviderError("Beloppet är för stort. Kontrollera siffrorna.");
  }
  if (paidOn > today) {
    throw new CardProviderError("Dagen pengarna kom kan inte vara efter i dag.");
  }
  if (paidOn < period.start) {
    throw new CardProviderError("Pengarna kan inte ha kommit före periodens första dag.");
  }
  if (paidOn < period.end) {
    throw new CardProviderError(
      "Sista köpdagen kan inte vara efter dagen pengarna kom. Ändra den.",
    );
  }
  await requireRoleFor(viewer.user, orgId, OPERATOR_ROLES);
  return withUserDbFor(viewer.user, async (tx) => {
    // Samma lås som övriga utbetalningar: två samtidiga sparningar får inte ge två rader.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payouts:${orgId}`}))`);
    const all = await queryPayouts(tx, orgId, null, "all");
    const clash = overlappingPayout(
      all.filter((p) => p.provider === "loomis"),
      period,
    );
    // Samma svar en gång till (dubbelt tryck): ingen ny rad och inget fel.
    if (
      clash &&
      clash.manual &&
      clash.periodStart === period.start &&
      clash.periodEnd === period.end &&
      clash.amountOre === amountOre &&
      clash.paidOn === paidOn
    ) {
      return { id: clash.id, reference: clash.reference };
    }
    if (clash) {
      throw new CardProviderError(
        `Det finns redan en utbetalning från Loomis för de dagarna (${clash.reference}). Välj andra dagar. Är den gamla fel, arkivera den under Ekonomi → Kortsystem.`,
      );
    }
    // Referensen är unik bland alla utbetalningar, oavsett kortsystem.
    const reference = loomisReference(period, new Set(all.map((p) => p.reference)));
    const [row] = await tx
      .insert(s.payouts)
      .values({
        organizationId: orgId,
        dataSourceId: null,
        reference,
        periodStart: period.start,
        periodEnd: period.end,
        paidOn,
        amountOre,
        feesOre: 0,
        refundsOre: null,
        sourceHash: manualSourceHash({ reference, period, paidOn, amountOre }),
        manual: true,
        provider: "loomis",
      })
      .returning({ id: s.payouts.id });
    return { id: row!.id, reference };
  });
}
