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

import { addDays, type IsoDate, type VatReserveMode } from "@/domain";
import type { Tx } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import { businessToday, requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import type { SplitView } from "@/server/data/v2/analytics/split-model";

import { nearestEnd } from "./nearest-end";
import { PayoutError } from "./pay";
import { loadPeriodSplitNamesTx, periodSplitTx, type PeriodSplitNames } from "./period-split";

/** Längsta perioden som söks (dagar). */
export const MAX_DAYS = 92;

export interface PartnerPeriodLine {
  readonly name: string;
  readonly count: number;
  readonly soldOre: number;
  /** null = inköpspris saknas. */
  readonly costOre: number | null;
}

/** Sålda pack med samma inköpspris. `from`/`to` bara när priset ändrades under perioden. */
export interface PartnerPack {
  readonly name: string;
  readonly count: number;
  readonly unitOre: number | null;
  readonly sumOre: number;
  readonly from: IsoDate | null;
  readonly to: IsoDate | null;
}

export interface PartnerDocumentParts {
  readonly packs: readonly PartnerPack[];
  /** Automaterna med namn, antal och inköp. */
  readonly machines: readonly {
    /** null = sålt utan kopplad automat. */
    readonly name: string | null;
    /** Butiken automaten stod i periodens sista dag. */
    readonly store: string | null;
    readonly count: number;
    readonly costOre: number;
  }[];
  /** Butikernas andel per mottagare; `stores` när bolaget har flera butiker. */
  readonly stores: readonly {
    readonly name: string;
    readonly amountOre: number;
    readonly stores: readonly { readonly name: string; readonly amountOre: number }[];
  }[];
  readonly providers: readonly ("nayax" | "loomis")[];
  readonly vatMode: VatReserveMode;
  readonly testOrders: number;
}

/** Det som gäller för dagarna, oavsett hur de valdes. */
export type PartnerDays = Omit<PartnerPeriod, "short" | "around">;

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
  /** Det underlaget (PDF:en, partner-document.ts) visar utöver sidan. */
  readonly document: PartnerDocumentParts;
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
    const period = await partnerDaysTx(tx, orgId, names, input.start, end, view);
    return {
      ok: true as const,
      period: {
        ...period,
        short:
          period.amountOre < input.targetOre &&
          Math.max(...[...found.seen.values()].map((v) => partnerRow(v).amountOre)) <
            input.targetOre,
        around: [found.best - 1, found.best, found.best + 1]
          .filter((i) => found.seen.has(i))
          .map((i) => ({ end: days[i]!, amountOre: partnerRow(found.seen.get(i)!).amountOre })),
      },
    };
  });
}

/** Partnerns del och underlaget för bestämda dagar (PDF:en), eller null. */
export async function loadPartnerDaysFor(
  viewer: Viewer,
  input: { readonly start: IsoDate; readonly end: IsoDate },
  now: Date,
): Promise<PartnerDays | null> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const orgId = viewer.organization.id;
  const yesterday = addDays(businessToday(now, viewer.organization.timezone), -1);
  const { start, end } = input;
  if (start > end || end > yesterday || end > addDays(start, MAX_DAYS - 1)) return null;
  return withUserDbFor(viewer.user, async (tx) => {
    const names = await loadPeriodSplitNamesTx(tx, orgId);
    if (!names.ctx.partners.some((p) => p.validFrom <= start)) return null;
    const view = await periodSplitTx(tx, names, { start, end }, now);
    return partnerDaysTx(tx, orgId, names, start, end, view);
  });
}

/** Avtalen som gällde någon av dagarna: det som gällde startdagen och de som började sedan. */
function agreementsIn({ ctx }: PeriodSplitNames, start: IsoDate, end: IsoDate) {
  const current = ctx.partners.filter((p) => p.validFrom <= start).at(-1);
  return ctx.partners.filter((p) => p === current || (p.validFrom > start && p.validFrom <= end));
}

