/**
 * Frågorna bakom de gemensamma laddarna. Varje funktion tar en transaktion som redan
 * kör som användaren (withUserDb/withUserDbFor, alltså med RLS) och organisationens id.
 * Ingen funktion här kontrollerar roller; det gör loaders.ts innan den anropar dem.
 * RLS är det andra lagret: en påfyllare som ändå kom hit får tomma resultat för order,
 * priser, avtal och inställningar.
 *
 * Ingen ekonomilogik: frågorna hämtar och formar rader, beräkningarna görs i @/domain.
 */

import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";

import type { SignableContract } from "@/analytics/contracts";
import type { SyncSourceFacts } from "@/analytics/watch";
import { syncFactsOf, type SyncSourceRow } from "@/analytics/watch/data-status";
import type { AlertRef, AnalyticsOrder, ReportDraftRef } from "@/analytics/todos";
import type { Tx } from "@/db/client";
import * as s from "@/db/schema";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@/i18n/locale";
import { storeNameLabel } from "@/lib/format";
import { machineLookOf } from "@/lib/machine-look";
import { cardProviderOf } from "@/lib/card-provider";
import { toSafeInteger } from "@/db/types";
import { reportStatuses, type DeliveryStatus } from "@/server/reports/status";
import {
  DEFAULT_TARGET_MARGIN_BP,
  parseCardFeeHistory,
  type IsoDate,
  type MachineInvestment,
  type MysteryRecipeRef,
  type Period,
  type PurchasePrice,
  type StoreAgreement,
} from "@/domain";
import type { Refund } from "@/domain/refunds";

import { placementsFromFirstSale } from "./placements";
import type {
  DataScope,
  MachineRecord,
  OrgSettings,
  OwnerRecord,
  PlacementRecord,
  SalesCountRow,
  StockRow,
  StoreRecord,
  TitleRecord,
} from "./types";
import { scopeStoreIds } from "./scope";

export const DEFAULT_SETTINGS: OrgSettings = {
  vatRateBp: 0,
  cardFeeBp: 0,
  fiscalYearStartMonth: 1,
};

// ---------------------------------------------------------------------------
// Testköp (20261105070000_testkop.sql)
// ---------------------------------------------------------------------------

/**
 * Ordern räknas: den är inte markerad som testköp. Varje fråga som summerar eller
 * räknar order för ekonomin (intäkt, vinst, butikens andel, avräkning, bokföring,
 * rapporter, prognos, "saknar inköpspris") tar med villkoret. Ordern finns kvar och
 * syns i Order med etiketten "Testköp".
 */
export function countedOrder(alias = "o"): SQL {
  return sql`${sql.identifier(alias)}.test_purchase_at is null`;
}

/** Samma villkor för Drizzles query builder (tabellen s.orders). */
export const COUNTED_ORDER: SQL = isNull(s.orders.testPurchaseAt);

function iso(d: Date | null): string | null {
  return d ? d.toISOString() : null;
}

/**
 * Automaten stod i butiken på dagen `dateColumn`: placeringen som gällde den dagen ligger
 * i butiken, eller dagen är före automatens första placering och den ligger i butiken.
 *
 * Det senare är vanligt: automaten läggs upp (och placeras) samma dag som den kopplas
 * till Binderlab, medan försäljningen som importeras från automatleverantören går
 * längre tillbaka. Den försäljningen hör till butiken där automaten först ställdes
 * (samma regel som effectivePlacements i ./placements.ts). Utan den visade butiksfiltret
 * ingenting för en ny automat.
 */
