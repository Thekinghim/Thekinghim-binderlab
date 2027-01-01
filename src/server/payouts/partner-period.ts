/**
 * "Hitta period till partnern" (Pengar → Utbetalningar → Period): från en startdag och ett
 * belopp, den slutdag där partnerns del (inköpet tillbaka + andelen av vinsten) ligger
 * närmast beloppet, och en sammanställning av det som såldes under dagarna.
 *
 * Partnerns del räknas som "Vem pengarna är till" (period-split.ts): inget nytt sätt att
 * räkna, inget sparas och ingenting markeras som betalt. Bara hela dagar är med, alltså
 * till och med i går. Ägare och admin, under RLS.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { addDays, type IsoDate } from "@/domain";
import { withUserDbFor } from "@/server/access";
import { businessToday, requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import type { SplitView } from "@/server/data/v2/analytics/split-model";

import { nearestEnd } from "./nearest-end";
import { loadPeriodSplitNamesTx, periodSplitTx } from "./period-split";

/** Längsta perioden som söks (dagar). */
export const MAX_DAYS = 92;

export interface PartnerPeriodLine {
  readonly name: string;
  readonly count: number;
  readonly soldOre: number;
  /** null = inköpspris saknas. */
  readonly costOre: number | null;
}

export interface PartnerPeriod {
  readonly partnerName: string;
  readonly start: IsoDate;
  readonly end: IsoDate;
  /** Partnerns del: inköpet tillbaka + andelen av vinsten. */
  readonly amountOre: number;
  readonly reimbOre: number;
  readonly profitShareOre: number;
  readonly profitBp: number | null;
  /** Vinsten som delas (efter inköp, avgifter, butikernas andel och moms). */
  readonly profitOre: number;
  readonly soldOre: number;
  readonly feesOre: number;
  readonly refundsOre: number;
  readonly storesOre: number;
  readonly vatOre: number;
  readonly orders: number;
  readonly unpricedOrders: number;
  readonly unknownStores: number;
  /** Målet nås inte med dagarna som finns (perioden slutar i går eller efter MAX_DAYS). */
  readonly short: boolean;
  /** Partnerns del av en förlust (≤ 0) som inte ryms i beloppet. */
  readonly lossOre: number;
  /** Om avtalet betalar tillbaka inköpet för någon av dagarna. */
  readonly reimburses: boolean;
  /** Utbetalningar som täcker någon av dagarna, där partnern redan fått betalt. */
  readonly paidPayouts: readonly {
    readonly start: IsoDate;
    readonly end: IsoDate;
    readonly amountOre: number;
  }[];
  /** Betalt på "behöver pengar till ett datum" från och med startdagen. */
  readonly advancePaidOre: number;
  /** Dagen före, den valda och dagen efter: partnerns del om perioden slutar då. */
  readonly around: readonly { readonly end: IsoDate; readonly amountOre: number }[];
  readonly machines: readonly PartnerPeriodLine[];
  readonly titles: readonly PartnerPeriodLine[];
}

export type PartnerPeriodResult =
  | { readonly ok: true; readonly period: PartnerPeriod }
  | { readonly ok: false; readonly reason: "no_days" | "no_agreement" };

const partnerRow = (v: SplitView) => v.rows.find((r) => r.kind === "partner")!;
const sumOf = (v: SplitView, ...kinds: string[]) =>
  v.rows.filter((r) => kinds.includes(r.kind)).reduce((a, r) => a + r.amountOre, 0);

