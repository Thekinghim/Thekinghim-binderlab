/**
 * Laddar allt en rapport räknas på, i EN transaktion som redan kör som användaren (RLS)
 * eller, för det schemalagda jobbet, som systemet. Ingen ekonomilogik här: frågorna
 * hämtar rader, rapportunderlagen räknas i @/reports (via ./snapshot).
 *
 * Order hämtas från samma månad året innan till och med en månad efter rapportmånaden:
 * jämförelser och 12 månaders utveckling behöver historiken, och avstämningen av
 * nummerserien behöver se ordernummer som hamnat i grannmånaderna.
 */

import "server-only";

import { and, asc, desc, eq, gte, isNull, lt, lte, sql } from "drizzle-orm";

import type { Tx } from "@/db/client";
import * as s from "@/db/schema";
import {
  addMonths,
  monthEnd,
  monthStart,
  type IsoDate,
  type IsoMonth,
  type Period,
} from "@/domain";
import {
  BASIS_REV,
  STORE_VAT_RATE_BP,
  brandOf,
  contractForPeriod,
  paymentsFromSettlements,
  type AgreementForm,
  type BasisRecipient,
  type LedgerAccount,
  type PartnerOwner,
  type ReportSources,
  type GroupCompany,
  type StoreBasis,
} from "@/reports";
import { readCompanyDetails, readReportBasisSettings } from "@/server/contracts/operator";
import { parseCorrections } from "@/server/settlements/model";
import {
  COUNTED_ORDER,
  queryAgreements,
  queryFirstOrderDate,
  queryMachines,
  queryEffectivePlacements,
  queryPrices,
  querySettings,
  queryStores,
  queryTitles,
} from "@/server/data/core/queries";

import { queryPeriodRefunds } from "@/server/data/core/queries";

import type { ReportType } from "./kinds";
import {
  asSnapshot,
  fiscalYearOf,
  lastVerificationNumber,
  type SnapshotInput,
  type SnapshotOrganization,
  type SnapshotStockEvent,
  localDay,
} from "./snapshot";
import { busiestWindow, refillSummary, type StoreService } from "./store-service";

export interface LoadArgs {
  readonly organizationId: string;
  readonly type: ReportType;
  readonly month: IsoMonth;
  /** Eget datum (börjar i `month`). Saknas = hela månaden. */
  readonly period?: Period | null;
  readonly storeId?: string | null;
  /** Butiksägaren (samlad butiksrapport). */
  readonly ownerId?: string | null;
  /**
   * Butikerna i den samlade rapporten. Bara ägarens butiker som hade en automat i perioden
   * tas med; utelämnad = alla sådana.
   */
  readonly storeIds?: readonly string[] | null;
  readonly greeting?: string | null;
  readonly comment?: string | null;
  /** Nu (ISO 8601). */
  readonly now: string;
  /**
   * Ordrarnas fönster i stället för standardfönstret (13 månader bakåt). Avräkningen
   * behöver bara förra och denna månad (settlementOrderWindow), så att Hem och
   * Butiksportal kan räkna om obetalda avräkningar snabbt.
   */
  readonly orderWindow?: Period | null;
}

/**
 * Titel-id för order vars titel i källan ännu inte är kopplad till en titel. Sådana order
 * är ändå försäljning: de bokförs och ger butiken ersättning. De saknar inköpspris och
 * står på en egen rad ("Titel ej kopplad") i tabeller per titel.
 */
export const UNLINKED_TITLE_ID = "titel-ej-kopplad";
export const UNLINKED_TITLE_NAME = "Titel ej kopplad";

export interface ReportOrder {
  readonly id: string;
  readonly externalId: string;
  readonly titleId: string;
  readonly machineId: string | null;
  readonly businessDate: IsoDate;
  readonly amountOre: number;
  readonly orderedAt: string | null;
  /** Sant när titeln inte är kopplad (titleId = UNLINKED_TITLE_ID). */
  readonly unlinkedTitle: boolean;
}