function placedInStore(
  machineColumn: SQL,
  dateColumn: SQL,
  orgId: string,
  storeIds: readonly string[],
): SQL {
  // En butik eller en butiksägares butiker. En automat står i en butik per dag, så en
  // ägares försäljning är summan av butikernas. Inga butiker (ägare utan butiker): inget.
  if (storeIds.length === 0) return sql`false`;
  const stores = sql.join(
    storeIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`exists (
    select 1 from public.machine_placements mp
    where mp.organization_id = ${orgId}::uuid
      and mp.store_id in (${stores})
      and mp.machine_id = ${machineColumn}
      and (
        (mp.valid_from <= ${dateColumn}
          and (mp.valid_to is null or mp.valid_to >= ${dateColumn}))
        or (${dateColumn} < mp.valid_from
          and not exists (
            select 1 from public.machine_placements earlier
            where earlier.organization_id = mp.organization_id
              and earlier.machine_id = mp.machine_id
              and earlier.valid_from < mp.valid_from
          ))
      )
  )`;
}

// ---------------------------------------------------------------------------
// Profil och inställningar
// ---------------------------------------------------------------------------

export async function queryDisplayName(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<string | null> {
  return (await queryProfile(tx, orgId, userId)).displayName;
}

/**
 * Visningsnamnet (null om det saknas), språket ('sv' om profilen saknas) och personens
 * sparade val i vyknappen "Visa butikernas andel" (null = inget valt).
 */
export async function queryProfile(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<{ displayName: string | null; locale: Locale; storeShareView: boolean | null }> {
  const rows = await tx
    .select({
      displayName: s.profiles.displayName,
      locale: s.profiles.locale,
      storeShareView: s.profiles.storeShareView,
    })
    .from(s.profiles)
    .where(
      and(
        eq(s.profiles.organizationId, orgId),
        eq(s.profiles.userId, userId),
        isNull(s.profiles.anonymizedAt),
      ),
    )
    .limit(1);
  const name = rows[0]?.displayName?.trim();
  const locale = rows[0]?.locale;
  return {
    displayName: name ? name : null,
    locale: isLocale(locale) ? locale : DEFAULT_LOCALE,
    storeShareView: rows[0]?.storeShareView ?? null,
  };
}

/** Inställningarna (standardvärden om raden saknas). Påfyllaren kan inte läsa dem (RLS). */
export async function querySettings(tx: Tx, orgId: string): Promise<OrgSettings> {
  const rows = await tx
    .select({
      vatRateBp: s.organizationSettings.vatRateBp,
      cardFeeBp: s.organizationSettings.cardFeeBp,
      cardFeeHistory: s.organizationSettings.cardFeeHistory,
      fiscalYearStartMonth: s.organizationSettings.fiscalYearStartMonth,
    })
    .from(s.organizationSettings)
    .where(eq(s.organizationSettings.organizationId, orgId))
    .limit(1);
  const row = rows[0];
  if (!row) return DEFAULT_SETTINGS;
  // Kortavgiften med startdatum: tom lista = en sats för alla datum (cardFeeBp).
  const cardFeeRates = parseCardFeeHistory(row.cardFeeHistory);
  return {
    vatRateBp: row.vatRateBp,
    cardFeeBp: row.cardFeeBp,
    fiscalYearStartMonth: row.fiscalYearStartMonth,
    ...(cardFeeRates.length > 0 ? { cardFeeRates } : {}),
  };
}

/** Antal aktiva automater per organisation (för organisationsväxlaren). */
export async function queryMachineCountsByOrg(
  tx: Tx,
  orgIds: readonly string[],
): Promise<Map<string, number>> {
  if (orgIds.length === 0) return new Map();
  const rows = await tx
    .select({ orgId: s.machines.organizationId, n: sql<number>`count(*)::int` })
    .from(s.machines)
    .where(and(inArray(s.machines.organizationId, [...orgIds]), isNull(s.machines.archivedAt)))
    .groupBy(s.machines.organizationId);
  return new Map(rows.map((r) => [r.orgId, Number(r.n)]));
}

// ---------------------------------------------------------------------------
// Stamdata (alla roller)
// ---------------------------------------------------------------------------

/**
 * Mystery pack: omgångens storlek i gällande innehåll (senaste versionen i mystery_recipes)
 * för en egen produkt, annars null. Uttryck mot titeltabellen med aliaset `alias`.
 */
export function mysteryBatchSql(alias = "t"): SQL {
  const t = sql.identifier(alias);
  return sql`(case when ${t}.own_product then (select r.batch_size from public.mystery_recipes r
    where r.organization_id = ${t}.organization_id and r.title_id = ${t}.id
    order by r.version desc limit 1) end)`;
}

/**
 * Mystery packs: gällande innehåll (senaste versionen) per aktiv egen produkt, med delarna
 * i innehållets ordning. För kalkylen (kostnad per pack) och punkten om fel inköpspris.
 */
export async function queryMysteryRecipeRefs(tx: Tx, orgId: string): Promise<MysteryRecipeRef[]> {
  const result = await tx.execute(
    sql`select r.title_id::text as title_id, r.batch_size,
               coalesce((select jsonb_agg(jsonb_build_object(
                           'titleId', i.component_title_id, 'quantity', i.quantity)
                           order by i.position)
                         from public.mystery_recipe_items i
                         where i.organization_id = r.organization_id and i.recipe_id = r.id),
                        '[]'::jsonb) as items
        from public.mystery_recipes r
        join public.titles t on t.organization_id = r.organization_id and t.id = r.title_id
        where r.organization_id = ${orgId}::uuid
          and t.own_product and t.archived_at is null and t.merged_into_id is null
          and r.version = (select max(r2.version) from public.mystery_recipes r2
                           where r2.organization_id = r.organization_id
                             and r2.title_id = r.title_id)
        order by r.title_id`,
  );
  return (Array.from(result) as Record<string, unknown>[]).map((r) => {
    const raw: unknown = typeof r.items === "string" ? JSON.parse(r.items) : r.items;
    const items = Array.isArray(raw) ? (raw as { titleId: string; quantity: number }[]) : [];
    return {
      titleId: String(r.title_id),
      batchSize: Number(r.batch_size),
      items: items.map((i) => ({ titleId: String(i.titleId), quantity: Number(i.quantity) })),
    };
  });
}

/** Prisråd: organisationens mål för marginalen (bp). Standard 25 % när raden saknas. */
export async function queryTargetMarginBp(tx: Tx, orgId: string): Promise<number> {
  const rows = await tx
    .select({ bp: s.organizationSettings.targetMarginBp })
    .from(s.organizationSettings)
    .where(eq(s.organizationSettings.organizationId, orgId))
    .limit(1);
  return rows[0]?.bp ?? DEFAULT_TARGET_MARGIN_BP;
}

export async function queryTitles(tx: Tx, orgId: string): Promise<TitleRecord[]> {
  const rows = await tx
    .select({
      id: s.titles.id,
      name: s.titles.name,
      series: s.titles.series,
      mergedIntoId: s.titles.mergedIntoId,
      archivedAt: s.titles.archivedAt,
      ownProduct: s.titles.ownProduct,
      mysteryBatchSize: sql<number | null>`${mysteryBatchSql("titles")}`,
    })
    .from(s.titles)
    .where(eq(s.titles.organizationId, orgId))
    .orderBy(asc(s.titles.name), asc(s.titles.id));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    series: r.series,
    mergedIntoId: r.mergedIntoId,
    archived: r.archivedAt !== null || r.mergedIntoId !== null,
    ownProduct: r.ownProduct,
    mysteryBatchSize: r.mysteryBatchSize === null ? null : Number(r.mysteryBatchSize),
  }));
}