export async function loadPartnerPeriodFor(
  viewer: Viewer,
  input: { readonly start: IsoDate; readonly targetOre: number },
  now: Date,
): Promise<PartnerPeriodResult> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const orgId = viewer.organization.id;
  const yesterday = addDays(businessToday(now, viewer.organization.timezone), -1);
  const days: IsoDate[] = [];
  for (let d = input.start; d <= yesterday && days.length < MAX_DAYS; d = addDays(d, 1)) {
    days.push(d);
  }
  if (days.length === 0) return { ok: false, reason: "no_days" };
  return withUserDbFor(viewer.user, async (tx) => {
    const names = await loadPeriodSplitNamesTx(tx, orgId);
    if (!names.ctx.partners.some((p) => p.validFrom <= input.start)) {
      return { ok: false as const, reason: "no_agreement" as const };
    }
    const found = (await nearestEnd(
      days,
      input.targetOre,
      (end) => periodSplitTx(tx, names, { start: input.start, end }, now),
      (v) => partnerRow(v).amountOre,
    ))!;
    const end = days[found.best]!;
    for (const i of [found.best - 1, found.best + 1]) {
      if (i >= 0 && i < days.length && !found.seen.has(i)) {
        found.seen.set(
          i,
          await periodSplitTx(tx, names, { start: input.start, end: days[i]! }, now),
        );
      }
    }
    const view = found.seen.get(found.best)!;
    const row = partnerRow(view);

    const rows = Array.from(
      await tx.execute(sql`
        select m.code, coalesce(t.name, o.raw_title, 'Okänd vara') as title, o.title_id,
               o.business_date::text as d, count(*)::int as n, sum(o.amount_ore)::bigint as gross
        from public.orders o
        left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
        left join public.titles t on t.organization_id = o.organization_id and t.id = o.title_id
        where o.organization_id = ${orgId}::uuid
          and o.business_date >= ${input.start}::date and o.business_date <= ${end}::date
          and o.test_purchase_at is null
        group by 1, 2, 3, 4`),
    ) as {
      code: string | null;
      title: string;
      title_id: string | null;
      d: string;
      n: number;
      gross: string | number;
    }[];
    const paidPayouts = Array.from(
      await tx.execute(sql`
        select p.period_start::text as start, p.period_end::text as "end",
               sum(rp.amount_ore)::bigint as ore
        from public.recipient_payments rp
        join public.payouts p on p.organization_id = rp.organization_id and p.id = rp.payout_id
        where rp.organization_id = ${orgId}::uuid
          and rp.recipient_kind = 'partner' and rp.archived_at is null and p.archived_at is null
          and p.period_start <= ${end}::date and p.period_end >= ${input.start}::date
        group by p.id, 1, 2
        having sum(rp.amount_ore) > 0
        order by 1, 2`),
    ) as { start: string; end: string; ore: string | number }[];
    // "Partnern behöver pengar till ett datum" tas från samma pengar (advances.ts).
    const [advance] = Array.from(
      await tx.execute(sql`
        select coalesce(sum(paid_ore), 0)::bigint as ore
        from public.partner_advances
        where organization_id = ${orgId}::uuid and kind = 'request' and archived_at is null
          and paid_ore > 0 and paid_on >= ${input.start}::date`),
    ) as { ore: string | number }[];
    const machines = new Map<string, PartnerPeriodLine>();
    const titles = new Map<string, PartnerPeriodLine>();
    const add = (
      into: Map<string, PartnerPeriodLine>,
      key: string,
      name: string,
      n: number,
      gross: number,
      cost: number | null,
    ) => {
      const p = into.get(key);
      into.set(key, {
        name,
        count: (p?.count ?? 0) + n,
        soldOre: (p?.soldOre ?? 0) + gross,
        costOre: cost === null ? (p?.costOre ?? null) : (p?.costOre ?? 0) + cost,
      });
    };
    for (const r of rows) {
      const price = r.title_id ? names.ctx.prices.priceOn(r.title_id, r.d) : null;
      const cost = price ? price.unitCostOre * r.n : null;
      const gross = Number(r.gross);
      const machine = r.code ?? "Utan automat";
      add(machines, machine, machine, r.n, gross, cost);
      // Order med och utan inköpspris på egna rader: summan av inköpen stämmer då med partnerns.
      add(titles, `${r.title_id ?? r.title}|${price ? "" : "?"}`, r.title, r.n, gross, cost);
    }
    const sorted = (m: Map<string, PartnerPeriodLine>) =>
      [...m.values()].sort((a, b) => b.soldOre - a.soldOre || a.name.localeCompare(b.name, "sv"));
    return {
      ok: true as const,
      period: {
        partnerName: row.label,
        start: input.start,
        end,
        amountOre: row.amountOre,
        reimbOre: row.partner?.reimbOre ?? 0,
        profitShareOre: row.partner?.profitShareOre ?? 0,
        profitBp: row.partner?.bps.length === 1 ? row.partner.bp : null,
        profitOre: view.profitOre,
        soldOre: view.basisOre,
        feesOre: sumOf(view, "fees"),
        refundsOre: sumOf(view, "refunds"),
        storesOre: sumOf(view, "store", "store_owner"),
        vatOre: sumOf(view, "vat"),
        orders: view.orders,
        unpricedOrders: view.unpricedOrders,
        unknownStores: view.shareUnknownStoreIds.length,
        short:
          row.amountOre < input.targetOre &&
          Math.max(...[...found.seen.values()].map((v) => partnerRow(v).amountOre)) <
            input.targetOre,
        lossOre: row.partner?.lossOre ?? 0,
        reimburses: names.ctx.partners.some((a) => a.validFrom <= end && a.reimburseCost),
        paidPayouts: paidPayouts.map((r) => ({
          start: r.start,
          end: r.end,
          amountOre: Number(r.ore),
        })),
        advancePaidOre: Number(advance?.ore ?? 0),
        around: [found.best - 1, found.best, found.best + 1]
          .filter((i) => found.seen.has(i))
          .map((i) => ({ end: days[i]!, amountOre: partnerRow(found.seen.get(i)!).amountOre })),
        machines: sorted(machines),
        titles: sorted(titles),
      },
    };
  });
}
