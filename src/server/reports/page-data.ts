/**
 * Underlaget för sidan Rapporter: valbara månader och butiker, förhandsvisningen,
 * arkivet, mottagarna och hur många av månadens utskick som är gjorda. Allt läses som
 * användaren (RLS) efter en rollkontroll; påfyllaren når aldrig hit.
 */

import "server-only";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import * as s from "@/db/schema";
import {
  addDays,
  addMonths,
  earliestPaidThrough,
  latestPaidEnd,
  monthEnd,
  monthOf,
  monthStart,
  nextStorePaymentPeriod,
  type IsoMonth,
  type Period,
} from "@/domain";
import { businessToday } from "@/server/data/core/loaders";
import {
  queryFirstOrderDate,
  queryEffectivePlacements,
  queryStores,
} from "@/server/data/core/queries";
import { requireRoleFor, withUserDbFor } from "@/server/access";

import { allowsRange, isCustomRange, isStoreReport, rangeError } from "./range";
import { RECIPIENT_KIND, TYPE_BY_RECIPIENT_KIND, isReportType, type ReportType } from "./kinds";
import {
  eligibleRecipients,
  listArchiveFor,
  listRecipientsTx,
  previewReportWithWarningsFor,
  ReportError,
  selectableMonths,
  staleDraftFor,
  type ArchiveRow,
  type StaleDraft,
  type RecipientRow,
  type Viewer,
} from "./service";
import type { ShareFallbackWarning } from "@/analytics/todos/share-fallback";

import type { ReportSnapshot } from "./snapshot";
import { storesPlacedIn } from "./sources";
import { DONE_DELIVERY } from "./status";

export interface ReportsPageParams {
  readonly typ?: string | null;
  readonly manad?: string | null;
  /** Todo-länkarna använder ?period=ÅÅÅÅ-MM. */
  readonly period?: string | null;
  readonly butiken?: string | null;
  readonly mottagare?: string | null;
  /** Eget datum: ?fran=ÅÅÅÅ-MM-DD&till=ÅÅÅÅ-MM-DD. */
  readonly fran?: string | null;
  readonly till?: string | null;
  /** Butiksägaren (samlad butiksrapport): ?agare=<id>. */
  readonly agare?: string | null;
}

/** En butiksägare med de butiker som hade en automat under perioden. */
export interface GroupChoice {
  readonly id: string;
  readonly name: string;
  readonly stores: readonly StoreChoice[];
}

export interface StoreChoice {
  readonly id: string;
  readonly name: string;
}

/** En förväntad leverans för månaden: en aktiv mottagare och om den fått sin rapport. */
export interface ExpectedDelivery {
  readonly recipient: RecipientRow;
  readonly type: ReportType;
  readonly storeName: string | null;
  readonly delivered: boolean;
}