export async function queryPlacements(tx: Tx, orgId: string): Promise<PlacementRecord[]> {
  const rows = await tx
    .select({
      id: s.machinePlacements.id,
      machineId: s.machinePlacements.machineId,
      storeId: s.machinePlacements.storeId,
      from: s.machinePlacements.validFrom,
      to: s.machinePlacements.validTo,
    })
    .from(s.machinePlacements)
    .where(eq(s.machinePlacements.organizationId, orgId))
    .orderBy(asc(s.machinePlacements.machineId), asc(s.machinePlacements.validFrom));
  return rows;
}

/** Första försäljningsdagen per automat (testköp räknas inte). */
export async function queryFirstSaleByMachine(
  tx: Tx,
  orgId: string,
): Promise<Map<string, IsoDate>> {
  const rows = Array.from(
    await tx.execute(sql`
      select o.machine_id, min(o.business_date)::text as first_day
      from public.orders o
      where o.organization_id = ${orgId}::uuid and o.machine_id is not null
        and o.test_purchase_at is null
      group by o.machine_id`),
  ) as { machine_id: string; first_day: string }[];
  return new Map(rows.map((r) => [String(r.machine_id), r.first_day.slice(0, 10) as IsoDate]));
}

/**
 * Placeringarna som pengarna räknas med (avräkning, butiksrapport, bokföring, och vilka
 * butiker som ska ha en avräkning): en automats första placering gäller också dagarna före
 * den, tillbaka till automatens första försäljning. Samma regel som panelen
 * (effectivePlacements i ./placements.ts och placedInStore ovan), se docs/berakningar.md
 * avsnitt 2. queryPlacements ger placeringarna som de är sparade (för att visa och ändra).
 */
export async function queryEffectivePlacements(tx: Tx, orgId: string): Promise<PlacementRecord[]> {
  const [placements, firstSale] = await Promise.all([
    queryPlacements(tx, orgId),
    queryFirstSaleByMachine(tx, orgId),
  ]);
  return placementsFromFirstSale(placements, firstSale);
}

/** Automaterna, med butiken de står i `today` (aktuell placering). */
export async function queryMachines(
  tx: Tx,
  orgId: string,
  placements: readonly PlacementRecord[],
  today: IsoDate,
): Promise<MachineRecord[]> {
  const rows = await tx
    .select({
      id: s.machines.id,
      code: s.machines.code,
      name: s.machines.name,
      serial: s.machines.serial,
      activeFrom: s.machines.activeFrom,
      activeTo: s.machines.activeTo,
      isExample: s.machines.isExample,
      archivedAt: s.machines.archivedAt,
      appearance: s.machines.appearance,
      paymentProvider: s.machines.paymentProvider,
      isTest: s.machines.isTest,
    })
    .from(s.machines)
    .where(eq(s.machines.organizationId, orgId))
    .orderBy(asc(s.machines.code), asc(s.machines.id));
  const current = new Map<string, string>();
  for (const p of placements) {
    if (p.from <= today && (p.to === null || p.to >= today)) current.set(p.machineId, p.storeId);
  }
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    serial: r.serial,
    activeFrom: r.activeFrom,
    activeTo: r.activeTo,
    isExample: r.isExample,
    archived: r.archivedAt !== null,
    appearance: machineLookOf(r.appearance),
    paymentProvider: cardProviderOf(r.paymentProvider),
    isTest: r.isTest,
    storeId: current.get(r.id) ?? null,
  }));
}

export async function queryStores(tx: Tx, orgId: string): Promise<StoreRecord[]> {
  const rows = await tx
    .select({
      id: s.stores.id,
      name: s.stores.name,
      address: s.stores.address,
      contactName: s.stores.contactName,
      email: s.stores.email,
      phone: s.stores.phone,
      isExample: s.stores.isExample,
      archivedAt: s.stores.archivedAt,
      city: s.stores.city,
    })
    .from(s.stores)
    .where(eq(s.stores.organizationId, orgId))
    .orderBy(asc(s.stores.name), asc(s.stores.id));
  return rows.map(({ archivedAt, ...r }) => displayStore({ ...r, archived: archivedAt !== null }));
}

/**
 * Butiken som den visas: orten i namnet med stor bokstav ("Söt och salt alingsås" i
 * alingsås → "Söt och salt Alingsås", src/lib/format.ts). Orten används bara till det och
 * följer inte med; det sparade namnet ändras inte.
 */
function displayStore<T extends { name: string; city?: string | null }>(r: T): Omit<T, "city"> {
  const { city, ...rest } = r;
  return { ...rest, name: storeNameLabel(r.name, city) };
}

interface MasterRow {
  readonly titles: TitleRecord[];
  readonly placements: PlacementRecord[];
  readonly stores: StoreRecord[];
  readonly owners: OwnerRecord[];
  readonly machines: Array<Omit<MachineRecord, "storeId">>;
}

/**
 * Titlar, placeringar, butiker och automater (med butiken de står i `today`) i EN fråga,
 * med samma fält och ordning som queryTitles, queryPlacements, queryStores och
 * queryMachines. Varje fråga kostar två rundresor mot databasen genom
 * transaktionspoolern (prepare: false), så fyra frågor blev åtta.
 */
