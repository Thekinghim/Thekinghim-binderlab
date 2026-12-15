/**
 * Vndys automater, varor och köp in i databasen (systemrollen). Se docs/vndy-api.md.
 *
 * - Automaterna: source_machines i datakällan "Vndy" (Vndys id, t.ex. VNDY-ee89e8e6). En ny
 *   automat väntar på koppling (Datakällor → Vndy, eller "Ny automat hittad" på Att göra);
 *   anslutningen (online/offline) sparas som för Awish, så att offlinelarmet gäller.
 * - Varorna: vndy_products per product id, med titeln. En ny vara kopplas automatiskt när
 *   namnet är en titel eller ett alias (samma normalisering som importen), annars när namnet
 *   utan förpackning ("Booster Pack") passar exakt en titel (./match.ts); annars utan titel
 *   (Att göra: "Välj titel för Vndy-varor").
 * - Köpen: vndy_transactions en gång per tradeNo och datakälla. Ett levererat köp blir en
 *   order per pack (./parse.ts) i datakällan Vndy; en okopplad automat ger order utan automat
 *   som får automaten när den kopplas (t50_backfill_orders). Ett köp som återbetalas efter att
 *   orderna räknats markeras som testköp (räknas inte i intäkten; packet lämnades ut och dras
 *   ur lagret ändå). Ligger orderna i en stängd månad ändras inget: köpet visas i kortet.
 * - NEEDS_REFUND (kortet drogs, minst ett pack kom inte ut): bara de utlämnade packen blir order
 *   (./parse.ts, delivered_units). Okänt antal: köpet väntar (pending) tills antalet syns eller
 *   Vndy satt slutstatus (DISPENSED: alla pack; REFUNDED, CHARGE_VOIDED: inga order). Ett räknat
 *   NEEDS_REFUND prövas om vid varje läsning. Order för pack som inte kom ut (till exempel från
 *   regeln 12–15 dec. 2026 som räknade hela köpet) rättas: ordern räknas inte i intäkten
 *   (test_purchase_at) och försäljningen tas tillbaka i saldot med en ny rad
 *   (vndy_order_products.not_delivered_at). Kommer packet ut ändå ångras rättelsen. Ligger
 *   ordern i en stängd månad ändras den inte (refund_open, syns i kortet).
 *   Ett köp som väntat längre än 30 dagar blir 'stale' och läses inte om.
 * - Betalsättet "simulated" (testköp i Vndy): orderna markeras som testköp (räknas inte i
 *   intäkten; packet lämnades ut och dras ur lagret).
 */

import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { saveConnectivity, type FetchedMachine } from "@/server/awish/sync";

import type { VndyMachine, VndySlot, VndyTransaction } from "./client";
import {
  classifyVndyStatus,
  isNeedsRefund,
  isSimulatedPayment,
  vndyDeliveredPart,
  vndyPaymentMethod,
  vndySaleUnits,
  VNDY_UNKNOWN_PRODUCT,
} from "./parse";
import { matchVndyProductName, type VndyTitleCandidate } from "./match";
import { markVndyLanesNeedCount } from "./lane-history";
import { query } from "./source";

export const VNDY_PARSER_VERSION = "vndy-v1";

/** Ett rådgivande lås per datakälla: inläsning, saldo och sändning går inte om varandra. */
export async function lockVndySource(tx: Tx, sourceId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:vndy:${sourceId}`}, 0))`,
  );
}

export interface VndySourceRef {
  readonly id: string;
  readonly organization_id: string;
}

export interface VndySourceMachine {
  readonly id: string;
  readonly externalId: string;
  readonly machineId: string | null;
}

/** Vndys automater in i datakällan, och anslutningen. Svarar källautomaterna per Vndy-id. */
/** Namnet som visas för en okopplad automat ("Vndy 1001"); Vndys location är kundens namn. */
export function vndyMachineName(m: Pick<VndyMachine, "id" | "vmNumber">): string {
  return m.vmNumber ? `Vndy ${m.vmNumber}` : `Vndy ${m.id}`;
}