/**
 * ALLA order med affärsdatum i fönstret, även de vars titel inte är kopplad (till skillnad
 * från panelens queryOrders, som bara tar med prissättningsbara order).
 */
export async function queryReportOrders(
  tx: Tx,
  orgId: string,
  range: Period,
): Promise<ReportOrder[]> {
  const rows = await tx
    .select({
      id: s.orders.id,
      externalId: s.orders.externalId,
      titleId: s.orders.titleId,
      machineId: s.orders.machineId,
      businessDate: s.orders.businessDate,
      amountOre: s.orders.amountOre,
      orderedAt: s.orders.orderedAt,
    })
    .from(s.orders)
    .where(
      and(
        eq(s.orders.organizationId, orgId),
        gte(s.orders.businessDate, range.start),
        lte(s.orders.businessDate, range.end),
        // Testköp ingår inte i rapporter, avräkningar eller bokföringsunderlag.
        COUNTED_ORDER,
      ),
    )
    .orderBy(asc(s.orders.orderedAt), asc(s.orders.id));
  return rows.map((r) => ({
    id: r.id,
    externalId: r.externalId,
    titleId: r.titleId ?? UNLINKED_TITLE_ID,
    machineId: r.machineId,
    businessDate: r.businessDate,
    amountOre: r.amountOre,
    orderedAt: r.orderedAt ? r.orderedAt.toISOString() : null,
    unlinkedTitle: r.titleId === null,
  }));
}

/** Ordrarnas fönster för en rapportmånad. */
export function orderWindow(month: IsoMonth): Period {
  return { start: monthStart(addMonths(month, -12)), end: monthEnd(addMonths(month, 1)) };
}

/**
 * Ordrar för en avräkning: butiksrapporten använder bara förra och denna månad (jämförelsen
 * och liggaren), plus månaden efter för sena återbetalningar som standardfönstret.
 */
export function settlementOrderWindow(month: IsoMonth): Period {
  return { start: monthStart(addMonths(month, -1)), end: monthEnd(addMonths(month, 1)) };
}

/**
 * Ordrar för ett eget datum (högst ett år): från 13 månader före startmånaden (jämförelsen
 * med lika många dagar före) till och med månaden efter slutet.
 */
export function rangeOrderWindow(period: Period): Period {
  const first = period.start.slice(0, 7) as IsoMonth;
  const last = period.end.slice(0, 7) as IsoMonth;
  return { start: monthStart(addMonths(first, -13)), end: monthEnd(addMonths(last, 1)) };
}

async function queryOrganization(tx: Tx, orgId: string): Promise<SnapshotOrganization> {
  const rows = await tx
    .select({ id: s.organizations.id, name: s.organizations.name, tz: s.organizations.timezone })
    .from(s.organizations)
    .where(eq(s.organizations.id, orgId));
  const row = rows[0];
  if (!row) throw new Error("Organisationen hittades inte.");
  return { id: row.id, name: row.name, orgNumber: null, timeZone: row.tz };
}

/** Ägarandelarna som gällde dagen `asOf` (senaste valid_from ≤ dagen). */
export async function queryOwnersOn(tx: Tx, orgId: string, asOf: IsoDate): Promise<PartnerOwner[]> {
  const rows = await tx
    .select({
      id: s.ownerShares.id,
      name: s.ownerShares.holderName,
      shareBp: s.ownerShares.shareBp,
      validFrom: s.ownerShares.validFrom,
    })
    .from(s.ownerShares)
    .where(and(eq(s.ownerShares.organizationId, orgId), lte(s.ownerShares.validFrom, asOf)))
    .orderBy(desc(s.ownerShares.validFrom), asc(s.ownerShares.holderName));
  const latest = rows[0]?.validFrom;
  return rows
    .filter((r) => r.validFrom === latest)
    .map((r) => ({ id: r.id, name: r.name, shareBp: r.shareBp }));
}