async function partnerDaysTx(
  tx: Tx,
  orgId: string,
  names: PeriodSplitNames,
  start: IsoDate,
  end: IsoDate,
  view: SplitView,
): Promise<PartnerDays> {
  const row = partnerRow(view);

  const rows = Array.from(
    await tx.execute(sql`
        select m.code, o.machine_id, m.name as machine, m.payment_provider as provider, coalesce(t.name, o.raw_title, 'Okänd vara') as title, o.title_id,
               o.business_date::text as d, count(*)::int as n, sum(o.amount_ore)::bigint as gross
        from public.orders o
        left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
        left join public.titles t on t.organization_id = o.organization_id and t.id = o.title_id
        where o.organization_id = ${orgId}::uuid
          and o.business_date >= ${start}::date and o.business_date <= ${end}::date
          and o.test_purchase_at is null
        group by 1, 2, 3, 4, 5, 6, 7`),
  ) as {
    code: string | null;
    machine_id: string | null;
    machine: string | null;
    provider: string | null;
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
          and p.period_start <= ${end}::date and p.period_end >= ${start}::date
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
          and paid_ore > 0 and paid_on >= ${start}::date`),
  ) as { ore: string | number }[];
  const [tests] = Array.from(
    await tx.execute(sql`
        select count(*)::int as n from public.orders
        where organization_id = ${orgId}::uuid and test_purchase_at is not null
          and business_date >= ${start}::date and business_date <= ${end}::date`),
  ) as { n: number }[];
  const packs = new Map<string, PartnerPack>();
  const named = new Map<string, PartnerDocumentParts["machines"][number]>();
  const providers = new Set<string>();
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
    providers.add(r.provider ?? "nayax");
    const storeId = r.machine_id ? names.ctx.placementIndex.storeOn(r.machine_id, end) : null;
    const m = named.get(machine);
    named.set(machine, {
      name: r.machine ?? r.code,
      store: names.stores.get(storeId ?? "") ?? null,
      count: (m?.count ?? 0) + r.n,
      costOre: (m?.costOre ?? 0) + (cost ?? 0),
    });
    // En rad per inköpspris: ändrades priset under perioden står dagarna på raden.
    const history = r.title_id ? names.ctx.prices.pricesFor(r.title_id) : [];
    // Nya prisrader med samma inköpspris (bara kundpriset ändrat) är samma rad.
    let i = price ? history.findIndex((x) => x.validFrom === price.validFrom) : -1;
    let j = i + 1;
    while (i > 0 && history[i - 1]!.unitCostOre === price!.unitCostOre) i--;
    while (price && j < history.length && history[j]!.unitCostOre === price.unitCostOre) j++;
    const since = i >= 0 ? history[i]!.validFrom : start;
    const next = history[j];
    const first = since > start ? since : start;
    const until = next && next.validFrom <= end ? addDays(next.validFrom, -1) : end;
    const whole = first === start && until === end;
    const key = `${r.title_id ?? r.title}|${price ? since : "?"}`;
    const pack = packs.get(key);
    packs.set(key, {
      name: r.title,
      count: (pack?.count ?? 0) + r.n,
      unitOre: price?.unitCostOre ?? null,
      sumOre: (pack?.sumOre ?? 0) + (cost ?? 0),
      from: whole ? null : first,
      to: whole ? null : until,
    });
    add(machines, machine, machine, r.n, gross, cost);
    // Order med och utan inköpspris på egna rader: summan av inköpen stämmer då med partnerns.
    add(titles, `${r.title_id ?? r.title}|${price ? "" : "?"}`, r.title, r.n, gross, cost);
  }
  const sorted = (m: Map<string, PartnerPeriodLine>) =>
    [...m.values()].sort((a, b) => b.soldOre - a.soldOre || a.name.localeCompare(b.name, "sv"));
  return {
    partnerName: row.label,
    start: start,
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
    lossOre: row.partner?.lossOre ?? 0,
    reimburses: agreementsIn(names, start, end).some((a) => a.reimburseCost),
    paidPayouts: paidPayouts.map((r) => ({
      start: r.start,
      end: r.end,
      amountOre: Number(r.ore),
    })),
    advancePaidOre: Number(advance?.ore ?? 0),
    machines: sorted(machines),
    titles: sorted(titles),
    document: {
      packs: [...packs.values()].sort(
        (a, b) =>
          b.sumOre - a.sumOre ||
          a.name.localeCompare(b.name, "sv") ||
          (a.from ?? "").localeCompare(b.from ?? ""),
      ),
      machines: [...named.values()].sort(
        (a, b) => b.costOre - a.costOre || (a.name ?? "").localeCompare(b.name ?? "", "sv"),
      ),
      stores: view.rows
        .filter((r) => r.kind === "store" || r.kind === "store_owner")
        .map((r) => ({
          name: r.label,
          amountOre: r.amountOre,
          stores: (r.stores ?? []).map((st) => ({ name: st.name, amountOre: st.amountOre })),
        })),
      providers: (["nayax", "loomis"] as const).filter((x) => providers.has(x)),
      vatMode: names.ctx.vatMode,
      testOrders: Number(tests?.n ?? 0),
    },
  };
}

/** Bolagen på underlaget: det senast sparade, annars bara vårt bolag ur Inställningar. */
export async function loadDocumentPartiesFor(
  viewer: Viewer,
): Promise<{ readonly from: string; readonly to: string; readonly saved: boolean }> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const orgId = viewer.organization.id;
  return withUserDbFor(viewer.user, async (tx) => {
    const saved = await queryDocumentPartiesTx(tx, orgId);
    const [row] = Array.from(
      await tx.execute(sql`
        select os.company_name, os.org_number, os.company_address
        from (select 1) x
        left join public.organization_settings os on os.organization_id = ${orgId}::uuid`),
    ) as {
      company_name: string | null;
      org_number: string | null;
      company_address: string | null;
    }[];
    const company =
      (row?.company_name?.trim() || viewer.organization.name) +
      (row?.org_number ? ` (org.nr ${row.org_number})` : "");
    return {
      from: saved.from ?? "",
      to: saved.to ?? [company, row?.company_address?.trim()].filter(Boolean).join(", "),
      saved: saved.from !== null && saved.to !== null,
    };
  });
}

export async function queryDocumentPartiesTx(
  tx: Tx,
  orgId: string,
): Promise<{ readonly from: string | null; readonly to: string | null }> {
  const [row] = Array.from(
    await tx.execute(sql`
      select document_from, document_to from public.partner_agreements
      where organization_id = ${orgId}::uuid and archived_at is null
      order by (document_from is null), valid_from desc limit 1`),
  ) as { document_from: string | null; document_to: string | null }[];
  return { from: row?.document_from ?? null, to: row?.document_to ?? null };
}

/** Sparar bolagen på alla gällande avtal (samma partner). */
export async function saveDocumentPartiesFor(
  viewer: Viewer,
  input: { readonly from: string; readonly to: string },
): Promise<void> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const clean = (v: string) => v.replace(/\s+/g, " ").trim();
  const from = clean(input.from);
  const to = clean(input.to);
  if (!from || !to) throw new PayoutError("Fyll i både från och till.");
  if (from.length > 300 || to.length > 300) {
    throw new PayoutError("Texten är för lång (högst 300 tecken).");
  }
  const orgId = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    await tx.execute(sql`
      update public.partner_agreements set document_from = ${from}, document_to = ${to}
      where organization_id = ${orgId}::uuid and archived_at is null`);
  });
}
