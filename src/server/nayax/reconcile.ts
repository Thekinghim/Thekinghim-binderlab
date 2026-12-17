/**
 * Köp från Nayax in i appen: datakällan "Nayax", automaterna, köpen (nayax_transactions) och
 * avstämningen mot Awishs order och de preliminära orderna från saldot (./match.ts). Körs som
 * systemrollen (servern); anroparen har kontrollerat rollen (./manage.ts) eller är cron
 * (./lynx-sync.ts). Se docs/nayax.md.
 *
 * Allt i en transaktion med ett rådgivande lås per organisation ("binderlab:nayax-match"),
 * samma lås som databasens t44_nayax_replace tar när Awishs order kommer: avstämningen och
 * Awish-synken ser alltid varandras order.
 *
 * Lagret: en Nayax-order med titel får en försäljningshändelse (t50_sale_event) vid köpets
 * tid. Ersätter den en preliminär order tar t45_stock_gap_replace bort den preliminära
 * händelsen (packet dras en gång). Ligger en inventering från Awish efter köpet har den
 * redan räknat bort packet, och den tidigare händelsen påverkar inte saldot. En order utan
 * titel påverkar inte lagret; synken ger den en titel när Awish saldo sjunker (claimUntitled).
 */

import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";

import {
  matchNayax,
  suggestNayaxMachine,
  titleByPrice,
  type MachineCandidate,
  type MatchAwishOrder,
  type MatchGapOrder,
  type MatchTxn,
} from "./match";
import { machineKey, NayaxFileError, type NayaxSale } from "./parse";

type Row = Record<string, unknown>;

async function query<T extends Row>(tx: Tx | Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

/** Namnet på datakällan med köpen från Nayax. */
export const NAYAX_SOURCE_NAME = "Nayax";
/** Varunamnet på en order från Nayax när varan är okänd. */
export const NAYAX_UNKNOWN_TITLE = "Okänd vara (Nayax)";
/** Etiketten i Order. */
export const NAYAX_LABEL = "Från Nayax - Awish saknar ordern";
export const NAYAX_PARSER_VERSION = "nayax-1";

const AWISH_PROVIDERS = sql`('awish_grpc', 'awish_web', 'awish_csv', 'awish_extension')`;

/**
 * Ordern `o` gäller lagret och avstämningen: den är inte ett testköp, eller den är ett köp på
 * en testmaskin (där varje köp blir testköp, t12_test_machine, men packet lämnar automaten
 * som vanligt).
 */
const STOCK_ORDER = sql`(o.test_purchase_at is null or exists (
  select 1 from public.machines tm
  where tm.organization_id = o.organization_id and tm.id = o.machine_id and tm.is_test))`;

export interface NayaxImportSummary {
  importId: string | null;
  /** Rader i underlaget (köp och återbetalningar). */
  transactions: number;
  /** Köp som redan var inlästa (samma transaktions-id). */
  alreadyKnown: number;
  /** Nya köp som Awish redan hade. */
  matchedAwish: number;
  /** Nya köp som ersatte en preliminär order från saldot. */
  replacedGap: number;
  /** Nya köp som Awish saknade helt. */
  created: number;
  /** Kronor (öre) i de nya och ersättande köpen (det som tillkom eller blev säkert). */
  createdOre: number;
  /** Av de nya köpen: utan känd titel. */
  untitled: number;
  /** Köp i automater som inte är kopplade än (väntar). */
  unmapped: number;
  /** Nayax-automater som väntar på koppling (namn). */
  unmappedMachines: string[];
  /** Återbetalade köp i underlaget. */
  refunded: number;
  /** Återbetalade köp som redan räknas som en order (kontrollera i Order). */
  refundedCounted: number;
  /** Preliminära order från saldot i underlagets tidsspann som Nayax inte har. */
  gapsWithoutNayax: number;
  /**
   * Köp i en automat med Egen app medan försäljningen lästes från automaten (orders_from …
   * orders_until, se KIOSK_SELLS): ingen order från Nayax, automatens order räknas (status 'kiosk').
   */
  kiosk: number;
}

export function emptySummary(): NayaxImportSummary {
  return {
    importId: null,
    transactions: 0,
    alreadyKnown: 0,
    matchedAwish: 0,
    replacedGap: 0,
    created: 0,
    createdOre: 0,
    untitled: 0,
    unmapped: 0,
    unmappedMachines: [],
    refunded: 0,
    refundedCounted: 0,
    gapsWithoutNayax: 0,
    kiosk: 0,
  };
}

async function lockOrg(tx: Tx, org: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:nayax-match:${org}`}, 0))`,
  );
}