export interface ReportsPageData {
  readonly canEdit: boolean;
  readonly type: ReportType;
  readonly month: IsoMonth;
  /** Eget datum som rapporten räknas på; null = hela månaden. */
  readonly range: Period | null;
  /** Fel i ett eget datum (då visas månaden). */
  readonly rangeError: string | null;
  /** Organisationens affärsdag i dag ('ÅÅÅÅ-MM-DD'), högsta till-datum. */
  readonly today: string;
  readonly months: readonly IsoMonth[];
  readonly stores: readonly StoreChoice[];
  readonly allStores: readonly StoreChoice[];
  readonly storeId: string | null;
  /** Samlad butiksrapport: butiksägarna med butiker i perioden, och den valda. */
  readonly groups: readonly GroupChoice[];
  readonly ownerId: string | null;
  readonly preview: ReportSnapshot | null;
  readonly previewError: string | null;
  /**
   * Butiksrapport: titlar sålda utan pris mot kund (andelen räknas på vårt inköpspris, som
   * butiken då ser i raden Inköp). Bara ägare och admin; visas före godkännande och utskick.
   */
  readonly shareFallbackWarning: ShareFallbackWarning | null;
  /** Senaste sparade versionen för valet (typ, månad, butik). */
  readonly current: ArchiveRow | null;
  /**
   * Utkastet (`current`) stämmer inte längre med en ny uträkning (t.ex. rättade
   * inköpspriser): "Godkänn" är låst tills en ny version skapas. null = aktuellt.
   */
  readonly currentStale: StaleDraft | null;
  readonly archive: readonly ArchiveRow[];
  readonly recipients: readonly RecipientRow[];
  /** Mottagare som kan få den valda rapporten. */
  readonly eligible: readonly RecipientRow[];
  readonly expected: readonly ExpectedDelivery[];
  readonly ownersConfigured: boolean;
  /** Den valda butiken har minst en inloggning till butiksportalen (länken dit går att dela). */
  readonly storeHasPortal: boolean;
  /**
   * Butikernas rapporter (butik, samlad): förvalt eget datum = nästa betalperiod (14:e–13:e,
   * slutar senast i går) efter den senaste registrerade betalningen till butiken (samlad: den av
   * butiksägarens butiker som är betald kortast tid; annars organisationens senaste). null för
   * andra typer, och när allt redan är betalt t.o.m. i går.
   */
  readonly paymentPeriod: Period | null;
  /** Registrerade betalningar till de valda butikerna (för varningen om dagar som redan betalats). */
  readonly storePayments: readonly { storeId: string; periodStart: string; periodEnd: string }[];
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function loadReportsPage(
  viewer: Viewer,
  params: ReportsPageParams,
  now: Date = new Date(),
): Promise<ReportsPageData> {
  const orgId = viewer.organization.id;
  const role = await requireRoleFor(viewer.user, orgId, ["owner", "admin", "viewer"]);
  const canEdit = role === "owner" || role === "admin";
  const today = businessToday(now, viewer.organization.timezone);

  const base = await withUserDbFor(viewer.user, async (tx) => {
    const [dataStart, placements, stores, recipients, owners, payments] = await Promise.all([
      queryFirstOrderDate(tx, orgId),
      queryEffectivePlacements(tx, orgId),
      queryStores(tx, orgId),
      listRecipientsTx(tx, orgId),
      tx
        .select({ id: s.ownerShares.id })
        .from(s.ownerShares)
        .where(eq(s.ownerShares.organizationId, orgId))
        .limit(1),
      tx
        .select({
          storeId: s.storePayments.storeId,
          periodStart: s.storePayments.periodStart,
          periodEnd: s.storePayments.periodEnd,
        })
        .from(s.storePayments)
        .where(eq(s.storePayments.organizationId, orgId)),
    ]);
    return {
      dataStart,
      placements,
      stores,
      recipients,
      ownersConfigured: owners.length > 0,
      payments,
    };
  });

  const months = selectableMonths(base.dataStart, today);
  const recipient = base.recipients.find((r) => r.id === params.mottagare) ?? null;
  const type: ReportType = isReportType(params.typ)
    ? params.typ
    : recipient
      ? TYPE_BY_RECIPIENT_KIND[recipient.kind]
      : "butik";

  // Eget datum: används när det är giltigt och typen tillåter det. Ett intervall som är
  // exakt en hel månad blir den månaden.
  let range: Period | null = null;
  let rangeProblem: string | null = null;
  if (params.fran || params.till) {
    const from = params.fran ?? "";
    const to = params.till ?? "";
    rangeProblem = !allowsRange(type) ? null : rangeError(from, to, today, type);
    if (allowsRange(type) && !rangeProblem && isCustomRange({ start: from, end: to })) {
      range = { start: from, end: to };
    }
  }
  const rawMonth = range ? monthOf(range.start) : (params.manad ?? params.period ?? "");
  const month: IsoMonth = range
    ? (rawMonth as IsoMonth)
    : MONTH.test(rawMonth) && rawMonth < monthOf(today)
      ? (rawMonth as IsoMonth)
      : addMonths(monthOf(today), -1);

  const period = range ?? { start: monthStart(month), end: monthEnd(month) };
  const placedIds = storesPlacedIn(base.placements, period);
  const storeName = new Map(base.stores.map((x) => [x.id, x.name]));
  const stores = placedIds.map((id) => ({ id, name: storeName.get(id) ?? id }));
  stores.sort((a, b) => a.name.localeCompare(b.name, "sv"));
  const wantedStore =
    params.butiken ?? (recipient?.kind === "store" ? recipient.storeId : null) ?? null;
  const storeId =
    type === "butik"
      ? (stores.find((x) => x.id === wantedStore)?.id ?? stores[0]?.id ?? null)
      : null;

  // Alla butiksägarens butiker (även de utan automat i perioden), för betalperioden nedan.
  let ownerStoreIds = new Map<string, string[]>();
  // Samlad butiksrapport: butiksägarna med minst en butik som hade en automat i perioden.
  const groups: GroupChoice[] =
    type === "samlad"
      ? await withUserDbFor(viewer.user, async (tx) => {
          const owners = await tx
            .select({ id: s.storeOwners.id, name: s.storeOwners.legalName })
            .from(s.storeOwners)
            .where(and(eq(s.storeOwners.organizationId, orgId), isNull(s.storeOwners.archivedAt)))
            .orderBy(asc(s.storeOwners.legalName), asc(s.storeOwners.id));
          const owned = await tx
            .select({ id: s.stores.id, ownerId: s.stores.ownerId })
            .from(s.stores)
            .where(and(eq(s.stores.organizationId, orgId), isNull(s.stores.archivedAt)));
          ownerStoreIds = new Map(
            owners.map((o) => [o.id, owned.filter((r) => r.ownerId === o.id).map((r) => r.id)]),
          );
          return owners
            .map((o) => ({
              id: o.id,
              name: o.name,
              stores: stores.filter((x) => owned.some((r) => r.id === x.id && r.ownerId === o.id)),
            }))
            .filter((o) => o.stores.length > 0);
        })
      : [];
  const group =
    type === "samlad" ? (groups.find((g) => g.id === params.agare) ?? groups[0] ?? null) : null;
  const ownerId = group?.id ?? null;

  // Betalningarna till butikerna i rapporten (för varningen om dagar som redan är betalda).
  const reportIds = new Set(
    type === "butik" && storeId ? [storeId] : group ? group.stores.map((x) => x.id) : [],
  );
  const storePayments = base.payments.filter((p) => reportIds.has(p.storeId));
  // Betalperioden: dagen efter den senaste betalningen till butiken → den 13:e. Samlad: alla
  // butiksägarens butiker, och den butik som är betald kortast tid avgör (ingen lucka för den).
  // Allt redan betalt t.o.m. i går → inget förval (hela månaden som vanligt).
  let paymentPeriod: Period | null = null;
  if (isStoreReport(type)) {
    const paidIds =
      type === "samlad" && group ? (ownerStoreIds.get(group.id) ?? []) : [...reportIds];
    const last = earliestPaidThrough(base.payments, paidIds) ?? latestPaidEnd(base.payments);
    paymentPeriod = nextStorePaymentPeriod(last, addDays(today, -1));
  }

  let preview: ReportSnapshot | null = null;
  let previewError: string | null = null;
  let shareFallbackWarning: ShareFallbackWarning | null = null;
  if (type === "butik" && !storeId) {
    previewError = range
      ? "Ingen butik hade en automat under perioden."
      : "Ingen butik hade en automat under månaden.";
  } else if (type === "samlad" && !group) {
    previewError = range
      ? "Ingen butiksägare hade en butik med automat under perioden."
      : "Ingen butiksägare hade en butik med automat under månaden.";
  } else {
    try {
      const result = await previewReportWithWarningsFor(
        viewer,
        {
          type,
          month,
          period: range,
          storeId,
          ownerId,
          storeIds: group ? group.stores.map((x) => x.id) : null,
        },
        now,
      );
      preview = result.snapshot;
      shareFallbackWarning = canEdit ? result.shareFallbackWarning : null;
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
      previewError = error.message;
    }
  }

  const archive = await listArchiveFor(viewer);
  const current =
    archive.find(
      (r) =>
        r.type === type &&
        r.period.start === period.start &&
        r.period.end === period.end &&
        (type !== "butik" || r.storeId === storeId) &&
        (type !== "samlad" || r.ownerId === ownerId) &&
        r.status !== "superseded",
    ) ?? null;

  const currentStale =
    current && current.status === "draft" && preview
      ? await staleDraftFor(viewer, current.id, now)
      : null;

  // Månadens utskick: varje aktiv mottagare vars butik hade en automat (som i Att göra).
  // En rapport med eget datum inom månaden (t.ex. 15–31 okt.) räknas som månadens.
  const monthPeriod = { start: monthStart(month), end: monthEnd(month) };
  const monthIds = range ? storesPlacedIn(base.placements, monthPeriod) : placedIds;
  const expected: ExpectedDelivery[] = [];
  for (const r of base.recipients) {
    if (!r.active) continue;
    // Butiksägarens bolag får den samlade rapporten när en sådan görs; den förväntas inte.
    if (r.kind === "store_group") continue;
    if (r.kind === "store" && (!r.storeId || !monthIds.includes(r.storeId))) continue;
    const t = TYPE_BY_RECIPIENT_KIND[r.kind];
    const delivered = archive.some(
      (a) =>
        a.type === t &&
        a.month === month &&
        a.period.end <= monthPeriod.end &&
        (t !== "butik" || a.storeId === r.storeId) &&
        a.deliveries.some((d) => d.recipientId === r.id && DONE_DELIVERY.has(d.status)),
    );
    expected.push({
      recipient: r,
      type: t,
      storeName: r.storeId ? (storeName.get(r.storeId) ?? null) : null,
      delivered,
    });
  }

  // Bara ägare och admin ser medlemskapen (RLS); för läsaren blir det falskt.
  const storeHasPortal =
    canEdit && storeId
      ? await withUserDbFor(viewer.user, async (tx) => {
          const rows = Array.from(
            await tx.execute(
              sql`select 1 from public.memberships
                  where organization_id = ${orgId}::uuid and role = 'store'
                    and store_id = ${storeId}::uuid limit 1`,
            ),
          );
          return rows.length > 0;
        })
      : false;

  return {
    canEdit,
    type,
    month,
    range,
    rangeError: rangeProblem,
    today,
    months,
    stores,
    allStores: base.stores.filter((x) => !x.archived).map((x) => ({ id: x.id, name: x.name })),
    storeId,
    groups,
    ownerId,
    preview,
    previewError,
    shareFallbackWarning,
    current,
    currentStale,
    archive,
    recipients: base.recipients,
    eligible: preview
      ? eligibleRecipients(preview, base.recipients)
      : base.recipients.filter((r) => r.active && r.kind === RECIPIENT_KIND[type]),
    expected,
    ownersConfigured: base.ownersConfigured,
    storeHasPortal,
    paymentPeriod,
    storePayments,
  };
}