export async function queryLedgerAccounts(tx: Tx, orgId: string): Promise<LedgerAccount[]> {
  const rows = await tx
    .select({
      key: s.ledgerAccounts.key,
      account: s.ledgerAccounts.basAccount,
      name: s.ledgerAccounts.name,
    })
    .from(s.ledgerAccounts)
    .where(eq(s.ledgerAccounts.organizationId, orgId))
    .orderBy(asc(s.ledgerAccounts.key));
  return rows;
}

/** Lagerhändelser till och med `end` (för saldot vid månadens slut). */
export async function queryStockEventsUntil(
  tx: Tx,
  orgId: string,
  end: IsoDate,
): Promise<SnapshotStockEvent[]> {
  const rows = await tx
    .select({
      id: s.stockEvents.id,
      locationId: s.stockEvents.locationId,
      machineId: s.stockLocations.machineId,
      titleId: s.stockEvents.titleId,
      kind: s.stockEvents.kind,
      quantity: s.stockEvents.quantity,
      businessDate: s.stockEvents.businessDate,
      occurredAt: s.stockEvents.occurredAt,
      seq: s.stockEvents.seq,
    })
    .from(s.stockEvents)
    .innerJoin(
      s.stockLocations,
      and(
        eq(s.stockLocations.id, s.stockEvents.locationId),
        eq(s.stockLocations.organizationId, s.stockEvents.organizationId),
      ),
    )
    .where(and(eq(s.stockEvents.organizationId, orgId), lte(s.stockEvents.businessDate, end)));
  return rows.map((r) => ({
    id: r.id,
    locationId: r.locationId,
    machineId: r.machineId,
    titleId: r.titleId,
    kind: r.kind,
    quantity: r.quantity,
    businessDate: r.businessDate!,
    occurredAt: r.occurredAt ? r.occurredAt.toISOString() : null,
    seq: r.seq === null || r.seq === undefined ? null : Number(r.seq),
  }));
}

/**
 * Dagar med påfyllning i butikens automater under månaden (dagar då automaten stod i
 * butiken). En rad per dag: lagerhändelserna har en rad per titel, inte per besök.
 */
async function queryStoreRefillDates(
  tx: Tx,
  orgId: string,
  storeId: string,
  period: Period,
): Promise<IsoDate[]> {
  const rows = await tx.execute(
    sql`select distinct se.business_date::text as d
        from public.stock_events se
        join public.stock_locations sl
          on sl.id = se.location_id and sl.organization_id = se.organization_id
        where se.organization_id = ${orgId}::uuid
          and se.kind = 'refill'
          and se.business_date between ${period.start}::date and ${period.end}::date
          and exists (
            select 1 from public.machine_placements mp
            where mp.organization_id = se.organization_id
              and mp.machine_id = sl.machine_id
              and mp.store_id = ${storeId}::uuid
              and mp.valid_from <= se.business_date
              and (mp.valid_to is null or mp.valid_to >= se.business_date)
          )`,
  );
  return Array.from(rows).map((r) => String((r as { d: string }).d));
}

/** Ägarens rad i store_owners som mottagare i rapporten. */
function recipientOf(row: {
  legal_name: string;
  org_number: string;
  vat_number: string | null;
  street_address: string | null;
  postal_code: string | null;
  city: string | null;
}): BasisRecipient {
  const clean = (v: string | null) => (v && v.trim() ? v.trim() : null);
  const place = [clean(row.postal_code), clean(row.city)].filter(Boolean).join(" ");
  const address = [clean(row.street_address), place || null].filter(Boolean).join(", ");
  return {
    name: row.legal_name.trim(),
    orgNumber: row.org_number.trim(),
    vatNumber: clean(row.vat_number),
    address: address || null,
  };
}