/** Datakällan "Nayax" för organisationen; skapas första gången. Demo: nekas (BL092). */
export async function nayaxSourceId(tx: Tx | Db, org: string): Promise<string> {
  const find = async () =>
    (
      await query<{ id: string }>(
        tx,
        sql`select id::text as id from public.data_sources
            where organization_id = ${org}::uuid and provider = 'nayax'`,
      )
    )[0]?.id;
  const found = await find();
  if (found) return found;
  for (const name of [NAYAX_SOURCE_NAME, `${NAYAX_SOURCE_NAME} (kortläsaren)`]) {
    await tx.execute(
      sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
          select o.id, 'nayax', ${name}, o.timezone
          from public.organizations o where o.id = ${org}::uuid
          on conflict do nothing`,
    );
    const id = await find();
    if (id) return id;
  }
  throw new Error("Datakällan för Nayax kunde inte skapas.");
}

/** Våra automater med Awishs maskinnummer, för att koppla Nayax-automaterna. */
async function machineCandidates(tx: Tx, org: string): Promise<MachineCandidate[]> {
  const rows = await query<{ id: string; code: string; name: string; device_nos: string[] | null }>(
    tx,
    sql`select m.id::text as id, m.code, m.name,
               array(select sm.external_device_no from public.source_machines sm
                     join public.data_sources ds on ds.organization_id = sm.organization_id
                      and ds.id = sm.data_source_id
                     where sm.organization_id = m.organization_id and sm.machine_id = m.id
                       and ds.provider <> 'nayax' and sm.external_device_no is not null) as device_nos
        from public.machines m
        where m.organization_id = ${org}::uuid and m.archived_at is null`,
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    awishDeviceNos: r.device_nos ?? [],
  }));
}

export interface NayaxMachineInput {
  readonly key: string;
  readonly id: string | null;
  readonly name: string | null;
  readonly serial: string | null;
  readonly device: string | null;
  readonly operatorId: string | null;
}

/**
 * Nayax-automaterna i datakällan (source_machines): nya läggs till och kopplas automatiskt
 * när det går (suggestNayaxMachine, eller en annan Nayax-automat med samma namn som redan är
 * kopplad). Returnerar nyckel → source_machines.id.
 */
export async function upsertNayaxMachines(
  tx: Tx,
  org: string,
  sourceId: string,
  machines: readonly NayaxMachineInput[],
): Promise<Map<string, string>> {
  const byKey = new Map<string, NayaxMachineInput>();
  for (const m of machines) if (!byKey.has(m.key)) byKey.set(m.key, m);
  if (byKey.size === 0) return new Map();
  const payload = [...byKey.values()].map((m) => ({
    external_id: m.key.slice(0, 200),
    external_name:
      (m.name ?? m.serial ?? m.device ?? m.operatorId ?? m.id ?? "").slice(0, 200) || null,
    external_device_no: (m.device ?? m.serial ?? m.operatorId ?? null)?.slice(0, 100) ?? null,
  }));
  await tx.execute(
    sql`insert into public.source_machines
          (organization_id, data_source_id, external_id, external_name, external_device_no)
        select ${org}::uuid, ${sourceId}::uuid, r.external_id, r.external_name, r.external_device_no
        from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
          as r(external_id text, external_name text, external_device_no text)
        on conflict (organization_id, data_source_id, external_id) do update
          set external_name = coalesce(excluded.external_name, source_machines.external_name),
              external_device_no = coalesce(excluded.external_device_no, source_machines.external_device_no)
          where source_machines.external_name is distinct from coalesce(excluded.external_name, source_machines.external_name)
             or source_machines.external_device_no is distinct from coalesce(excluded.external_device_no, source_machines.external_device_no)`,
  );
  const rows = await query<{
    id: string;
    external_id: string;
    external_name: string | null;
    machine_id: string | null;
  }>(
    tx,
    sql`select id::text as id, external_id, external_name, machine_id::text as machine_id
        from public.source_machines
        where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid`,
  );
  const unmapped = rows.filter((r) => r.machine_id === null);
  if (unmapped.length > 0) {
    const candidates = await machineCandidates(tx, org);
    const mappedByName = new Map<string, Set<string>>();
    for (const r of rows) {
      if (r.machine_id && r.external_name) {
        const k = r.external_name.trim().toLowerCase();
        const set = mappedByName.get(k) ?? new Set<string>();
        set.add(r.machine_id);
        mappedByName.set(k, set);
      }
    }
    for (const r of unmapped) {
      const ref = byKey.get(r.external_id) ?? {
        key: r.external_id,
        id: /^\d+$/.test(r.external_id) ? r.external_id : null,
        name: r.external_name,
        serial: null,
        device: null,
        operatorId: null,
      };
      const same = r.external_name ? mappedByName.get(r.external_name.trim().toLowerCase()) : null;
      const machineId =
        same && same.size === 1 ? [...same][0]! : suggestNayaxMachine(ref, candidates);
      if (machineId) {
        await tx.execute(
          sql`update public.source_machines set machine_id = ${machineId}::uuid
              where organization_id = ${org}::uuid and id = ${r.id}::uuid and machine_id is null`,
        );
      }
    }
  }
  return new Map(rows.map((r) => [r.external_id, r.id]));
}

interface PendingRow extends Row {
  id: string;
  transaction_id: string;
  machine_id: string;
  source_machine_id: string;
  paid_at: Date | string;
  amount_ore: number | string;
  product: string | null;
  payment_method: string | null;
}

const asDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));

function normalizeName(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Varunamn från Nayax → titel (alias eller titelns namn), bara när den är entydig. */
async function titlesByProduct(
  tx: Tx,
  org: string,
  products: readonly string[],
): Promise<Map<string, string>> {
  const names = [...new Set(products.map(normalizeName).filter((p) => p !== ""))];
  if (names.length === 0) return new Map();
  const rows = await query<{ key: string; title_id: string }>(
    tx,
    sql`with wanted as (select jsonb_array_elements_text(${JSON.stringify(names)}::jsonb) as key),
        hits as (
          select w.key, coalesce(t.merged_into_id, t.id) as title_id
          from wanted w
          join public.title_aliases a on a.organization_id = ${org}::uuid and a.alias_normalized = w.key
          join public.titles t on t.organization_id = a.organization_id and t.id = a.title_id
          union
          select w.key, coalesce(t.merged_into_id, t.id)
          from wanted w
          join public.titles t on t.organization_id = ${org}::uuid
           and lower(btrim(regexp_replace(normalize(t.name, NFKC), '\\s+', ' ', 'g'))) = w.key
        )
        select key, min(title_id::text) as title_id from hits group by key
        having count(distinct title_id) = 1`,
  );
  return new Map(rows.map((r) => [r.key, r.title_id]));
}

export interface ReconcileCounts {
  matchedAwish: number;
  replacedGap: number;
  created: number;
  createdOre: number;
  untitled: number;
  unmapped: number;
  /** Köp i automatens försäljningsfönster (Egen app): ingen order från Nayax. */
  kiosk: number;
}

/**
 * Nayax-köp i en automat medan försäljningen lästes från automaten (Egen app): från enhetens
 * orders_from, och för en spärrad enhet till och med det sista köpet som servern räknade in
 * från den (orders_until, satt vid spärren; null = inget köp, inget fönster). Ett tidsfönster,
 * inte "har en enhet nu": köp före orders_from, och köp som en spärrad enhet aldrig hann skicka,
 * blir order som vanligt, annars skulle de försvinna. Spärren gör redan markerade köp efter
 * orders_until till 'pending' igen (20270110000300_automat_forsaljning.sql). Samma fönster i
 * public.preliminary_stock_gaps. `n` är nayax_transactions.
 */
export const KIOSK_SELLS = sql`exists (
  select 1 from public.kiosk_devices kd
  where kd.organization_id = n.organization_id and kd.machine_id = n.machine_id
    and kd.orders_from is not null and n.paid_at >= kd.orders_from
    and (kd.revoked_at is null or n.paid_at <= kd.orders_until))`;

/**
 * Stämmer av alla köp i datakällan som väntar (pending, unmapped). Köp i en automat som inte
 * är kopplad blir 'unmapped' och tas nästa gång (efter kopplingen under Datakällor).
 */
export async function reconcilePending(
  tx: Tx,
  org: string,
  sourceId: string,
  importId: string | null,
): Promise<ReconcileCounts> {
  const counts: ReconcileCounts = {
    matchedAwish: 0,
    replacedGap: 0,
    created: 0,
    createdOre: 0,
    untitled: 0,
    unmapped: 0,
    kiosk: 0,
  };
  await tx.execute(
    sql`update public.nayax_transactions n
        set machine_id = sm.machine_id,
            status = case when sm.machine_id is null then 'unmapped' else 'pending' end
        from public.source_machines sm
        where n.organization_id = ${org}::uuid and n.data_source_id = ${sourceId}::uuid
          and n.status in ('pending', 'unmapped')
          and sm.organization_id = n.organization_id and sm.id = n.source_machine_id
          and (n.machine_id is distinct from sm.machine_id
               or n.status <> case when sm.machine_id is null then 'unmapped' else 'pending' end)`,
  );
  const [unmapped] = await query<{ n: number }>(
    tx,
    sql`select count(*)::int as n from public.nayax_transactions
        where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
          and status = 'unmapped'`,
  );
  counts.unmapped = Number(unmapped?.n ?? 0);
  // Egen app: automaten skickar köpen själv. Ordern från automaten länkas om automaten
  // skickade Nayax transaktions-id. Nayax-köpet sparas ändå (utbetalningen stäms av mot det).
  const skipped = await query<{ id: string }>(
    tx,
    sql`update public.nayax_transactions n
        set status = 'kiosk',
            order_id = (
              select k.order_id from public.kiosk_vend_attempts a
              join public.kiosk_order_slots k
                on k.organization_id = a.organization_id and k.vend_attempt_id = a.id
              where a.organization_id = n.organization_id and a.machine_id = n.machine_id
                and a.nayax_transaction_id = n.transaction_id
              order by k.item_index
              limit 1)
        where n.organization_id = ${org}::uuid and n.data_source_id = ${sourceId}::uuid
          and n.status = 'pending' and n.machine_id is not null
          and ${KIOSK_SELLS}
        returning n.id::text as id`,
  );
  counts.kiosk = skipped.length;
  const pending = await query<PendingRow>(
    tx,
    sql`select id::text as id, transaction_id, machine_id::text as machine_id,
               source_machine_id::text as source_machine_id, paid_at, amount_ore, product,
               payment_method
        from public.nayax_transactions
        where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
          and status = 'pending' and machine_id is not null
        order by paid_at, transaction_id
        for update`,
  );
  if (pending.length === 0) return counts;

  const machineIds = [...new Set(pending.map((p) => p.machine_id))];
  const times = pending.map((p) => asDate(p.paid_at).getTime());
  const minAt = new Date(Math.min(...times)).toISOString();
  const maxAt = new Date(Math.max(...times)).toISOString();
  const machineList = sql.join(
    machineIds.map((m) => sql`${m}::uuid`),
    sql`, `,
  );

  const productTitles = await titlesByProduct(
    tx,
    org,
    pending.map((p) => p.product ?? ""),
  );
  const prices = await query<{ machine_id: string; title_id: string; price_ore: number | string }>(
    tx,
    sql`select machine_id::text as machine_id, title_id::text as title_id, price_ore
        from public.machine_sale_prices
        where organization_id = ${org}::uuid and machine_id in (${machineList})`,
  );
  const pricesBy = new Map<string, { titleId: string; priceOre: number }[]>();
  for (const p of prices) {
    const list = pricesBy.get(p.machine_id) ?? [];
    list.push({ titleId: p.title_id, priceOre: Number(p.price_ore) });
    pricesBy.set(p.machine_id, list);
  }

  const awish = await query<{
    id: string;
    machine_id: string;
    ordered_at: unknown;
    amount_ore: unknown;
  }>(
    tx,
    sql`select o.id::text as id, o.machine_id::text as machine_id, o.ordered_at, o.amount_ore
        from public.orders o
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        where o.organization_id = ${org}::uuid
          and ds.provider in ${AWISH_PROVIDERS}
          and o.machine_id in (${machineList})
          and o.ordered_at between ${minAt}::timestamptz - interval '5 minutes'
                               and ${maxAt}::timestamptz + interval '5 minutes'
          and not exists (
            select 1 from public.nayax_transactions n
            where n.organization_id = o.organization_id and n.order_id = o.id
              and n.status = 'matched_awish'
          )
          and not exists (
            select 1 from public.orders p
            where p.organization_id = o.organization_id and p.replaced_by_order_id = o.id
              and p.stock_gap_from is null
          )`,
  );
  const gaps = await query<{
    id: string;
    machine_id: string;
    title_id: string;
    stock_gap_from: unknown;
    ordered_at: unknown;
    amount_ore: unknown;
  }>(
    tx,
    sql`select o.id::text as id, o.machine_id::text as machine_id, o.title_id::text as title_id,
               o.stock_gap_from, o.ordered_at, o.amount_ore
        from public.orders o
        where o.organization_id = ${org}::uuid
          and o.stock_gap_from is not null and o.replaced_by_order_id is null
          and ${STOCK_ORDER}
          and o.machine_id in (${machineList})
          and o.ordered_at >= ${minAt}::timestamptz - interval '10 minutes'
          and o.stock_gap_from <= ${maxAt}::timestamptz + interval '10 minutes'
        order by o.ordered_at, o.external_id`,
  );

  const inferred = new Map<string, { titleId: string | null; source: string }>();
  const txns: MatchTxn[] = pending.map((p) => {
    const amount = Number(p.amount_ore);
    const byProduct = p.product ? productTitles.get(normalizeName(p.product)) : undefined;
    const byPrice = byProduct ? null : titleByPrice(amount, pricesBy.get(p.machine_id) ?? []);
    const titleId = byProduct ?? byPrice ?? null;
    inferred.set(p.id, {
      titleId,
      source: byProduct ? "product" : byPrice ? "price" : "none",
    });
    return {
      key: p.id,
      machineId: p.machine_id,
      paidAt: asDate(p.paid_at),
      amountOre: amount,
      // Bara varunamnet räknas som säker titel vid matchningen; priset är en gissning.
      titleId: byProduct ?? null,
    };
  });
  const decisions = matchNayax(
    txns,
    awish.map((a): MatchAwishOrder => ({
      id: a.id,
      machineId: a.machine_id,
      orderedAt: asDate(a.ordered_at),
      amountOre: Number(a.amount_ore),
    })),
    gaps.map((g): MatchGapOrder => ({
      id: g.id,
      machineId: g.machine_id,
      titleId: g.title_id,
      from: asDate(g.stock_gap_from),
      at: asDate(g.ordered_at),
      amountOre: Number(g.amount_ore),
    })),
  );

  const titleNames = new Map<string, string>();
  const wantedTitles = new Set<string>();
  for (const [, d] of decisions) if (d.kind === "gap") wantedTitles.add(d.titleId);
  for (const v of inferred.values()) if (v.titleId) wantedTitles.add(v.titleId);
  if (wantedTitles.size > 0) {
    const rows = await query<{ id: string; name: string }>(
      tx,
      sql`select id::text as id, name from public.titles
          where organization_id = ${org}::uuid and id in (${sql.join(
            [...wantedTitles].map((t) => sql`${t}::uuid`),
            sql`, `,
          )})`,
    );
    for (const r of rows) titleNames.set(r.id, r.name);
  }

  for (const p of pending) {
    const d = decisions.get(p.id) ?? { kind: "create" as const };
    if (d.kind === "awish") {
      await tx.execute(
        sql`update public.nayax_transactions
            set status = 'matched_awish', order_id = ${d.orderId}::uuid, title_source = 'awish'
            where organization_id = ${org}::uuid and id = ${p.id}::uuid`,
      );
      counts.matchedAwish += 1;
      continue;
    }
    const guess = inferred.get(p.id)!;
    const titleId = d.kind === "gap" ? d.titleId : guess.titleId;
    const titleSource = d.kind === "gap" ? "gap" : guess.source;
    const rawTitle = (
      p.product?.trim() ||
      (titleId ? titleNames.get(titleId) : undefined) ||
      NAYAX_UNKNOWN_TITLE
    ).slice(0, 200);
    const amount = Number(p.amount_ore);
    const [inserted] = await query<{ id: string }>(
      tx,
      sql`insert into public.orders
            (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
             amount_ore, payment_method, source_machine_id, machine_id, import_id, source_hash)
          values (${org}::uuid, ${sourceId}::uuid, ${p.transaction_id}, ${rawTitle},
                  ${titleId}::uuid, ${asDate(p.paid_at).toISOString()}::timestamptz, ${amount},
                  ${(p.payment_method ?? "Card").slice(0, 60)}, ${p.source_machine_id}::uuid,
                  ${p.machine_id}::uuid, ${importId}::uuid, md5(${`nayax:${p.transaction_id}`}))
          on conflict (organization_id, data_source_id, external_id) do nothing
          returning id::text as id`,
    );
    const orderId =
      inserted?.id ??
      (
        await query<{ id: string }>(
          tx,
          sql`select id::text as id from public.orders
              where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
                and external_id = ${p.transaction_id}`,
        )
      )[0]?.id;
    if (!orderId) throw new Error("Ordern från Nayax kunde inte sparas.");
    // Ersatte ordern en preliminär order (t45_stock_gap_replace)? Det kan också hända för ett
    // köp med titel som inte matchade på belopp.
    const [replaced] = await query<{ n: number }>(
      tx,
      sql`select count(*)::int as n from public.orders
          where organization_id = ${org}::uuid and replaced_by_order_id = ${orderId}::uuid
            and stock_gap_from is not null`,
    );
    const status = Number(replaced?.n ?? 0) > 0 ? "replaced_gap" : "created";
    await tx.execute(
      sql`update public.nayax_transactions
          set status = ${status}, order_id = ${orderId}::uuid,
              title_source = ${titleId ? titleSource : "none"}
          where organization_id = ${org}::uuid and id = ${p.id}::uuid`,
    );
    if (status === "replaced_gap") counts.replacedGap += 1;
    else counts.created += 1;
    counts.createdOre += amount;
    if (!titleId) counts.untitled += 1;
  }
  return counts;
}

/**
 * Läser in köp och återbetalningar från Nayax (fil eller Lynx) och stämmer av. Samma
 * transaktions-id en gång till ändrar inget. Returnerar sammanfattningen.
 */
export async function importNayaxSales(
  db: Db,
  input: {
    organizationId: string;
    sales: readonly NayaxSale[];
    trigger: "upload" | "schedule";
    fileName: string;
    fileSha256?: string;
    actorUserId: string | null;
  },
): Promise<NayaxImportSummary> {
  const org = input.organizationId;
  return db.transaction(async (tx) => {
    await lockOrg(tx, org);
    const sourceId = await nayaxSourceId(tx, org);
    const summary = emptySummary();
    summary.transactions = input.sales.length;

    const machineIds = await upsertNayaxMachines(
      tx,
      org,
      sourceId,
      input.sales.map((s) => ({ key: machineKey(s.machine), ...s.machine })),
    );

    if (input.trigger === "upload") {
      await refuseShiftedTimes(
        tx,
        org,
        input.sales.filter((s) => s.kind === "sale"),
        machineIds,
      );
    }

    const sha256 =
      input.fileSha256 ??
      createHash("sha256")
        .update(JSON.stringify(input.sales.map((s) => [s.kind, s.transactionId, s.amountOre])))
        .digest("hex");
    const [created] = await query<{ id: string }>(
      tx,
      sql`insert into public.imports (
            organization_id, data_source_id, trigger, file_name, file_sha256, storage_path,
            parser_version, mapping, status, started_at, created_by
          ) values (
            ${org}::uuid, ${sourceId}::uuid, ${input.trigger}, ${input.fileName.slice(0, 200)},
            ${sha256}, ${`${org}/${sourceId}/nayax-${sha256}`}, ${NAYAX_PARSER_VERSION},
            '{}'::jsonb, 'running', clock_timestamp(), ${input.actorUserId}::uuid
          )
          returning id::text as id`,
    );
    if (!created) throw new Error("Importen kunde inte skapas.");
    const importId = created.id;
    summary.importId = importId;

    const row = (s: NayaxSale, status: string, transactionId: string) => ({
      transaction_id: transactionId,
      source_machine_id: machineIds.get(machineKey(s.machine)) ?? null,
      paid_at: s.paidAt.toISOString(),
      amount_ore: s.amountOre,
      currency: s.currency,
      product: s.product,
      payment_method: s.paymentMethod,
      status,
      refunded_at: status === "refunded" ? s.paidAt.toISOString() : null,
    });
    const insertRows = async (rows: ReturnType<typeof row>[]): Promise<Set<string>> => {
      if (rows.length === 0) return new Set();
      const inserted = await query<{ transaction_id: string }>(
        tx,
        sql`insert into public.nayax_transactions
              (organization_id, data_source_id, transaction_id, source_machine_id, paid_at,
               amount_ore, currency, product, payment_method, status, refunded_at, import_id)
            select ${org}::uuid, ${sourceId}::uuid, r.transaction_id, r.source_machine_id,
                   r.paid_at, r.amount_ore, r.currency, r.product, r.payment_method, r.status,
                   r.refunded_at, ${importId}::uuid
            from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
              as r(transaction_id text, source_machine_id uuid, paid_at timestamptz,
                   amount_ore bigint, currency text, product text, payment_method text,
                   status text, refunded_at timestamptz)
            on conflict (organization_id, data_source_id, transaction_id) do nothing
            returning transaction_id`,
      );
      return new Set(inserted.map((r) => r.transaction_id));
    };

    // Återbetalningar: köpet räknas inte (om det inte redan är en order). En återbetalning av
    // ett köp som inte är inläst sparas som återbetalt, så att köpet aldrig räknas.
    const refunds = input.sales.filter((s) => s.kind === "refund");
    const refundedIds = new Set(refunds.map((r) => r.refundOf ?? r.transactionId));
    summary.refunded = refundedIds.size;
    if (refunds.length > 0) {
      const ids = [...refundedIds];
      const touched = await query<{ transaction_id: string; status: string }>(
        tx,
        sql`with hit as (
              select n.id, n.status as old_status
              from public.nayax_transactions n
              where n.organization_id = ${org}::uuid and n.data_source_id = ${sourceId}::uuid
                and n.transaction_id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
              for update
            )
            update public.nayax_transactions n
            set refunded_at = coalesce(n.refunded_at, clock_timestamp()),
                status = case when hit.old_status in ('pending', 'unmapped') then 'refunded'
                              else n.status end
            from hit
            where n.organization_id = ${org}::uuid and n.id = hit.id
            returning n.transaction_id, hit.old_status as status`,
      );
      const known = new Set(touched.map((t) => t.transaction_id));
      summary.refundedCounted = touched.filter((t) =>
        ["created", "replaced_gap"].includes(t.status),
      ).length;
      const unknown = refunds.filter((r) => !known.has(r.refundOf ?? r.transactionId));
      const seen = new Set<string>();
      await insertRows(
        unknown
          .filter((r) => {
            const id = r.refundOf ?? r.transactionId;
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .map((r) => row(r, "refunded", r.refundOf ?? r.transactionId)),
      );
    }

    const sales = input.sales.filter((s) => s.kind === "sale" && !refundedIds.has(s.transactionId));
    const fresh = await insertRows(sales.map((s) => row(s, "pending", s.transactionId)));
    summary.alreadyKnown = sales.length - fresh.size;

    const counts = await reconcilePending(tx, org, sourceId, importId);
    summary.matchedAwish = counts.matchedAwish;
    summary.replacedGap = counts.replacedGap;
    summary.created = counts.created;
    summary.createdOre = counts.createdOre;
    summary.untitled = counts.untitled;
    summary.unmapped = counts.unmapped;
    summary.kiosk = counts.kiosk;
    if (counts.unmapped > 0) {
      const names = await query<{ name: string }>(
        tx,
        sql`select distinct coalesce(sm.external_name, sm.external_id) as name
            from public.nayax_transactions n
            join public.source_machines sm on sm.organization_id = n.organization_id
             and sm.id = n.source_machine_id
            where n.organization_id = ${org}::uuid and n.data_source_id = ${sourceId}::uuid
              and n.status = 'unmapped'
            order by 1
            limit 10`,
      );
      summary.unmappedMachines = names.map((n) => n.name);
    }

    // Preliminära order i underlagets tidsspann (per automat) som Nayax inte har.
    const spans = new Map<string, { min: number; max: number }>();
    for (const s of sales) {
      const sm = machineIds.get(machineKey(s.machine));
      if (!sm) continue;
      const t = s.paidAt.getTime();
      const span = spans.get(sm) ?? { min: t, max: t };
      spans.set(sm, { min: Math.min(span.min, t), max: Math.max(span.max, t) });
    }
    if (spans.size > 0) {
      const payload = [...spans.entries()].map(([sm, s]) => ({
        source_machine_id: sm,
        min_at: new Date(s.min).toISOString(),
        max_at: new Date(s.max).toISOString(),
      }));
      const [gaps] = await query<{ n: number }>(
        tx,
        sql`select count(*)::int as n
            from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
              as r(source_machine_id uuid, min_at timestamptz, max_at timestamptz)
            join public.source_machines sm on sm.organization_id = ${org}::uuid
             and sm.id = r.source_machine_id and sm.machine_id is not null
            join public.orders o on o.organization_id = sm.organization_id
             and o.machine_id = sm.machine_id
             and o.stock_gap_from is not null and o.replaced_by_order_id is null
             and o.test_purchase_at is null
             and o.stock_gap_from >= r.min_at and o.ordered_at <= r.max_at`,
      );
      summary.gapsWithoutNayax = Number(gaps?.n ?? 0);
    }

    const newOrders = summary.created + summary.replacedGap;
    await tx.execute(
      sql`update public.imports
          set rows_total = ${input.sales.length}, rows_new = ${newOrders},
              rows_duplicate = ${summary.alreadyKnown + summary.matchedAwish},
              rows_conflict = 0, rows_error = 0,
              mapping = ${JSON.stringify({ nayax: summary })}::jsonb,
              status = 'succeeded', finished_at = clock_timestamp()
          where organization_id = ${org}::uuid and id = ${importId}::uuid`,
    );
    return summary;
  });
}

/** Förskjutningar (timmar) som prövas: lokal tid i en GMT-kolumn eller tvärtom, sommartid. */
const SHIFT_HOURS = [-3, -2, -1, 1, 2, 3];

/**
 * Skydd mot dubbelräkning: står filens tider i fel tidszon (t.ex. svensk tid i en kolumn som
 * läses som GMT) matchar inget köp Awishs order (högst 3 min isär) och alla blir nya köp. Matchar
 * köpen Awishs order klart bättre när tiderna flyttas hela timmar nekas filen (inget sparas).
 */
async function refuseShiftedTimes(
  tx: Tx,
  org: string,
  sales: readonly NayaxSale[],
  machineIds: ReadonlyMap<string, string>,
): Promise<void> {
  const payload = sales.flatMap((s) => {
    const sm = machineIds.get(machineKey(s.machine));
    return sm ? [{ sm, at: s.paidAt.toISOString(), ore: s.amountOre }] : [];
  });
  if (payload.length < 3) return;
  const rows = await query<{ shift: number; n: number }>(
    tx,
    sql`with s as (
          select r.at, r.ore, sm.machine_id
          from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
            as r(sm uuid, at timestamptz, ore bigint)
          join public.source_machines sm on sm.organization_id = ${org}::uuid and sm.id = r.sm
          where sm.machine_id is not null
        ),
        shifts as (
          select (jsonb_array_elements_text(${JSON.stringify([0, ...SHIFT_HOURS])}::jsonb))::int as shift
        )
        select h.shift, count(*) filter (where exists (
                 select 1 from public.orders o
                 join public.data_sources ds on ds.organization_id = o.organization_id
                  and ds.id = o.data_source_id
                 where o.organization_id = ${org}::uuid
                   and ds.provider in ${AWISH_PROVIDERS}
                   and o.machine_id = s.machine_id and o.amount_ore = s.ore
                   and o.ordered_at between s.at + make_interval(hours => h.shift) - interval '3 minutes'
                                        and s.at + make_interval(hours => h.shift) + interval '3 minutes'
               ))::int as n
        from shifts h cross join s
        group by h.shift`,
  );
  const at = (shift: number) => Number(rows.find((r) => Number(r.shift) === shift)?.n ?? 0);
  const base = at(0);
  let best = 0;
  let bestShift = 0;
  for (const shift of SHIFT_HOURS) {
    if (at(shift) > best) {
      best = at(shift);
      bestShift = shift;
    }
  }
  if (best >= 3 && best >= 2 * base + 2) {
    const hours = Math.abs(bestShift);
    throw new NayaxFileError(
      `Tiderna i filen verkar vara förskjutna ${hours} ${hours === 1 ? "timme" : "timmar"} ` +
        `(${best} köp stämmer med Awish om tiden flyttas, ${base} som den står). Inget lästes in. ` +
        "Exportera igen med tiden i GMT (Settlement Time) eller med automatens tid (Machine AuTime).",
    );
  }
}

/**
 * Synken (./stock.ts) såg Awish saldo sjunka för en titel i automaten. Köp från Nayax utan
 * titel i samma automat och tidsfönster med samma belopp får titeln (en per pack, äldst
 * först), så att minskningen förklaras av ett riktigt köp i stället för en preliminär order.
 * Returnerar antalet köp som fick titeln.
 */
export async function claimUntitledNayaxOrders(
  tx: Tx,
  input: {
    org: string;
    machineId: string;
    titleId: string;
    priceOre: number;
    from: Date;
    at: Date;
    limit: number;
  },
): Promise<number> {
  if (input.limit <= 0) return 0;
  const rows = await query<{ id: string }>(
    tx,
    sql`select o.id::text as id
        from public.orders o
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        where o.organization_id = ${input.org}::uuid and ds.provider = 'nayax'
          and o.machine_id = ${input.machineId}::uuid and o.title_id is null
          and o.replaced_by_order_id is null and ${STOCK_ORDER}
          and o.amount_ore = ${input.priceOre}
          and o.ordered_at between ${input.from.toISOString()}::timestamptz - interval '10 minutes'
                               and ${input.at.toISOString()}::timestamptz
        order by o.ordered_at, o.id
        limit ${input.limit}
        for update of o skip locked`,
  );
  for (const r of rows) {
    await tx.execute(
      sql`update public.orders set title_id = ${input.titleId}::uuid
          where organization_id = ${input.org}::uuid and id = ${r.id}::uuid and title_id is null`,
    );
    await tx.execute(
      sql`update public.nayax_transactions set title_source = 'drop'
          where organization_id = ${input.org}::uuid and order_id = ${r.id}::uuid
            and status in ('created', 'replaced_gap')`,
    );
  }
  return rows.length;
}

/** Lynx API hämtar automatens köp (senast inom 10 min) och automaten är kopplad. */
export const NAYAX_FRESH_MS = 10 * 60_000;

/**
 * Täcker Nayax automaten just nu? Då skapas inga preliminära order från saldot: köpen kommer
 * från Nayax (en minskning utan köp blir en vanlig inventering). Per automat: automatens köp
 * hämtades inom NAYAX_FRESH_MS (config.nayax.<lynx|login>.fetchedAt, lynx-sync.ts), eller hela
 * källan hämtades (lastOkAt). En körning som tidsgränsen kortade täcker alltså de automater
 * den hann med, och bara dem.
 */
export async function nayaxCoversMachine(
  tx: Tx,
  org: string,
  machineId: string,
  at: Date,
): Promise<boolean> {
  const [row] = await query<{ ok: boolean }>(
    tx,
    sql`select exists (
          select 1 from public.data_sources ds
          join public.source_machines sm on sm.organization_id = ds.organization_id
           and sm.data_source_id = ds.id and sm.machine_id = ${machineId}::uuid
          where ds.organization_id = ${org}::uuid and ds.provider = 'nayax'
            and ds.archived_at is null and ds.status <> 'paused'
            and (
              (ds.secret_ref is not null
               and greatest(
                     (ds.config #>> '{nayax,lynx,lastOkAt}')::timestamptz,
                     (ds.config #> '{nayax,lynx,fetchedAt}' ->> sm.external_id)::timestamptz)
                   >= ${at.toISOString()}::timestamptz - ${`${NAYAX_FRESH_MS / 1000} seconds`}::interval)
              -- Nayax-inloggningen (login-sync.ts), så länge den inte är stoppad.
              or (coalesce(ds.config #>> '{nayax,login,halted}', 'false') = 'false'
                  and greatest(
                        (ds.config #>> '{nayax,login,lastOkAt}')::timestamptz,
                        (ds.config #> '{nayax,login,fetchedAt}' ->> sm.external_id)::timestamptz)
                      >= ${at.toISOString()}::timestamptz - ${`${NAYAX_FRESH_MS / 1000} seconds`}::interval)
            )
        ) as ok`,
  );
  return row?.ok === true;
}

/** Hur långt bakåt ett köp som Awish saldo inte visat räknas (påfyllning och Awish som kommer ikapp). */
export const AWISH_CATCH_UP_DAYS = 7;

/**
 * Köp som Awish saldo (facken) inte har visat: ordern kommer från Nayax och ingen minskning i
 * Awish saldo har förklarat den. Det gäller en Nayax-order som inte ersatte en preliminär order
 * från saldot och inte fick titeln av en minskning (title_source 'drop'), en 'nayax-bild:…'-order,
 * och Awishs sena order som ersatt en sådan Nayax-order (t44). `o` är ordern, `ds` dess källa.
 */
const UNSEEN_BY_AWISH = sql`(
  (ds.provider::text = 'nayax' and not exists (
     select 1 from public.orders g
     where g.organization_id = o.organization_id and g.replaced_by_order_id = o.id
       and g.external_id not like 'nayax-bild:%')
   and not exists (
     select 1 from public.nayax_transactions nt
     where nt.organization_id = o.organization_id and nt.order_id = o.id
       and nt.title_source = 'drop'))
  or (ds.provider = 'awish_stock_gap' and o.external_id like 'nayax-bild:%')
  or exists (
     select 1 from public.orders n
     join public.data_sources nd on nd.organization_id = n.organization_id and nd.id = n.data_source_id
     where n.organization_id = o.organization_id and n.replaced_by_order_id = o.id
       and nd.provider::text = 'nayax'
       and not exists (
         select 1 from public.orders g
         where g.organization_id = n.organization_id and g.replaced_by_order_id = n.id
           and g.external_id not like 'nayax-bild:%')
       and not exists (
         select 1 from public.nayax_transactions nt
         where nt.organization_id = n.organization_id and nt.order_id = n.id
           and nt.title_source = 'drop'))
)`;

/**
 * Per titel på automatens plats: försäljningshändelser efter senaste inventeringen (de sänker
 * saldot just nu), de senaste AWISH_CATCH_UP_DAYS dagarna, för köp som Awish saldo inte har visat (UNSEEN_BY_AWISH). Visar Awish fler
 * pack än saldot är skillnaden upp till det antalet köp som Awish inte sett, ingen påfyllning
 * (./../awish/stock.ts drar då inget ur vårt lager).
 */
export async function salesUnseenByAwish(
  tx: Tx,
  input: { org: string; locationId: string; at: Date },
): Promise<Map<string, number>> {
  const rows = await query<{ title_id: string; n: number }>(
    tx,
    sql`select e.title_id::text as title_id, count(*)::int as n
        from public.stock_events e
        join public.orders o on o.organization_id = e.organization_id and o.id = e.order_id
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        where e.organization_id = ${input.org}::uuid and e.location_id = ${input.locationId}::uuid
          and e.kind = 'sale' and ${STOCK_ORDER} and o.replaced_by_order_id is null
          and e.occurred_at > ${input.at.toISOString()}::timestamptz
                              - ${`${AWISH_CATCH_UP_DAYS} days`}::interval
          and not exists (
            select 1 from public.stock_events c
            where c.organization_id = e.organization_id and c.location_id = e.location_id
              and c.title_id = e.title_id and c.kind = 'count'
              and (c.occurred_at, c.seq) > (e.occurred_at, e.seq))
          and ${UNSEEN_BY_AWISH}
        group by e.title_id`,
  );
  return new Map(rows.map((r) => [r.title_id, Number(r.n)]));
}

/**
 * Per titel i automaten: räknade köp med titel som Awish saldo inte har visat (UNSEEN_BY_AWISH)
 * och som en senare inventering (Awish stillastående antal) redan har skrivit över, de senaste
 * AWISH_CATCH_UP_DAYS dagarna och efter senaste inventeringen i appen. Sjunker Awish saldo
 * sedan för titeln är det Awish som kommer ikapp med köpen, inga nya köp: ./../awish/stock.ts
 * skapar inga preliminära order för den delen (köpen räknas redan, från Nayax).
 */
export async function overwrittenSalesUnseenByAwish(
  tx: Tx,
  input: { org: string; machineId: string; locationId: string; at: Date },
): Promise<Map<string, number>> {
  const rows = await query<{ title_id: string; n: number }>(
    tx,
    sql`select o.title_id::text as title_id, count(*)::int as n
        from public.orders o
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        left join public.stock_events e
          on e.organization_id = o.organization_id and e.order_id = o.id and e.kind = 'sale'
        where o.organization_id = ${input.org}::uuid and o.machine_id = ${input.machineId}::uuid
          and o.title_id is not null and ${STOCK_ORDER}
          and o.replaced_by_order_id is null
          and o.ordered_at <= ${input.at.toISOString()}::timestamptz
          and o.ordered_at > ${input.at.toISOString()}::timestamptz
                             - ${`${AWISH_CATCH_UP_DAYS} days`}::interval
          and (e.id is null or exists (
            select 1 from public.stock_events c
            where c.organization_id = e.organization_id and c.location_id = e.location_id
              and c.title_id = e.title_id and c.kind = 'count'
              and (c.occurred_at, c.seq) > (e.occurred_at, e.seq)))
          and not exists (
            select 1 from public.stock_events m
            where m.organization_id = o.organization_id and m.location_id = ${input.locationId}::uuid
              and m.title_id = o.title_id and m.kind = 'count' and m.source is null
              and m.occurred_at >= o.ordered_at)
          and ${UNSEEN_BY_AWISH}
        group by o.title_id`,
  );
  return new Map(rows.map((r) => [r.title_id, Number(r.n)]));
}