export async function upsertVndyMachines(
  db: Db,
  source: VndySourceRef,
  machines: readonly VndyMachine[],
  at: Date,
): Promise<Map<string, VndySourceMachine>> {
  const org = source.organization_id;
  if (machines.length > 0) {
    await db.execute(
      sql`insert into public.source_machines
            (organization_id, data_source_id, external_id, external_name, external_device_no)
          select ${org}::uuid, ${source.id}::uuid, r.id, r.name, r.device
          from jsonb_to_recordset(${JSON.stringify(
            machines.map((m) => ({ id: m.id, name: vndyMachineName(m), device: m.vmNumber })),
          )}::jsonb) as r(id text, name text, device text)
          on conflict (organization_id, data_source_id, external_id) do update
            set external_device_no = coalesce(excluded.external_device_no,
                                              source_machines.external_device_no)
            where source_machines.external_device_no is distinct from
                  coalesce(excluded.external_device_no, source_machines.external_device_no)`,
    );
    // Anslutningen som för Awish (offlinelarmet och Drift läser source_machines.awish_*).
    await saveConnectivity(
      db,
      source,
      machines.map(
        (m) =>
          ({
            id: m.id,
            name: vndyMachineName(m),
            machineNo: m.vmNumber ?? "",
            isOnline: m.connected,
            status: m.status ?? "",
          }) as unknown as FetchedMachine,
      ),
      at,
    );
  }
  const rows = await query<{ id: string; external_id: string; machine_id: string | null }>(
    db,
    sql`select id::text as id, external_id, machine_id::text as machine_id
        from public.source_machines
        where organization_id = ${org}::uuid and data_source_id = ${source.id}::uuid`,
  );
  return new Map(
    rows.map((r) => [
      r.external_id,
      { id: r.id, externalId: r.external_id, machineId: r.machine_id },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Varor och titlar
// ---------------------------------------------------------------------------

export interface VndyProductSeen {
  readonly productId: string;
  readonly name: string | null;
  readonly category: string | null;
  readonly priceOre: number | null;
}

/**
 * Varorna in i vndy_products (namn, kategori och pris uppdateras), och automatisk titel för
 * varor utan titel: samma namn som ett alias (title_aliases.alias_normalized) eller en titel
 * (inte arkiverad; en sammanslagen titel följs till den den slagits ihop med). Svarar titeln
 * per product id (null = ingen titel).
 */
export async function ensureVndyProducts(
  tx: Tx,
  org: string,
  sourceId: string,
  seen: readonly VndyProductSeen[],
): Promise<Map<string, string | null>> {
  const byId = new Map<string, VndyProductSeen>();
  for (const p of seen) {
    const prev = byId.get(p.productId);
    byId.set(p.productId, {
      productId: p.productId,
      name: p.name ?? prev?.name ?? null,
      category: p.category ?? prev?.category ?? null,
      priceOre: p.priceOre ?? prev?.priceOre ?? null,
    });
  }
  const list = [...byId.values()];
  if (list.length > 0) {
    await tx.execute(
      sql`insert into public.vndy_products
            (organization_id, data_source_id, product_id, name, category, price_ore, last_seen_at)
          select ${org}::uuid, ${sourceId}::uuid, r.product_id, r.name, r.category, r.price_ore,
                 clock_timestamp()
          from jsonb_to_recordset(${JSON.stringify(
            list.map((p) => ({
              product_id: p.productId,
              name: p.name,
              category: p.category,
              price_ore: p.priceOre,
            })),
          )}::jsonb) as r(product_id text, name text, category text, price_ore bigint)
          on conflict (organization_id, data_source_id, product_id) do update
            set name = coalesce(excluded.name, vndy_products.name),
                category = coalesce(excluded.category, vndy_products.category),
                price_ore = coalesce(excluded.price_ore, vndy_products.price_ore),
                last_seen_at = excluded.last_seen_at`,
    );
    // Nya automatiska kopplingar: orderna som redan lästs in utan titel får titeln, som när
    // ägaren väljer (saldot följer, eftersom facken räknas med titlarna nedan).
    for (const m of await autoMatchProducts(tx, org, sourceId)) {
      await retitleVndyOrders(tx, {
        org,
        sourceId,
        productId: m.productId,
        titleId: m.titleId,
        override: false,
      });
    }
  }
  const rows = await query<{ product_id: string; title_id: string | null }>(
    tx,
    sql`select p.product_id, coalesce(m.id, p.title_id)::text as title_id
        from public.vndy_products p
        left join lateral (
          -- En sammanslagen titel räknas som den den slagits ihop med.
          with recursive chain as (
            select t.id, t.merged_into_id, 0 as depth from public.titles t
            where t.organization_id = p.organization_id and t.id = p.title_id
            union all
            select t.id, t.merged_into_id, c.depth + 1 from chain c
            join public.titles t on t.organization_id = p.organization_id and t.id = c.merged_into_id
            where c.depth < 20
          )
          select id from chain where merged_into_id is null order by depth desc limit 1
        ) m on true
        where p.organization_id = ${org}::uuid and p.data_source_id = ${sourceId}::uuid`,
  );
  return new Map(rows.map((r) => [r.product_id, r.title_id]));
}

/**
 * Varor utan titel och utan val (match null) får en titel automatiskt (match 'auto'):
 *
 * 1. Samma namn som ett alias eller en titel (alias först), i SQL.
 * 2. Annars ./match.ts: namnet utan förpackning för ett pack ("Booster Pack", "Sleeved
 *    Blister"), samma språk (jp/cn) och små stavfel ("Destined Rival" → "Destin Rivals"), bara
 *    när exakt en titel passar. Flera pack och tillbehör (bundle, ETB, tin …) kopplas aldrig.
 *
 * Orderna som redan lästs in utan titel får titeln (retitleVndyOrders, inte stängda månader),
 * som när ägaren väljer. Svarar varorna som fick en titel.
 */
async function autoMatchProducts(
  tx: Tx,
  org: string,
  sourceId: string,
): Promise<{ productId: string; titleId: string }[]> {
  const exact = await query<{ product_id: string; title_id: string }>(
    tx,
    sql`with input as (
          select p.id, p.product_id,
                 lower(btrim(regexp_replace(normalize(p.name, NFKC), '\\s+', ' ', 'g'))) as normalized
          from public.vndy_products p
          where p.organization_id = ${org}::uuid and p.data_source_id = ${sourceId}::uuid
            and p.title_id is null and p.match is null and p.name is not null
        ),
        hit as (
          select distinct on (i.id) i.id, coalesce(a.title_id, t.id) as title_id
          from input i
          left join public.title_aliases a
            on a.organization_id = ${org}::uuid and a.alias_normalized = i.normalized
           and exists (select 1 from public.titles ta
                       where ta.organization_id = a.organization_id and ta.id = a.title_id
                         and ta.archived_at is null and ta.merged_into_id is null)
          left join public.titles t
            on a.title_id is null and t.organization_id = ${org}::uuid
           and t.archived_at is null and t.merged_into_id is null
           and lower(btrim(regexp_replace(normalize(t.name, NFKC), '\\s+', ' ', 'g'))) = i.normalized
          where coalesce(a.title_id, t.id) is not null
          order by i.id, a.title_id nulls last, t.created_at
        )
        update public.vndy_products p
        set title_id = hit.title_id, match = 'auto'
        from hit
        where p.organization_id = ${org}::uuid and p.id = hit.id
        returning p.product_id, p.title_id::text as title_id`,
  );
  const matched = exact.map((r) => ({ productId: r.product_id, titleId: r.title_id }));

  const open = await query<{ product_id: string; name: string }>(
    tx,
    sql`select product_id, name from public.vndy_products
        where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
          and title_id is null and match is null and name is not null
        order by product_id`,
  );
  if (open.length === 0) return matched;
  // Aktiva titlar med namn och alias (ett alias till en arkiverad eller sammanslagen titel
  // räknas inte: den titeln ska inte få nya kopplingar).
  const candidates = await query<{ title_id: string; names: string[]; series: string | null }>(
    tx,
    sql`select t.id::text as title_id, t.series,
               array_prepend(t.name, coalesce(array_agg(a.alias order by a.alias)
                                               filter (where a.alias is not null), '{}')) as names
        from public.titles t
        left join public.title_aliases a
          on a.organization_id = t.organization_id and a.title_id = t.id
        where t.organization_id = ${org}::uuid and t.archived_at is null
          and t.merged_into_id is null
        group by t.id, t.name, t.series`,
  );
  if (candidates.length === 0) return matched;
  const titles: VndyTitleCandidate[] = candidates.map((c) => ({
    titleId: c.title_id,
    names: c.names,
    series: c.series,
  }));
  const fuzzy = open.flatMap((p) => {
    const titleId = matchVndyProductName(p.name, titles);
    return titleId ? [{ productId: p.product_id, titleId }] : [];
  });
  if (fuzzy.length > 0) {
    const updated = await query<{ product_id: string; title_id: string }>(
      tx,
      sql`update public.vndy_products p
          set title_id = r.title_id::uuid, match = 'auto'
          from jsonb_to_recordset(${JSON.stringify(
            fuzzy.map((f) => ({ product_id: f.productId, title_id: f.titleId })),
          )}::jsonb) as r(product_id text, title_id text)
          where p.organization_id = ${org}::uuid and p.data_source_id = ${sourceId}::uuid
            and p.product_id = r.product_id and p.title_id is null and p.match is null
          returning p.product_id, p.title_id::text as title_id`,
    );
    for (const r of updated) matched.push({ productId: r.product_id, titleId: r.title_id });
  }
  return matched;
}

/** Varorna i facken (för ensureVndyProducts). */
export function productsInSlots(slots: readonly VndySlot[]): VndyProductSeen[] {
  return slots.flatMap((s) =>
    s.productId
      ? [{ productId: s.productId, name: s.name, category: s.category, priceOre: s.priceOre }]
      : [],
  );
}

/** Varorna i köpen (för ensureVndyProducts). */
export function productsInTransactions(txs: readonly VndyTransaction[]): VndyProductSeen[] {
  return txs.flatMap((t) =>
    t.items.flatMap((i) =>
      i.productId
        ? [{ productId: i.productId, name: i.name, category: i.category, priceOre: i.priceOre }]
        : [],
    ),
  );
}

/**
 * Ger orderna för en vara titeln (efter en ny koppling): order utan titel, och order med en
 * annan titel när `override` (ägarens val). Stängda månader ändras inte. Svarar antalet.
 */
export async function retitleVndyOrders(
  tx: Tx,
  input: { org: string; sourceId: string; productId: string; titleId: string; override: boolean },
): Promise<number> {
  const rows = await query<{ id: string }>(
    tx,
    sql`update public.orders o
        set title_id = ${input.titleId}::uuid
        from public.vndy_order_products v
        where v.organization_id = ${input.org}::uuid and v.data_source_id = ${input.sourceId}::uuid
          and v.product_id = ${input.productId}
          and o.organization_id = v.organization_id and o.id = v.order_id
          and o.replaced_by_order_id is null
          and (o.title_id is null or (${input.override} and o.title_id <> ${input.titleId}::uuid))
          and not private.is_closed_day(o.organization_id, o.business_date)
        returning o.id::text as id`,
  );
  return rows.length;
}

// ---------------------------------------------------------------------------
// Köpen
// ---------------------------------------------------------------------------

export interface VndyImportSummary {
  /** Köp i svaret. */
  transactions: number;
  /** Nya order (en per pack). */
  ordersCreated: number;
  ordersOre: number;
  /** Order utan titel (varan är inte kopplad). */
  untitled: number;
  /** Köp som återbetalades efter att orderna räknats (orderna räknas inte längre). */
  refunded: number;
  /** Återbetalda köp vars order ligger i en stängd månad (ändras inte). */
  refundOpen: number;
  /** Köp som väntar på slutstatus. */
  pending: number;
  /** Väntande NEEDS_REFUND (den utlämnade delen är okänd). */
  needsRefund: number;
  /** Order för pack som inte kom ut (NEEDS_REFUND) som rättades: räknas inte, saldot återfört. */
  notDelivered: number;
  /** Rättade order vars pack kom ut ändå (Vndy satte DISPENSED): räknas igen. */
  restored: number;
  /** Order från testköp (betalsättet "simulated"), markerade som testköp. */
  testOrders: number;
  importId: string | null;
}

export function emptyImportSummary(): VndyImportSummary {
  return {
    transactions: 0,
    ordersCreated: 0,
    ordersOre: 0,
    untitled: 0,
    refunded: 0,
    refundOpen: 0,
    pending: 0,
    needsRefund: 0,
    notDelivered: 0,
    restored: 0,
    testOrders: 0,
    importId: null,
  };
}

/** Lägger ihop två sammanfattningar (sidor och automater). */
export function addImportSummary(total: VndyImportSummary, s: VndyImportSummary): void {
  total.transactions += s.transactions;
  total.ordersCreated += s.ordersCreated;
  total.ordersOre += s.ordersOre;
  total.untitled += s.untitled;
  total.refunded += s.refunded;
  total.refundOpen += s.refundOpen;
  total.pending += s.pending;
  total.needsRefund += s.needsRefund;
  total.notDelivered += s.notDelivered;
  total.restored += s.restored;
  total.testOrders += s.testOrders;
  total.importId = s.importId ?? total.importId;
}

interface StoredTx extends Record<string, unknown> {
  id: string;
  outcome: "pending" | "imported" | "skipped" | "refunded" | "stale";
  vndy_status: string;
  delivered_units: number | null;
  /** Statusen före den här läsningen (null = nytt köp). */
  prev_status: string | null;
}

/** Noteringen på saldots rättelse när ett pack inte kom ut (NEEDS_REFUND). */
export function vndyNotDeliveredNote(tradeNo: string): string {
  return `Vndy: packet kom inte ut (köp ${tradeNo}), ingen försäljning`.slice(0, 500);
}

/** Noteringen när ett pack som rättats bort kom ut ändå (Vndy satte DISPENSED). */
export function vndyDeliveredAfterAllNote(tradeNo: string): string {
  return `Vndy: packet kom ut ändå (köp ${tradeNo})`.slice(0, 500);
}

/**
 * Köpets befintliga order mot packen som ska räknas (`wanted`, ordernas external_id):
 *
 * - En order för ett pack som inte kom ut räknas inte längre (test_purchase_at, som ett
 *   återbetalt köp) och markeras i vndy_order_products.not_delivered_at. Försäljningen tas
 *   tillbaka i saldot med en ny rad (adjustment +1, källan 'vndy', samma tid som
 *   försäljningen): stock_events ändras aldrig. Saldot i automaten läses ändå om från Vndy;
 *   raden gör att försäljningen och rättelsen tar ut varandra i varje period.
 * - En rättad order vars pack kom ut ändå räknas igen (test_purchase_at null, utom testköp
 *   med betalsättet "simulated") och får tillbaka försäljningen (adjustment −1).
 * - Ligger ordern i en stängd månad ändras inget (räknas i `closed`; kortet visar köpet).
 *
 * `existing` = alla befintliga order för köpet (external_id), så att de inte skapas igen.
 */
async function settleVndyOrders(
  tx: Tx,
  input: {
    org: string;
    transactionId: string;
    tradeNo: string;
    wanted: ReadonlySet<string>;
    simulated: boolean;
  },
): Promise<{ existing: Set<string>; notDelivered: number; restored: number; closed: number }> {
  const { org } = input;
  const rows = await query<{
    order_id: string;
    external_id: string;
    not_delivered: boolean;
    closed: boolean;
  }>(
    tx,
    sql`select o.id::text as order_id, o.external_id,
               v.not_delivered_at is not null as not_delivered,
               private.is_closed_day(o.organization_id, o.business_date) as closed
        from public.vndy_order_products v
        join public.orders o on o.organization_id = v.organization_id and o.id = v.order_id
        where v.organization_id = ${org}::uuid and v.transaction_id = ${input.transactionId}::uuid
        order by o.external_id
        for update of v`,
  );
  const result = { existing: new Set<string>(), notDelivered: 0, restored: 0, closed: 0 };
  for (const r of rows) {
    result.existing.add(r.external_id);
    const wanted = input.wanted.has(r.external_id);
    if (wanted !== r.not_delivered) continue;
    if (r.closed) {
      // Stängd månad: ordern ändras inte (månadens siffror står kvar).
      result.closed += 1;
      continue;
    }
    if (!wanted) {
      await tx.execute(
        sql`update public.orders set test_purchase_at = clock_timestamp()
            where organization_id = ${org}::uuid and id = ${r.order_id}::uuid
              and test_purchase_at is null`,
      );
      await tx.execute(
        sql`update public.vndy_order_products set not_delivered_at = clock_timestamp()
            where organization_id = ${org}::uuid and order_id = ${r.order_id}::uuid`,
      );
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by,
               source, note)
            select e.organization_id, e.location_id, e.title_id, 'adjustment', 1, e.occurred_at,
                   null, 'vndy', ${vndyNotDeliveredNote(input.tradeNo)}
            from public.stock_events e
            where e.organization_id = ${org}::uuid and e.order_id = ${r.order_id}::uuid
              and e.kind = 'sale'`,
      );
      result.notDelivered += 1;
    } else {
      if (!input.simulated) {
        await tx.execute(
          sql`update public.orders set test_purchase_at = null
              where organization_id = ${org}::uuid and id = ${r.order_id}::uuid`,
        );
      }
      await tx.execute(
        sql`update public.vndy_order_products set not_delivered_at = null
            where organization_id = ${org}::uuid and order_id = ${r.order_id}::uuid`,
      );
      await tx.execute(
        sql`insert into public.stock_events
              (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by,
               source, note)
            select e.organization_id, e.location_id, e.title_id, 'adjustment', -1, e.occurred_at,
                   null, 'vndy', ${vndyDeliveredAfterAllNote(input.tradeNo)}
            from public.stock_events e
            where e.organization_id = ${org}::uuid and e.order_id = ${r.order_id}::uuid
              and e.kind = 'sale'`,
      );
      result.restored += 1;
    }
  }
  return result;
}

/**
 * Köpen för en automat in i databasen (en transaktion, låst per datakälla). Samma köp igen
 * ändrar inget; en ny status hos Vndy (PAID → DISPENSED, DISPENSED → REFUNDED) tas om hand.
 */
export async function importVndyTransactions(
  db: Db,
  input: {
    source: VndySourceRef;
    sourceMachine: VndySourceMachine;
    transactions: readonly VndyTransaction[];
    trigger?: "schedule" | "webhook";
    /** Klockan (testerna styr den). */
    now?: Date;
  },
): Promise<VndyImportSummary> {
  const summary = emptyImportSummary();
  summary.transactions = input.transactions.length;
  if (input.transactions.length === 0) return summary;
  const org = input.source.organization_id;
  const sourceId = input.source.id;
  const sm = input.sourceMachine;
  return db.transaction(async (tx) => {
    await lockVndySource(tx, sourceId);
    const titles = await ensureVndyProducts(
      tx,
      org,
      sourceId,
      productsInTransactions(input.transactions),
    );
    const [machine] = await query<{ machine_id: string | null }>(
      tx,
      sql`select machine_id::text as machine_id from public.source_machines
          where organization_id = ${org}::uuid and id = ${sm.id}::uuid`,
    );
    const machineId = machine?.machine_id ?? null;
    let importId: string | null = null;
    const ensureImport = async (): Promise<string> => {
      if (importId) return importId;
      const sha = createHash("sha256")
        .update(
          JSON.stringify([sm.externalId, input.transactions.map((t) => [t.tradeNo, t.status])]),
        )
        .digest("hex");
      const [created] = await query<{ id: string }>(
        tx,
        sql`insert into public.imports (
              organization_id, data_source_id, trigger, file_name, file_sha256, storage_path,
              parser_version, mapping, status, started_at, created_by
            ) values (
              ${org}::uuid, ${sourceId}::uuid, ${input.trigger ?? "schedule"},
              ${`Vndy API · ${sm.externalId}`.slice(0, 200)}, ${sha},
              ${`${org}/${sourceId}/vndy-${sha}`}, ${VNDY_PARSER_VERSION}, '{}'::jsonb, 'running',
              clock_timestamp(), null
            )
            returning id::text as id`,
      );
      if (!created) throw new Error("Importen kunde inte skapas.");
      importId = created.id;
      return importId;
    };

    for (const t of input.transactions) {
      const cls = classifyVndyStatus(t.status);
      const needsRefund = isNeedsRefund(t.status);
      const [stored] = await query<StoredTx>(
        tx,
        sql`with prev as (
              select vndy_status from public.vndy_transactions
              where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
                and trade_no = ${t.tradeNo}
            )
            insert into public.vndy_transactions
              (organization_id, data_source_id, trade_no, source_machine_id, vndy_status,
               payment_method, created_at_source, completed_at, total_ore, items)
            values (${org}::uuid, ${sourceId}::uuid, ${t.tradeNo}, ${sm.id}::uuid, ${t.status},
                    ${t.paymentMethod}, ${t.createdAt.toISOString()}::timestamptz,
                    ${t.completedAt ? t.completedAt.toISOString() : null}::timestamptz,
                    ${t.totalOre}, ${JSON.stringify(t.items)}::jsonb)
            on conflict (organization_id, data_source_id, trade_no) do update
              set vndy_status = excluded.vndy_status,
                  payment_method = excluded.payment_method,
                  completed_at = excluded.completed_at,
                  total_ore = excluded.total_ore,
                  items = excluded.items
              where vndy_transactions.vndy_status is distinct from excluded.vndy_status
                 or vndy_transactions.completed_at is distinct from excluded.completed_at
                 or vndy_transactions.total_ore is distinct from excluded.total_ore
                 -- Väntande köp prövas om varje gång (t.ex. efter en ändrad regel för en status).
                 or vndy_transactions.outcome = 'pending'
                 -- Ett räknat NEEDS_REFUND prövas om varje gång: den utlämnade delen kan synas
                 -- senare, och order för pack som inte kom ut rättas.
                 or (vndy_transactions.outcome = 'imported'
                     and upper(btrim(vndy_transactions.vndy_status)) = 'NEEDS_REFUND')
            returning id::text as id, outcome, vndy_status, delivered_units,
                      (select vndy_status from prev) as prev_status`,
      );
      // Ingen ändring hos Vndy: inget att göra (samma köp igen).
      if (!stored) continue;
      // NEEDS_REFUND: packet kom kanske inte ut. Facken behöver räknas, men bara när statusen
      // ändras och för ett färskt köp som är nyare än fackets senaste räkning (./lane-history.ts).
      if (needsRefund && !isNeedsRefund(stored.prev_status ?? "")) {
        await markVndyLanesNeedCount(tx, {
          org,
          sourceId,
          sourceMachineId: sm.id,
          machineId,
          slots: t.items.map((i) => i.slotNo),
          tradeNo: t.tradeNo,
          tradeAt: t.completedAt ?? t.createdAt,
          now: input.now ?? new Date(),
        });
      }
      // NEEDS_REFUND: pack som lämnades ut (null = inte NEEDS_REFUND, eller okänt).
      const partial = vndyDeliveredPart(t);

      // Levererat, eller NEEDS_REFUND: orderna ska vara exakt de utlämnade packen.
      if ((cls === "sale" || cls === "free" || needsRefund) && stored.outcome !== "refunded") {
        const units = vndySaleUnits(t);
        const fixed = await settleVndyOrders(tx, {
          org,
          transactionId: stored.id,
          tradeNo: t.tradeNo,
          wanted: new Set(units.map((u) => u.externalId)),
          simulated: isSimulatedPayment(t),
        });
        summary.notDelivered += fixed.notDelivered;
        summary.restored += fixed.restored;
        const simulated = isSimulatedPayment(t);
        let created = 0;
        let imp: string | null = null;
        for (const u of units) {
          if (fixed.existing.has(u.externalId)) continue;
          imp ??= await ensureImport();
          const titleId = u.productId ? (titles.get(u.productId) ?? null) : null;
          const [order] = await query<{ id: string }>(
            tx,
            sql`insert into public.orders
                  (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
                   amount_ore, payment_method, source_machine_id, machine_id, import_id, source_hash)
                values (${org}::uuid, ${sourceId}::uuid, ${u.externalId},
                        ${u.name || VNDY_UNKNOWN_PRODUCT}, ${titleId}::uuid,
                        ${u.orderedAt.toISOString()}::timestamptz, ${u.amountOre},
                        ${vndyPaymentMethod(t)}, ${sm.id}::uuid, ${machineId}::uuid, ${imp}::uuid,
                        md5(${`vndy:${u.externalId}`}))
                on conflict (organization_id, data_source_id, external_id) do nothing
                returning id::text as id`,
          );
          if (!order) continue;
          await tx.execute(
            sql`insert into public.vndy_order_products
                  (organization_id, data_source_id, order_id, transaction_id, product_id, slot_no)
                values (${org}::uuid, ${sourceId}::uuid, ${order.id}::uuid, ${stored.id}::uuid,
                        ${u.productId}, ${u.slotNo})`,
          );
          if (simulated) {
            // Testköp i Vndy: räknas inte i intäkten; försäljningshändelsen (lagret) står kvar.
            await tx.execute(
              sql`update public.orders set test_purchase_at = clock_timestamp()
                  where organization_id = ${org}::uuid and id = ${order.id}::uuid`,
            );
            summary.testOrders += 1;
          }
          created += 1;
          summary.ordersCreated += 1;
          summary.ordersOre += u.amountOre;
          if (!titleId) summary.untitled += 1;
        }
        const next: StoredTx["outcome"] =
          units.length > 0 || !needsRefund
            ? "imported"
            : partial === 0
              ? // NEEDS_REFUND där inget pack lämnades ut.
                "skipped"
              : // NEEDS_REFUND med okänd utlämnad del: väntar på antalet eller slutstatus.
                "pending";
        if (next === "pending") {
          summary.pending += 1;
          summary.needsRefund += 1;
        }
        const deliveredUnits = needsRefund ? partial : null;
        if (
          next !== stored.outcome ||
          created > 0 ||
          fixed.closed > 0 ||
          deliveredUnits !==
            (stored.delivered_units === null ? null : Number(stored.delivered_units))
        ) {
          await tx.execute(
            sql`update public.vndy_transactions
                set outcome = ${next}, orders = orders + ${created},
                    import_id = coalesce(${imp}::uuid, import_id),
                    delivered_units = ${deliveredUnits}::int,
                    refund_open = refund_open or ${fixed.closed > 0}
                where organization_id = ${org}::uuid and id = ${stored.id}::uuid`,
          );
        }
        if (fixed.closed > 0) summary.refundOpen += 1;
        continue;
      }

      if (stored.outcome === "imported" && stored.delivered_units !== null && cls === "refund") {
        // Bara den utlämnade delen räknades (NEEDS_REFUND): återbetalningen gäller resten,
        // orderna för de utlämnade packen står kvar.
        await tx.execute(
          sql`update public.vndy_transactions
              set outcome = 'refunded', refunded_at = coalesce(refunded_at, clock_timestamp()),
                  refund_open = false
              where organization_id = ${org}::uuid and id = ${stored.id}::uuid`,
        );
        continue;
      }

      if (stored.outcome === "imported" && cls === "refund") {
        // Återbetalt efter att orderna räknats: orderna räknas inte längre i intäkten
        // (testköp). Packet lämnades ut, så försäljningshändelsen (lagret) står kvar.
        const marked = await query<{ id: string }>(
          tx,
          sql`update public.orders o
              set test_purchase_at = clock_timestamp()
              from public.vndy_order_products v
              where v.organization_id = ${org}::uuid and v.transaction_id = ${stored.id}::uuid
                and o.organization_id = v.organization_id and o.id = v.order_id
                and o.test_purchase_at is null and o.replaced_by_order_id is null
                and not private.is_closed_day(o.organization_id, o.business_date)
              returning o.id::text as id`,
        );
        const [left] = await query<{ n: number }>(
          tx,
          sql`select count(*)::int as n
              from public.vndy_order_products v
              join public.orders o on o.organization_id = v.organization_id and o.id = v.order_id
              where v.organization_id = ${org}::uuid and v.transaction_id = ${stored.id}::uuid
                and o.test_purchase_at is null`,
        );
        const open = Number(left?.n ?? 0) > 0;
        await tx.execute(
          sql`update public.vndy_transactions
              set outcome = 'refunded', refunded_at = coalesce(refunded_at, clock_timestamp()),
                  refund_open = ${open}
              where organization_id = ${org}::uuid and id = ${stored.id}::uuid`,
        );
        if (marked.length > 0 || open) summary.refunded += 1;
        if (open) summary.refundOpen += 1;
        continue;
      }

      if (stored.outcome === "pending" || stored.outcome === "stale") {
        const next =
          cls === "refund" ? "refunded" : cls === "none" ? "skipped" : ("pending" as const);
        if (next === "pending") {
          summary.pending += 1;
          if (stored.outcome === "stale") {
            // Vndy visar köpet igen (ny status, fortfarande inte klar): läses om igen.
            await tx.execute(
              sql`update public.vndy_transactions set outcome = 'pending'
                  where organization_id = ${org}::uuid and id = ${stored.id}::uuid`,
            );
          }
          continue;
        }
        await tx.execute(
          sql`update public.vndy_transactions
              set outcome = ${next},
                  refunded_at = case when ${next} = 'refunded' then clock_timestamp() end
              where organization_id = ${org}::uuid and id = ${stored.id}::uuid`,
        );
      }
    }

    if (importId) {
      summary.importId = importId;
      await tx.execute(
        sql`update public.imports
            set rows_total = ${input.transactions.length}, rows_new = ${summary.ordersCreated},
                rows_duplicate = 0, rows_conflict = 0, rows_error = 0,
                mapping = ${JSON.stringify({ vndy: { ...summary, importId: undefined } })}::jsonb,
                status = 'succeeded', finished_at = clock_timestamp()
            where organization_id = ${org}::uuid and id = ${importId}::uuid`,
      );
    }
    return summary;
  });
}

/**
 * Köp som väntar på slutstatus (det äldsta inom `maxAgeS` sekunder), för att läsa om dem.
 * Köp som väntat längre blir 'stale' (läses inte om; kortet visar dem), så att ett köp som
 * aldrig blir klart inte håller kvar ett 30 dagar långt fönster för alltid.
 */
export async function oldestPendingVndy(
  db: Db,
  org: string,
  sourceMachineId: string,
  input: { now: Date; maxAgeS: number },
): Promise<Date | null> {
  const cutoff = new Date(input.now.getTime() - input.maxAgeS * 1000).toISOString();
  await db.execute(
    sql`update public.vndy_transactions set outcome = 'stale'
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
          and outcome = 'pending' and created_at_source <= ${cutoff}::timestamptz`,
  );
  const [row] = await query<{ at: Date | string | null }>(
    db,
    sql`select min(created_at_source) as at from public.vndy_transactions
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
          and outcome = 'pending' and created_at_source > ${cutoff}::timestamptz`,
  );
  if (!row?.at) return null;
  const d = row.at instanceof Date ? row.at : new Date(row.at);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Köp som räknats som försäljning men inte har slutstatus hos Vndy (NEEDS_REFUND: Vndy eller
 * Loomis kan betala tillbaka dagar senare). Det äldsta inom `maxAgeS` sekunder, för att läsa om
 * dem tills de är klara; en återbetalning tas då om hand som vanligt (orderna blir testköp).
 * Äldre än så läses inte om (orderna står kvar som försäljning).
 */
export async function oldestOpenRefundVndy(
  db: Db,
  org: string,
  sourceMachineId: string,
  input: { now: Date; maxAgeS: number },
): Promise<Date | null> {
  const cutoff = new Date(input.now.getTime() - input.maxAgeS * 1000).toISOString();
  const [row] = await query<{ at: Date | string | null }>(
    db,
    sql`select min(created_at_source) as at from public.vndy_transactions
        where organization_id = ${org}::uuid and source_machine_id = ${sourceMachineId}::uuid
          and outcome = 'imported' and upper(btrim(vndy_status)) = 'NEEDS_REFUND'
          and created_at_source > ${cutoff}::timestamptz`,
  );
  if (!row?.at) return null;
  const d = row.at instanceof Date ? row.at : new Date(row.at);
  return Number.isFinite(d.getTime()) ? d : null;
}