/**
 * Underlaget för butikens bokföring, läst nu: vårt bolag (Inställningar → Företaget),
 * butikens undertecknade avtal för perioden och momsvalet. Sparas i rapporten.
 */
export async function queryStoreBasis(
  tx: Tx,
  organization: SnapshotOrganization,
  storeId: string,
  period: Period,
): Promise<StoreBasis> {
  const orgId = organization.id;
  const company = await readCompanyDetails(tx, orgId);
  const settings = await readReportBasisSettings(tx, orgId);
  const contracts = await tx
    .select({
      title: s.contracts.title,
      validFrom: s.contracts.validFrom,
      validTo: s.contracts.validTo,
      terminatedOn: s.contracts.terminatedOn,
      template: s.contracts.template,
      signedAt: s.contracts.signedAt,
    })
    .from(s.contracts)
    .where(
      and(
        eq(s.contracts.organizationId, orgId),
        eq(s.contracts.storeId, storeId),
        isNull(s.contracts.archivedAt),
      ),
    )
    .orderBy(asc(s.contracts.validFrom), asc(s.contracts.id));
  // Butikens val av avtalsform. Läses så att koden också fungerar innan kolumnen finns.
  const [storeRow] = Array.from(
    await tx.execute(
      sql`select to_jsonb(st) ->> 'agreement_form' as form, st.address
            from public.stores st
           where st.organization_id = ${orgId}::uuid and st.id = ${storeId}::uuid`,
    ),
  ) as Array<{ form: string | null; address: string | null }>;
  // Butikens ägare (Butiker → Butiksägare): bolaget som får ersättningen. Bara den här
  // butikens ägare, och bara bolagets egna uppgifter (inga andra butiker hos ägaren).
  const [ownerRow] = Array.from(
    await tx.execute(
      sql`select so.legal_name, so.org_number, so.vat_number, so.street_address,
                 so.postal_code, so.city
            from public.stores st
            join public.store_owners so
              on so.organization_id = st.organization_id and so.id = st.owner_id
           where st.organization_id = ${orgId}::uuid and st.id = ${storeId}::uuid`,
    ),
  ) as Array<{
    legal_name: string;
    org_number: string;
    vat_number: string | null;
    street_address: string | null;
    postal_code: string | null;
    city: string | null;
  }>;
  const agreementForm: AgreementForm | null =
    storeRow?.form === "oral" || storeRow?.form === "written" ? storeRow.form : null;
  // Betalda avräkningar för rapportens månader (bara läsning: avräkningarna ändras aldrig
  // härifrån). Beloppet som betalades, när det sparas skilt från avräkningens belopp. Också
  // senare avräkningar med en rättelse för en av rapportens månader: rättelsen räknas som
  // betald för sin månad, inte för avräkningens (paymentsFromSettlements).
  const firstMonth = period.start.slice(0, 7) as IsoMonth;
  const lastMonth = period.end.slice(0, 7) as IsoMonth;
  const paidRows = Array.from(
    await tx.execute(
      sql`select ss.paid_on::text as paid_on, ss.month::text as month,
                 coalesce((to_jsonb(ss) ->> 'paid_amount_ore')::bigint, ss.amount_ore) as amount_ore,
                 coalesce(to_jsonb(ss) -> 'corrections', '[]'::jsonb) as corrections
            from public.store_settlements ss
           where ss.organization_id = ${orgId}::uuid
             and ss.store_id = ${storeId}::uuid
             and ss.paid_on is not null
             and (ss.month between ${monthStart(firstMonth)}::date and ${period.end}::date
                  or exists (
                    select 1
                      from jsonb_array_elements(
                             case jsonb_typeof(to_jsonb(ss) -> 'corrections')
                               when 'array' then to_jsonb(ss) -> 'corrections'
                               else '[]'::jsonb end) c
                     where c ->> 'month' between ${firstMonth} and ${lastMonth}))
           order by ss.paid_on, ss.month`,
    ),
  ) as Array<{
    paid_on: string;
    month: string;
    amount_ore: string | number;
    corrections: unknown;
  }>;
  // Betalningar för en egen period (store_payments): delarna för rapportens månader, med
  // sina dagar. För en betald avräkning ingår de i det som betalades (paymentsFromSettlements).
  // En slutreglerad betalning räknas som det den täcker (settlements/advance.ts), samma belopp
  // som butiksportalen visar (settled_cover); butiken ser aldrig att den är slutreglerad.
  const advanceRows = Array.from(
    await tx.execute(
      sql`select p.paid_on::text as paid_on, part ->> 'month' as month,
                 part ->> 'start' as part_start, part ->> 'end' as part_end,
                 case
                   when coalesce((to_jsonb(p) ->> 'settled_in_full')::boolean, false)
                        and (to_jsonb(p) -> 'settled_cover') ? (part ->> 'month')
                     then ((to_jsonb(p) -> 'settled_cover') ->> (part ->> 'month'))::bigint
                   else (part ->> 'amountOre')::bigint
                 end as amount_ore,
                 (part ->> 'amountOre')::bigint as paid_part_ore
            from public.store_payments p
            cross join lateral jsonb_array_elements(p.parts) part
           where p.organization_id = ${orgId}::uuid
             and p.store_id = ${storeId}::uuid
             and part ->> 'month' between ${firstMonth} and ${lastMonth}
           order by p.paid_on, part ->> 'start', p.id`,
    ),
  ) as Array<{
    paid_on: string;
    month: string;
    part_start: string;
    part_end: string;
    amount_ore: string | number;
    paid_part_ore: string | number;
  }>;
  // Slutreglerat: en betald avräkning räknas som betald med det delarna täcker.
  const settledAdjust = new Map<string, number>();
  for (const r of advanceRows) {
    const d = Number(r.amount_ore) - Number(r.paid_part_ore);
    if (d !== 0) settledAdjust.set(r.month, (settledAdjust.get(r.month) ?? 0) + d);
  }
  // Avräkningens månad: rapporten räknar bara av det som gäller dess dagar (store-basis).
  const payments = paymentsFromSettlements(
    paidRows.map((r) => ({
      paidOn: r.paid_on as IsoDate,
      month: r.month.slice(0, 7) as IsoMonth,
      paidOre: Number(r.amount_ore) + (settledAdjust.get(r.month.slice(0, 7)) ?? 0),
      corrections: parseCorrections(r.corrections),
    })),
    firstMonth,
    lastMonth,
    advanceRows.map((r) => ({
      paidOn: r.paid_on.slice(0, 10) as IsoDate,
      month: r.month as IsoMonth,
      start: r.part_start as IsoDate,
      end: r.part_end as IsoDate,
      amountOre: Number(r.amount_ore),
    })),
  );
  const clean = (v: string | null) => (v && v.trim() ? v.trim() : null);
  const legalName = clean(company.companyName);
  return {
    rev: BASIS_REV,
    payer: {
      name: legalName ?? organization.name,
      legal: legalName !== null,
      orgNumber: clean(company.orgNumber),
      address: clean(company.companyAddress),
      vatNumber: settings.vatNumber,
      brand: brandOf(legalName, organization.name),
      ownsMachines: settings.reportOwnsMachines,
    },
    recipientAddress: clean(storeRow?.address ?? null),
    // Bara när butiken har en ägare: annars är rapporten densamma som förut, så att utkast
    // för butiker utan ägare inte blir gamla.
    ...(ownerRow ? { recipient: recipientOf(ownerRow) } : {}),
    agreementForm,
    // Ett muntligt avtal går före en kontraktsrad som står som undertecknad: rapporten
    // påstår då inget skriftligt avtal.
    contract:
      agreementForm === "oral"
        ? null
        : contractForPeriod(
            contracts.map((c) => ({
              title: c.title,
              validFrom: c.validFrom,
              validTo: c.validTo,
              terminatedOn: c.terminatedOn,
              template: c.template,
              signedOn: c.signedAt
                ? localDay(c.signedAt.toISOString(), organization.timeZone)
                : null,
            })),
            period,
          ),
    vatMode: settings.reportVatMode,
    vatRateBp: STORE_VAT_RATE_BP,
    vmb: settings.reportVmb,
    payments,
  };
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Verifikationsserie och första nummer för SIE-exporten enligt miljön:
 * REPORT_SIE_SERIES (standard "A") och REPORT_SIE_FIRST_NUMBER (standard 1, numret för
 * räkenskapsårets första underlag). Bestäms tillsammans med bokhållaren.
 */
export function sieSettingsFromEnv(env: Env = process.env): {
  series: string;
  firstNumber: number;
} {
  const series = env.REPORT_SIE_SERIES?.trim() || "A";
  const n = Number(env.REPORT_SIE_FIRST_NUMBER?.trim() || "1");
  return {
    series: /^[A-Za-z0-9]{1,10}$/.test(series) ? series : "A",
    firstNumber: Number.isSafeInteger(n) && n >= 1 ? n : 1,
  };
}

/**
 * Numreringen för månadens SIE-fil: fortsätter efter det senaste GODKÄNDA
 * bokföringsunderlaget för en tidigare månad i samma räkenskapsår och serie, så att två
 * månader som importeras till samma räkenskapsår inte får samma verifikationsnummer.
 * Utan ett sådant underlag börjar numreringen på REPORT_SIE_FIRST_NUMBER.
 */
export async function querySieNumbering(
  tx: Tx,
  orgId: string,
  month: IsoMonth,
  fiscalYear: Period,
  env: Env = process.env,
  /** Rapportens första dag (eget datum); standard månadens första dag. */
  before: IsoDate = monthStart(month),
): Promise<{ series: string; firstNumber: number }> {
  const conf = sieSettingsFromEnv(env);
  const rows = await tx
    .select({ snapshot: s.reports.dataSnapshot, periodStart: s.reports.periodStart })
    .from(s.reports)
    .innerJoin(
      s.reportApprovals,
      and(
        eq(s.reportApprovals.organizationId, s.reports.organizationId),
        eq(s.reportApprovals.reportId, s.reports.id),
      ),
    )
    .where(
      and(
        eq(s.reports.organizationId, orgId),
        eq(s.reports.kind, "accountant_statement"),
        gte(s.reports.periodStart, fiscalYear.start),
        lt(s.reports.periodStart, before),
      ),
    )
    .orderBy(desc(s.reports.periodStart), desc(s.reports.generatedAt));
  for (const r of rows) {
    let snap: ReturnType<typeof asSnapshot>;
    try {
      snap = asSnapshot(r.snapshot);
    } catch {
      continue;
    }
    if (snap.type !== "bokforing" || snap.sie.verificationSeries !== conf.series) continue;
    const last = snap.sieLastNumber ?? lastVerificationNumber(snap.report, snap.sie);
    if (last === null) continue;
    return { series: conf.series, firstNumber: Math.max(conf.firstNumber, last + 1) };
  }
  return conf;
}

/** Allt `buildSnapshot` behöver för en rapport. */
export async function loadSnapshotInput(tx: Tx, args: LoadArgs): Promise<SnapshotInput> {
  const orgId = args.organizationId;
  const period = args.period ?? { start: monthStart(args.month), end: monthEnd(args.month) };
  const window =
    args.orderWindow ?? (args.period ? rangeOrderWindow(args.period) : orderWindow(args.month));
  const today = args.now.slice(0, 10);

  const [organization, settings, titles, placements, stores, prices, agreements, orders, refunds] =
    await Promise.all([
      queryOrganization(tx, orgId),
      querySettings(tx, orgId),
      queryTitles(tx, orgId),
      queryEffectivePlacements(tx, orgId),
      queryStores(tx, orgId),
      queryPrices(tx, orgId),
      queryAgreements(tx, orgId),
      queryReportOrders(tx, orgId, window),
      queryPeriodRefunds(tx, orgId, window),
    ]);
  const inPeriod = (o: ReportOrder) =>
    o.businessDate >= period.start && o.businessDate <= period.end;
  const ordersWithoutTitle = orders.filter((o) => inPeriod(o) && o.unlinkedTitle).length;
  const machines = await queryMachines(tx, orgId, placements, today);
  const historyStart = await queryFirstOrderDate(tx, orgId);

  const sources: ReportSources = {
    orders: orders.map((o) => ({
      id: o.id,
      externalId: o.externalId,
      titleId: o.titleId,
      machineId: o.machineId,
      businessDate: o.businessDate,
      amountOre: o.amountOre,
    })),
    prices,
    agreements,
    // Vinstdelningen drar återbetalningarna från butikens försäljning.
    refunds: refunds.map((r) => ({
      machineId: r.machineId,
      refundedOn: r.refundedOn,
      amountOre: r.amountOre,
    })),
    placements: placements.map((p) => ({
      machineId: p.machineId,
      storeId: p.storeId,
      from: p.from,
      to: p.to,
    })),
    settings: {
      vatRateBp: settings.vatRateBp,
      cardFeeBp: settings.cardFeeBp,
      ...(settings.cardFeeRates ? { cardFeeRates: settings.cardFeeRates } : {}),
    },
    stores: stores.map((x) => ({ id: x.id, name: x.name })),
    machines: machines.map((m) => ({ id: m.id, name: m.name, code: m.code })),
    titles: [
      ...titles.map((t) => ({ id: t.id, name: t.name })),
      ...(orders.some((o) => o.unlinkedTitle)
        ? [{ id: UNLINKED_TITLE_ID, name: UNLINKED_TITLE_NAME }]
        : []),
    ],
  };

  const input: SnapshotInput = {
    type: args.type,
    month: args.month,
    period: args.period ?? null,
    organization,
    sources,
    generatedAt: args.now,
    historyStart,
    ordersWithoutTitle,
  };

  // Det butiksrapporten behöver utöver det gemensamma: service, valet "Visa detaljer" och
  // underlaget för bokföringen. Samma för en butik i den samlade rapporten.
  const forStore = async (storeId: string, greeting: string | null): Promise<SnapshotInput> => {
    const onDay = (machineId: string | null, date: IsoDate) =>
      machineId !== null &&
      placements.some(
        (p) =>
          p.machineId === machineId &&
          p.storeId === storeId &&
          p.from <= date &&
          (p.to === null || p.to >= date),
      );
    const storeOrders = orders.filter(inPeriod);
    const busy = busiestWindow(
      storeOrders
        .filter((o) => onDay(o.machineId, o.businessDate))
        .flatMap((o) => (o.orderedAt ? [o.orderedAt] : [])),
      organization.timeZone,
    );
    const refills = refillSummary(await queryStoreRefillDates(tx, orgId, storeId, period));
    const storeService: StoreService = {
      refills,
      busiest: busy.text,
      busiestOrders: busy.orders,
    };
    // Butikens val "Visa detaljer i rapporten", läst nu och sparat i ögonblicksbilden.
    const [setting] = await tx
      .select({ details: s.stores.reportDetails })
      .from(s.stores)
      .where(and(eq(s.stores.organizationId, orgId), eq(s.stores.id, storeId)));
    return {
      ...input,
      type: "butik",
      storeId,
      greeting,
      storeService,
      storeDetails: setting?.details === true,
      storeBasis: await queryStoreBasis(tx, organization, storeId, period),
    };
  };

  switch (args.type) {
    case "butik": {
      if (!args.storeId) return { ...input, storeId: null };
      return forStore(args.storeId, args.greeting ?? null);
    }
    case "samlad": {
      if (!args.ownerId) return input;
      const group = await queryStoreGroup(tx, orgId, args.ownerId);
      if (!group) return input;
      const placed = new Set(storesPlacedIn(placements, period));
      const wanted = args.storeIds ? new Set(args.storeIds) : null;
      const ids = group.storeIds.filter((id) => placed.has(id) && (!wanted || wanted.has(id)));
      const groupStores: SnapshotInput[] = [];
      for (const id of ids) groupStores.push(await forStore(id, null));
      return { ...input, greeting: args.greeting ?? null, company: group.company, groupStores };
    }
    case "bokforing": {
      const ledgerAccounts = await queryLedgerAccounts(tx, orgId);
      const fiscal = fiscalYearOf(args.month, settings.fiscalYearStartMonth);
      return {
        ...input,
        ledgerAccounts,
        fiscalYearStartMonth: settings.fiscalYearStartMonth,
        sieSeries: await querySieNumbering(
          tx,
          orgId,
          args.month,
          fiscal,
          process.env,
          period.start,
        ),
      };
    }
    case "delagare": {
      const [owners, stockEvents] = await Promise.all([
        queryOwnersOn(tx, orgId, period.end),
        queryStockEventsUntil(tx, orgId, period.end),
      ]);
      return { ...input, owners, stockEvents, comment: args.comment ?? null };
    }
  }
}

/**
 * Butiksägaren som bolag (mottagaren av den samlade rapporten) och dess aktiva butiker i
 * namnordning. Läst som användaren (RLS). null = ingen sådan ägare i organisationen.
 */
export async function queryStoreGroup(
  tx: Tx,
  orgId: string,
  ownerId: string,
): Promise<{ company: GroupCompany; storeIds: string[] } | null> {
  const [row] = await tx
    .select({
      id: s.storeOwners.id,
      legalName: s.storeOwners.legalName,
      orgNumber: s.storeOwners.orgNumber,
      vatNumber: s.storeOwners.vatNumber,
      streetAddress: s.storeOwners.streetAddress,
      postalCode: s.storeOwners.postalCode,
      city: s.storeOwners.city,
      contactName: s.storeOwners.contactName,
      email: s.storeOwners.email,
      invoiceEmail: s.storeOwners.invoiceEmail,
    })
    .from(s.storeOwners)
    .where(and(eq(s.storeOwners.organizationId, orgId), eq(s.storeOwners.id, ownerId)));
  if (!row) return null;
  const stores = await tx
    .select({ id: s.stores.id })
    .from(s.stores)
    .where(
      and(
        eq(s.stores.organizationId, orgId),
        eq(s.stores.ownerId, ownerId),
        isNull(s.stores.archivedAt),
      ),
    )
    .orderBy(asc(s.stores.name), asc(s.stores.id));
  const clean = (v: string | null) => (v && v.trim() ? v.trim() : null);
  const place = [clean(row.postalCode), clean(row.city)].filter(Boolean).join(" ");
  const address = [clean(row.streetAddress), place || null].filter(Boolean).join(", ") || null;
  return {
    company: {
      id: row.id,
      name: row.legalName.trim(),
      orgNumber: row.orgNumber,
      vatNumber: clean(row.vatNumber),
      address,
      contactName: clean(row.contactName),
      email: clean(row.email),
      invoiceEmail: clean(row.invoiceEmail),
    },
    storeIds: stores.map((x) => x.id),
  };
}

/** Butiker som hade en automat placerad någon dag under månaden. */
export function storesPlacedIn(
  placements: readonly { storeId: string; from: IsoDate; to: IsoDate | null }[],
  period: Period,
): string[] {
  const ids = new Set<string>();
  for (const p of placements) {
    if (p.from <= period.end && (p.to === null || p.to >= period.start)) ids.add(p.storeId);
  }
  return [...ids].sort();
}