export async function queryMasterData(
  tx: Tx,
  orgId: string,
  today: IsoDate,
): Promise<{
  titles: TitleRecord[];
  placements: PlacementRecord[];
  stores: StoreRecord[];
  machines: MachineRecord[];
  owners: OwnerRecord[];
}> {
  const rows = (await tx.execute(sql`
    select
      (select coalesce(json_agg(json_build_object(
          'id', t.id, 'name', t.name, 'series', t.series, 'mergedIntoId', t.merged_into_id,
          'archived', t.archived_at is not null or t.merged_into_id is not null,
          'ownProduct', t.own_product,
          'mysteryBatchSize', ${mysteryBatchSql("t")}
        ) order by t.name, t.id), '[]'::json)
        from public.titles t where t.organization_id = ${orgId}::uuid) as titles,
      (select coalesce(json_agg(json_build_object(
          'id', p.id, 'machineId', p.machine_id, 'storeId', p.store_id,
          'from', p.valid_from, 'to', p.valid_to
        ) order by p.machine_id, p.valid_from), '[]'::json)
        from public.machine_placements p where p.organization_id = ${orgId}::uuid) as placements,
      (select coalesce(json_agg(json_build_object(
          'id', st.id, 'name', st.name, 'address', st.address, 'contactName', st.contact_name,
          'email', st.email, 'phone', st.phone, 'isExample', st.is_example,
          'archived', st.archived_at is not null, 'ownerId', st.owner_id, 'city', st.city
        ) order by st.name, st.id), '[]'::json)
        from public.stores st where st.organization_id = ${orgId}::uuid) as stores,
      (select coalesce(json_agg(json_build_object(
          'id', so.id, 'name', so.legal_name, 'archived', so.archived_at is not null
        ) order by so.legal_name, so.id), '[]'::json)
        from public.store_owners so where so.organization_id = ${orgId}::uuid) as owners,
      (select coalesce(json_agg(json_build_object(
          'id', m.id, 'code', m.code, 'name', m.name, 'serial', m.serial,
          'activeFrom', m.active_from, 'activeTo', m.active_to, 'isExample', m.is_example,
          'archived', m.archived_at is not null, 'appearance', m.appearance,
          'paymentProvider', m.payment_provider, 'isTest', m.is_test
        ) order by m.code, m.id), '[]'::json)
        from public.machines m where m.organization_id = ${orgId}::uuid) as machines
  `)) as unknown as Iterable<MasterRow>;
  const row = [...rows][0];
  const placements = row?.placements ?? [];
  const current = new Map<string, string>();
  for (const p of placements) {
    if (p.from <= today && (p.to === null || p.to >= today)) current.set(p.machineId, p.storeId);
  }
  return {
    titles: row?.titles ?? [],
    placements,
    stores: (row?.stores ?? []).map(displayStore),
    machines: (row?.machines ?? []).map((m) => ({
      ...m,
      appearance: machineLookOf(m.appearance),
      paymentProvider: cardProviderOf(m.paymentProvider),
      storeId: current.get(m.id) ?? null,
    })),
    owners: row?.owners ?? [],
  };
}

// ---------------------------------------------------------------------------
// Ekonomi (bara ägare, admin och läsare; RLS ger påfyllaren tomma resultat)
// ---------------------------------------------------------------------------

/**
 * Inköpspriserna med pris mot kund. Pris mot kund läses bara av butikens andel vid
 * vinstdelning från CUSTOMER_PRICE_SHARE_FROM (src/domain/profit-split.ts); allt annat räknar
 * på unit_cost_ore.
 */
export async function queryPrices(tx: Tx, orgId: string): Promise<PurchasePrice[]> {
  return tx
    .select({
      titleId: s.purchasePrices.titleId,
      unitCostOre: s.purchasePrices.unitCostOre,
      validFrom: s.purchasePrices.validFrom,
      customerPriceOre: s.purchasePrices.customerPriceOre,
    })
    .from(s.purchasePrices)
    .where(eq(s.purchasePrices.organizationId, orgId))
    .orderBy(asc(s.purchasePrices.titleId), asc(s.purchasePrices.validFrom));
}

export async function queryAgreements(tx: Tx, orgId: string): Promise<StoreAgreement[]> {
  return tx
    .select({
      storeId: s.storeAgreements.storeId,
      validFrom: s.storeAgreements.validFrom,
      validTo: s.storeAgreements.validTo,
      commissionBp: s.storeAgreements.commissionBp,
      monthlyRentOre: s.storeAgreements.monthlyRentOre,
      commissionBase: s.storeAgreements.commissionBase,
      lossTreatment: s.storeAgreements.lossTreatment,
      vmbBeforeSplit: s.storeAgreements.vmbBeforeSplit,
    })
    .from(s.storeAgreements)
    .where(eq(s.storeAgreements.organizationId, orgId))
    .orderBy(asc(s.storeAgreements.storeId), asc(s.storeAgreements.validFrom));
}

/** Antal fasta kostnader som inte är arkiverade (för vilka kostnadsrader sidorna visar). */
export async function queryActiveFixedCostCount(tx: Tx, orgId: string): Promise<number> {
  const rows = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(s.fixedCosts)
    .where(and(eq(s.fixedCosts.organizationId, orgId), isNull(s.fixedCosts.archivedAt)));
  return Number(rows[0]?.n ?? 0);
}

export async function queryInvestments(tx: Tx, orgId: string): Promise<MachineInvestment[]> {
  const rows = await tx
    .select({
      machineId: s.machineInvestments.machineId,
      kind: s.machineInvestments.kind,
      amountOre: s.machineInvestments.amountOre,
      date: s.machineInvestments.investedOn,
      depreciationMonths: s.machineInvestments.depreciationMonths,
    })
    .from(s.machineInvestments)
    .where(eq(s.machineInvestments.organizationId, orgId))
    .orderBy(asc(s.machineInvestments.investedOn), asc(s.machineInvestments.id));
  return rows;
}

/** En order utan titel (titleId är ""), med varans namn från källan. */
export interface UntitledOrder extends AnalyticsOrder {
  readonly rawTitle: string | null;
}

export interface OrderQueryResult {
  readonly orders: AnalyticsOrder[];
  readonly withoutTitle: number;
  /** Samma order som rader (titleId är ""): "Sålt i dag" visar dem med namnet från källan. */
  readonly untitled: readonly UntitledOrder[];
}

/** Villkoren för order (alias o) i [start, end] med filtret (butik eller automat). */
function orderConditions(orgId: string, range: Period, scope: DataScope): SQL[] {
  const conditions: SQL[] = [
    sql`o.organization_id = ${orgId}::uuid`,
    sql`o.business_date >= ${range.start}::date`,
    sql`o.business_date <= ${range.end}::date`,
    countedOrder(),
  ];
  if (scope.machineId) conditions.push(sql`o.machine_id = ${scope.machineId}::uuid`);
  const storeIds = scopeStoreIds(scope);
  if (storeIds) {
    conditions.push(placedInStore(sql`o.machine_id`, sql`o.business_date`, orgId, storeIds));
  }
  return conditions;
}

/**
 * Senaste affärsdagen med en order (med titel) i [start, end] och filtret, eller null.
 * En fråga i stället för att läsa alla order (Lönsamhetens tomma läge).
 */
export async function queryLastOrderDate(
  tx: Tx,
  orgId: string,
  range: Period,
  scope: DataScope,
): Promise<IsoDate | null> {
  const conditions = [...orderConditions(orgId, range, scope), sql`o.title_id is not null`];
  const rows = (await tx.execute(sql`
    select max(o.business_date)::text as last
    from public.orders o
    where ${sql.join(conditions, sql` and `)}
  `)) as unknown as Iterable<{ last: string | null }>;
  return [...rows][0]?.last ?? null;
}

/** Organisationerna där användaren är medlem, med antal aktiva automater. */
export interface OrganizationWithMachines {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly timezone: string;
  readonly role: string;
  readonly machines: number;
}

/**
 * Som listOrganizationsFor (@/server/access) och queryMachineCountsByOrg i EN fråga:
 * organisationsväxlaren behöver båda vid varje sidladdning.
 */
export async function queryOrganizationsWithMachines(tx: Tx): Promise<OrganizationWithMachines[]> {
  const rows = (await tx.execute(sql`
    select o.id, o.name, o.slug::text as slug, o.timezone, m.role::text as role,
           (select count(*)::int from public.machines ma
             where ma.organization_id = o.id and ma.archived_at is null) as machines
    from public.memberships m
    join public.organizations o on o.id = m.organization_id
    where m.user_id = (select auth.uid()) and o.archived_at is null
    order by m.created_at, o.name
  `)) as unknown as Iterable<Record<string, unknown>>;
  return [...rows].map((r) => ({
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug),
    timezone: String(r.timezone),
    role: String(r.role),
    machines: Number(r.machines ?? 0),
  }));
}

/**
 * Order med affärsdatum i [start, end], filtrerade på butik (automatens placering den
 * dagen) eller automat. Order utan titel räknas men tas inte med (de kan inte prissättas).
 * Testköp tas aldrig med (orderConditions): allt som byggs på laddarna (Hem, Lönsamhet,
 * Automater, Butiker, Ekonomi, bokföring, prognos, Att göra, AI-assistenten) räknar dem inte.
 */
export async function queryOrders(
  tx: Tx,
  orgId: string,
  range: Period,
  scope: DataScope,
): Promise<OrderQueryResult> {
  const conditions = orderConditions(orgId, range, scope);
  // Rå SQL i stället för Drizzles select: med 100 000 order är det radernas omvandling
  // som tar tid. Tidpunkten formateras i databasen precis som Date.toISOString()
  // (UTC, millisekunder, "Z"), och beloppet kontrolleras som säkert heltal som i schemat.
  const rows = (await tx.execute(sql`
    select o.id, o.external_id, o.title_id, o.machine_id,
           case when o.title_id is null then o.raw_title end as raw_title,
           o.business_date::text as business_date, o.amount_ore,
           to_char(o.ordered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ordered_at
    from public.orders o
    where ${sql.join(conditions, sql` and `)}
    order by o.ordered_at, o.id
  `)) as unknown as Iterable<OrderRow>;
  const orders: AnalyticsOrder[] = [];
  const untitled: UntitledOrder[] = [];
  for (const r of rows) {
    const order = {
      id: r.id,
      externalId: r.external_id,
      titleId: r.title_id ?? "",
      machineId: r.machine_id,
      businessDate: r.business_date,
      amountOre: toSafeInteger(r.amount_ore),
      orderedAt: r.ordered_at,
    };
    if (r.title_id === null) untitled.push({ ...order, rawTitle: r.raw_title });
    else orders.push(order);
  }
  return { orders, withoutTitle: untitled.length, untitled };
}

interface OrderRow {
  readonly id: string;
  readonly external_id: string;
  readonly title_id: string | null;
  readonly raw_title: string | null;
  readonly machine_id: string | null;
  readonly business_date: string;
  readonly amount_ore: string | number;
  readonly ordered_at: string;
}

/** Första affärsdagen med en order (testköp räknas inte), eller null. */
export async function queryFirstOrderDate(tx: Tx, orgId: string): Promise<IsoDate | null> {
  const rows = await tx
    .select({ first: sql<string | null>`min(${s.orders.businessDate})::text` })
    .from(s.orders)
    .where(and(eq(s.orders.organizationId, orgId), COUNTED_ORDER));
  return rows[0]?.first ?? null;
}

// ---------------------------------------------------------------------------
// Lager och försäljning i antal (alla roller)
// ---------------------------------------------------------------------------

/** Första affärsdagen med en försäljning i lagret, eller null (för påfyllare). */
export async function queryFirstSaleDate(tx: Tx, orgId: string): Promise<IsoDate | null> {
  const rows = await tx
    .select({ first: sql<string | null>`min(${s.stockEvents.businessDate})::text` })
    .from(s.stockEvents)
    .where(and(eq(s.stockEvents.organizationId, orgId), eq(s.stockEvents.kind, "sale")));
  return rows[0]?.first ?? null;
}

/**
 * Sant när radens saldo är känt: platsen har inventerats (i Binderlab eller av Awish-synken)
 * eller fyllts på. Bara försäljning ger inget känt saldo (Lager visar "Saldo okänt"), så
 * påfyllningsregeln, Att göra, Drift och larmen räknar inte sådana rader som tomma.
 */
export function isKnownStock(r: {
  readonly lastRestockedAt: string | null;
  readonly lastCountedAt: string | null;
}): boolean {
  return r.lastRestockedAt !== null || r.lastCountedAt !== null;
}

export async function queryStock(tx: Tx, orgId: string): Promise<StockRow[]> {
  const levels = await tx
    .select({
      locationId: s.stockLevels.locationId,
      titleId: s.stockLevels.titleId,
      quantity: s.stockLevels.quantity,
      lastCountedAt: s.stockLevels.lastCountedAt,
      lastEventAt: s.stockLevels.lastEventAt,
      locationName: s.stockLocations.name,
      locationKind: s.stockLocations.kind,
      isCentral: s.stockLocations.isCentral,
      machineId: s.stockLocations.machineId,
    })
    .from(s.stockLevels)
    .innerJoin(
      s.stockLocations,
      and(
        eq(s.stockLocations.id, s.stockLevels.locationId),
        eq(s.stockLocations.organizationId, s.stockLevels.organizationId),
      ),
    )
    .where(and(eq(s.stockLevels.organizationId, orgId), isNull(s.stockLocations.archivedAt)))
    .orderBy(asc(s.stockLocations.name), asc(s.stockLevels.titleId));

  // Senaste påfyllning eller inventering (lastRestockedAt), och senaste registrerade
  // påfyllning (refill eller flytt in, lastRefilledAt) för sig: en inventering är ingen
  // påfyllning (automatsidan, avbockning i Att göra).
  const restocked = await tx
    .select({
      locationId: s.stockEvents.locationId,
      titleId: s.stockEvents.titleId,
      at: sql<
        string | Date | null
      >`max(${s.stockEvents.occurredAt}) filter (where ${s.stockEvents.kind} in ('refill', 'count'))`,
      refilledAt: sql<
        string | Date | null
      >`max(${s.stockEvents.occurredAt}) filter (where ${s.stockEvents.kind} in ('refill', 'transfer_in'))`,
    })
    .from(s.stockEvents)
    .where(
      and(
        eq(s.stockEvents.organizationId, orgId),
        inArray(s.stockEvents.kind, ["refill", "count", "transfer_in"]),
      ),
    )
    .groupBy(s.stockEvents.locationId, s.stockEvents.titleId);
  const restockedAt = new Map<string, Date | null>();
  const refilledAt = new Map<string, Date | null>();
  for (const r of restocked) {
    const k = `${r.locationId}\u0000${r.titleId}`;
    restockedAt.set(k, r.at ? new Date(r.at) : null);
    refilledAt.set(k, r.refilledAt ? new Date(r.refilledAt) : null);
  }

  return levels.map((r) => ({
    locationId: r.locationId,
    locationName: r.locationName,
    locationKind: r.locationKind,
    isCentral: r.isCentral,
    machineId: r.machineId,
    titleId: r.titleId,
    onHand: r.quantity,
    lastCountedAt: iso(r.lastCountedAt),
    lastEventAt: iso(r.lastEventAt),
    lastRestockedAt: iso(restockedAt.get(`${r.locationId}\u0000${r.titleId}`) ?? null),
    lastRefilledAt: iso(refilledAt.get(`${r.locationId}\u0000${r.titleId}`) ?? null),
  }));
}

/** Sålda pack per dag, titel och automat ur lagerhändelser av typen sale. Inga belopp. */
export async function querySalesCounts(
  tx: Tx,
  orgId: string,
  range: Period,
  scope: DataScope,
): Promise<SalesCountRow[]> {
  const conditions: SQL[] = [
    eq(s.stockEvents.organizationId, orgId),
    eq(s.stockEvents.kind, "sale"),
    gte(s.stockEvents.businessDate, range.start),
    lte(s.stockEvents.businessDate, range.end),
  ];
  if (scope.machineId) conditions.push(eq(s.stockLocations.machineId, scope.machineId));
  const storeIds = scopeStoreIds(scope);
  if (storeIds) {
    conditions.push(isNotNull(s.stockLocations.machineId));
    conditions.push(
      placedInStore(
        sql`${s.stockLocations.machineId}`,
        sql`${s.stockEvents.businessDate}`,
        orgId,
        storeIds,
      ),
    );
  }
  const rows = await tx
    .select({
      date: s.stockEvents.businessDate,
      titleId: s.stockEvents.titleId,
      machineId: s.stockLocations.machineId,
      units: sql<number>`(-sum(${s.stockEvents.quantity}))::int`,
    })
    .from(s.stockEvents)
    .innerJoin(
      s.stockLocations,
      and(
        eq(s.stockLocations.id, s.stockEvents.locationId),
        eq(s.stockLocations.organizationId, s.stockEvents.organizationId),
      ),
    )
    .where(and(...conditions))
    .groupBy(s.stockEvents.businessDate, s.stockEvents.titleId, s.stockLocations.machineId)
    .orderBy(asc(s.stockEvents.businessDate), asc(s.stockEvents.titleId));
  return rows.map((r) => ({ ...r, units: Number(r.units) }));
}

/**
 * Försäljningar i lagret som order utan belopp (amountOre 0), för regler som bara räknar
 * pack (påfyllning, tyst automat) när användaren inte får se order. orderedAt är händelsens tid.
 */
export async function querySaleEventsAsOrders(
  tx: Tx,
  orgId: string,
  range: Period,
): Promise<AnalyticsOrder[]> {
  const rows = await tx
    .select({
      id: s.stockEvents.id,
      orderId: s.stockEvents.orderId,
      titleId: s.stockEvents.titleId,
      machineId: s.stockLocations.machineId,
      businessDate: s.stockEvents.businessDate,
      occurredAt: s.stockEvents.occurredAt,
    })
    .from(s.stockEvents)
    .innerJoin(
      s.stockLocations,
      and(
        eq(s.stockLocations.id, s.stockEvents.locationId),
        eq(s.stockLocations.organizationId, s.stockEvents.organizationId),
      ),
    )
    .where(
      and(
        eq(s.stockEvents.organizationId, orgId),
        eq(s.stockEvents.kind, "sale"),
        gte(s.stockEvents.businessDate, range.start),
        lte(s.stockEvents.businessDate, range.end),
      ),
    )
    .orderBy(asc(s.stockEvents.occurredAt), asc(s.stockEvents.seq));
  return rows.map((r) => ({
    id: r.orderId ?? r.id,
    externalId: "",
    titleId: r.titleId,
    machineId: r.machineId,
    businessDate: r.businessDate,
    amountOre: 0,
    orderedAt: r.occurredAt.toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// Datakällor och Att göra
// ---------------------------------------------------------------------------

export interface DataSourceSummary {
  readonly lastSyncedAt: Date | null;
  readonly sources: number;
  readonly failing: number;
}

/** Senaste synk och status över datakällorna. Påfyllaren kan inte läsa dem (RLS). */
export async function queryDataSources(tx: Tx, orgId: string): Promise<DataSourceSummary> {
  const rows = await tx
    .select({
      lastSyncedAt: sql<string | null>`max(${s.dataSources.lastSyncedAt})`,
      sources: sql<number>`count(*)::int`,
      failing: sql<number>`(count(*) filter (where ${s.dataSources.status} = 'error'))::int`,
    })
    .from(s.dataSources)
    .where(and(eq(s.dataSources.organizationId, orgId), isNull(s.dataSources.archivedAt)));
  const r = rows[0];
  return {
    lastSyncedAt: r?.lastSyncedAt ? new Date(r.lastSyncedAt) : null,
    sources: Number(r?.sources ?? 0),
    failing: Number(r?.failing ?? 0),
  };
}

/**
 * De schemalagda Awish-källorna som vaktens fakta (samma urval som vakten: aktiva, med
 * inloggning). Skalets synkläge räknas ur dem (src/analytics/watch/data-status.ts).
 */
export async function queryAwishSyncFacts(tx: Tx, orgId: string): Promise<SyncSourceFacts[]> {
  const rows = Array.from(
    await tx.execute(
      sql`select ds.id::text as id, ds.name, ds.cursor, ds.created_at
          from public.data_sources ds
          where ds.organization_id = ${orgId}::uuid and ds.provider = 'awish_grpc'
            and ds.archived_at is null and ds.status = 'active' and ds.secret_ref is not null
          order by ds.created_at`,
    ),
  ) as SyncSourceRow[];
  return rows.map(syncFactsOf);
}

export async function queryReportRecipients(tx: Tx, orgId: string) {
  return tx
    .select({
      id: s.reportRecipients.id,
      name: s.reportRecipients.name,
      kind: s.reportRecipients.kind,
      storeId: s.reportRecipients.storeId,
      active: s.reportRecipients.active,
    })
    .from(s.reportRecipients)
    .where(eq(s.reportRecipients.organizationId, orgId));
}

export async function queryReportDeliveries(tx: Tx, orgId: string, since: IsoDate) {
  const rows = await tx
    .select({
      id: s.reportDeliveries.id,
      recipientId: s.reportDeliveries.recipientId,
      reportKind: s.reports.kind,
      periodStart: s.reports.periodStart,
      periodEnd: s.reports.periodEnd,
      storeId: s.reports.storeId,
      status: s.reportDeliveries.status,
      sentAt: s.reportDeliveries.sentAt,
    })
    .from(s.reportDeliveries)
    .innerJoin(
      s.reports,
      and(
        eq(s.reports.id, s.reportDeliveries.reportId),
        eq(s.reports.organizationId, s.reportDeliveries.organizationId),
      ),
    )
    .where(and(eq(s.reportDeliveries.organizationId, orgId), gte(s.reports.periodEnd, since)));
  return rows.map((r) => ({ ...r, sentAt: iso(r.sentAt) }));
}

/**
 * Sparade avbockningar i Att göra, om tabellen public.todo_dismissals finns
 * (organization_id, key, fingerprint). Saknas den, eller har den andra kolumner, blir
 * resultatet tomt (frågan körs i en savepoint så att transaktionen överlever).
 */
export async function queryTodoDismissals(
  tx: Tx,
  orgId: string,
): Promise<Array<{ key: string; fingerprint: string }>> {
  const exists = await tx.execute(
    sql`select to_regclass('public.todo_dismissals') is not null as present`,
  );
  if (!(Array.from(exists)[0] as { present?: boolean } | undefined)?.present) return [];
  try {
    return await tx.transaction(async (sp) => {
      const result = await sp.execute(
        sql`select key::text as key, fingerprint::text as fingerprint
            from public.todo_dismissals where organization_id = ${orgId}::uuid`,
      );
      return Array.from(result).map((r) => {
        const row = r as { key: string; fingerprint: string };
        return { key: row.key, fingerprint: row.fingerprint };
      });
    });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Att göra: avtal, rapportutkast och larm (ägare och admin)
// ---------------------------------------------------------------------------

/** Butiksavtalen som inte är arkiverade, i den form @/analytics/contracts vill ha. */
export async function queryActiveContracts(tx: Tx, orgId: string): Promise<SignableContract[]> {
  const rows = await tx
    .select({
      id: s.contracts.id,
      storeId: s.contracts.storeId,
      name: s.contracts.title,
      validFrom: s.contracts.validFrom,
      validTo: s.contracts.validTo,
      noticeMonths: s.contracts.noticePeriodMonths,
      noticeDays: s.contracts.noticePeriodDays,
      renewalMonths: s.contracts.renewalMonths,
      terminatedOn: s.contracts.terminatedOn,
      // Kontrakt per butik (Att göra: butik med automat utan signerat kontrakt).
      template: s.contracts.template,
      sentAt: s.contracts.sentAt,
      signedAt: s.contracts.signedAt,
    })
    .from(s.contracts)
    .where(and(eq(s.contracts.organizationId, orgId), isNull(s.contracts.archivedAt)))
    .orderBy(asc(s.contracts.validFrom), asc(s.contracts.id));
  return rows;
}

/**
 * Rapportutkast som väntar på granskning: senaste versionen av varje rapport (typ, period,
 * butik) med period som slutar `since` eller senare, som inte är godkänd och inte skickad.
 * Samma regel som arkivet i Rapporter (`reportStatuses`).
 */
export async function queryReportDrafts(
  tx: Tx,
  orgId: string,
  since: IsoDate,
): Promise<ReportDraftRef[]> {
  const reports = await tx
    .select({
      id: s.reports.id,
      kind: s.reports.kind,
      periodStart: s.reports.periodStart,
      periodEnd: s.reports.periodEnd,
      storeId: s.reports.storeId,
      ownerId: s.reports.storeOwnerId,
      generatedAt: s.reports.generatedAt,
    })
    .from(s.reports)
    .where(and(eq(s.reports.organizationId, orgId), gte(s.reports.periodEnd, since)));
  if (reports.length === 0) return [];
  const ids = reports.map((r) => r.id);
  const [approvals, deliveries] = await Promise.all([
    tx
      .select({ reportId: s.reportApprovals.reportId })
      .from(s.reportApprovals)
      .where(
        and(eq(s.reportApprovals.organizationId, orgId), inArray(s.reportApprovals.reportId, ids)),
      ),
    tx
      .select({ reportId: s.reportDeliveries.reportId, status: s.reportDeliveries.status })
      .from(s.reportDeliveries)
      .where(
        and(
          eq(s.reportDeliveries.organizationId, orgId),
          inArray(s.reportDeliveries.reportId, ids),
        ),
      ),
  ]);
  const approved = new Set(approvals.map((a) => a.reportId));
  const deliveriesBy = new Map<string, { status: DeliveryStatus }[]>();
  for (const d of deliveries) {
    const list = deliveriesBy.get(d.reportId) ?? [];
    list.push({ status: d.status });
    deliveriesBy.set(d.reportId, list);
  }
  const statuses = reportStatuses(
    reports.map((r) => ({
      id: r.id,
      kind: r.kind,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      storeId: r.storeId,
      ownerId: r.ownerId,
      generatedAt: r.generatedAt.toISOString(),
      approved: approved.has(r.id),
      deliveries: deliveriesBy.get(r.id) ?? [],
    })),
  );
  return reports
    .filter((r) => statuses.get(r.id) === "draft")
    .map((r) => ({
      id: r.id,
      reportKind: r.kind,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      storeId: r.storeId,
      generatedAt: r.generatedAt.toISOString(),
    }));
}

/** Öppna larm (incidenter) som inte strukits av ett annat larm. */
export async function queryOpenAlerts(tx: Tx, orgId: string): Promise<AlertRef[]> {
  const rows = await tx
    .select({
      id: s.alerts.id,
      key: s.alerts.incidentKey,
      kind: s.alerts.kind,
      severity: s.alerts.severity,
      machineId: s.alerts.machineId,
      titleId: s.alerts.titleId,
      title: s.alerts.title,
      message: s.alerts.message,
      triggeredAt: s.alerts.triggeredAt,
      acknowledgedAt: s.alerts.acknowledgedAt,
      link: s.alerts.link,
    })
    .from(s.alerts)
    .where(
      and(
        eq(s.alerts.organizationId, orgId),
        eq(s.alerts.status, "open"),
        isNull(s.alerts.suppressedBy),
        isNotNull(s.alerts.incidentKey),
      ),
    )
    .orderBy(asc(s.alerts.triggeredAt), asc(s.alerts.id))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    key: r.key ?? r.id,
    kind: r.kind,
    severity: r.severity,
    machineId: r.machineId,
    titleId: r.titleId,
    title: r.title ?? "",
    detail: r.message ?? "",
    openedAt: r.triggeredAt.toISOString(),
    acknowledged: r.acknowledgedAt !== null,
    link: r.link,
  }));
}

/** Återbetalningar till kunder (kundärenden med återbetalt belopp) med återbetalningsdag i perioden. */
export async function queryPeriodRefunds(tx: Tx, orgId: string, period: Period): Promise<Refund[]> {
  const rows = await tx
    .select({
      id: s.incidents.id,
      machineId: s.incidents.machineId,
      titleId: s.incidents.titleId,
      refundedOn: s.incidents.refundedOn,
      amountOre: s.incidents.refundedOre,
    })
    .from(s.incidents)
    .where(
      and(
        eq(s.incidents.organizationId, orgId),
        gte(s.incidents.refundedOn, period.start),
        lte(s.incidents.refundedOn, period.end),
        sql`${s.incidents.refundedOre} > 0`,
      ),
    )
    .orderBy(asc(s.incidents.refundedOn), asc(s.incidents.id));
  return rows.flatMap((r) =>
    r.refundedOn === null
      ? []
      : [
          {
            id: r.id,
            machineId: r.machineId,
            titleId: r.titleId,
            refundedOn: r.refundedOn as IsoDate,
            amountOre: r.amountOre,
          },
        ],
  );
}
