/**
 * Datakällor → kortet "Vndy": spara token, testa anslutningen, hämta nu, automaterna (med
 * koppling och hälsa) och varorna (koppling till titlar: automatiskt på namnet, ägaren kan
 * välja en annan). Bundet till en verifierad användare (Viewer); bara ägare och admin,
 * aldrig i en demo. Läsningen görs som användaren med RLS; anropen till Vndy och
 * skrivningarna av inläst data görs av servern (systemrollen) för just organisationens källa.
 *
 * Token lämnar aldrig servern: kortet får bara de fyra sista tecknen.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { getServiceDb, type Db, type Tx } from "@/db/client";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";
import { pgErrorOf } from "@/server/errors";

import type { VndyApi } from "./client";
import { retitleVndyOrders } from "./import";
import { pushStockToVndy, vndyMachinesOf } from "./push";
import { vndyPushEnabled } from "./push-flag";
import { findVndySourceId, query, vndySourceId, vndyState, vndyMachineState } from "./source";
import {
  pollVndySource,
  testVndyConnection,
  vndyNeededScopes,
  type VndyConnectionTest,
  type VndyPollResult,
} from "./sync";

export class VndySetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VndySetupError";
  }
}

export const saveVndyTokenSchema = z.object({
  token: z
    .string()
    .trim()
    .min(1, "Klistra in token från Vndy.")
    .max(4000, "Token får vara högst 4000 tecken.")
    .regex(/^\S+$/u, "Token får inte innehålla mellanslag eller radbrytningar.")
    .regex(/^vndy_/u, "Token från Vndy börjar med vndy_."),
});

export const mapVndyProductSchema = z.object({
  productId: z.string().trim().min(1).max(200),
  /**
   * En titel, "new" (ny titel med varans namn), "none" (koppla inte: ingen titel, kopplas
   * aldrig automatiskt och räknas inte i Att göra) eller null (ingen titel, koppla på namnet).
   */
  titleId: z.union([
    z.string().uuid("Välj en titel."),
    z.literal("new"),
    z.literal("none"),
    z.null(),
  ]),
});

export interface VndyDeps {
  serviceDb?: Db;
  connect?: (token: string) => VndyApi;
  now?: () => Date;
  env?: Record<string, string | undefined>;
}

async function asOperator<T>(viewer: Viewer, fn: (tx: Tx) => Promise<T>): Promise<T> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  return withUserDbFor(viewer.user, fn);
}

/** Ägare/admin och inte en demo. */
async function requireVndyOperator(viewer: Viewer): Promise<void> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new VndySetupError(DEMO_MESSAGES.integrations);
  }
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export interface VndyMachinePanel {
  /** source_machines.id */
  readonly id: string;
  readonly externalId: string;
  readonly name: string;
  readonly vmNumber: string | null;
  /** Kopplad automat i Binderlab. */
  readonly machine: { id: string; code: string; name: string; store: string | null } | null;
  readonly connected: boolean | null;
  readonly status: string | null;
  readonly lastSeen: string | null;
  readonly stockReadAt: string | null;
  readonly unmappedSlots: number | null;
  readonly health: {
    readonly doorOpen: boolean | null;
    readonly temperature: number | null;
    readonly openIssues: number;
    readonly firstIssue: string | null;
  } | null;
  /** Senaste sändningen till Vndy. */
  readonly lastPush: {
    readonly status: "ok" | "nothing" | "failed";
    readonly at: string;
    readonly error: string | null;
  } | null;
}

export interface VndyProductPanel {
  readonly productId: string;
  readonly name: string | null;
  readonly priceOre: number | null;
  readonly titleId: string | null;
  readonly titleName: string | null;
  /** none = ägaren valde att inte koppla varan (ingen titel, inte ett kort). */
  readonly match: "auto" | "manual" | "none" | null;
  /** Order från Vndy utan titel (väntar på kopplingen). */
  readonly untitledOrders: number;
  /** Varan ligger i ett fack (inte dolt) i en kopplad automat: utan titel räknas facket inte. */
  readonly inLane: boolean;
}

export interface VndyPanelData {
  source: {
    id: string;
    status: string;
    tokenLast4: string | null;
    tokenSavedAt: string | null;
    clientName: string | null;
    missingScopes: string[];
    lastSyncedAt: string | null;
    lastOkAt: string | null;
    lastTestAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    pushEnabled: boolean;
    machines: VndyMachinePanel[];
    products: VndyProductPanel[];
    titles: { id: string; name: string }[];
    transactions: number;
    pending: number;
    /** Väntande NEEDS_REFUND utan unitsDelivered (den utlämnade delen är okänd). */
    needsRefund: number;
    /** Köp som väntade längre än 30 dagar och inte läses om. */
    stale: number;
    refundOpen: number;
    untitledOrders: number;
    latestSaleAt: string | null;
  } | null;
}

/** Kortet: datakällan, automaterna, varorna och siffrorna (som användaren med RLS). */
export async function loadVndyPanelFor(
  viewer: Viewer,
  deps: Pick<VndyDeps, "env"> = {},
): Promise<VndyPanelData> {
  const org = viewer.organization.id;
  return asOperator(viewer, async (tx) => {
    const [row] = await query(
      tx,
      sql`select ds.id::text as id, ds.status::text as status, ds.config, ds.last_synced_at,
                 (select count(*) from public.vndy_transactions v
                   where v.organization_id = ds.organization_id and v.data_source_id = ds.id)::int as total,
                 (select count(*) from public.vndy_transactions v
                   where v.organization_id = ds.organization_id and v.data_source_id = ds.id
                     and v.outcome = 'pending')::int as pending,
                 (select count(*) from public.vndy_transactions v
                   where v.organization_id = ds.organization_id and v.data_source_id = ds.id
                     and v.outcome = 'pending' and v.vndy_status = 'NEEDS_REFUND')::int as needs_refund,
                 (select count(*) from public.vndy_transactions v
                   where v.organization_id = ds.organization_id and v.data_source_id = ds.id
                     and v.outcome = 'stale')::int as stale,
                 (select count(*) from public.vndy_transactions v
                   where v.organization_id = ds.organization_id and v.data_source_id = ds.id
                     and v.refund_open)::int as refund_open,
                 (select count(*) from public.orders o
                   where o.organization_id = ds.organization_id and o.data_source_id = ds.id
                     and o.title_id is null and o.replaced_by_order_id is null)::int as untitled,
                 (select max(o.ordered_at) from public.orders o
                   where o.organization_id = ds.organization_id and o.data_source_id = ds.id) as latest_sale_at
          from public.data_sources ds
          where ds.organization_id = ${org}::uuid and ds.provider = 'vndy'
            and ds.archived_at is null
          limit 1`,
    );
    if (!row) return { source: null };
    const id = String(row.id);
    const state = vndyState(row.config);
    const token = obj(state.token);
    const me = obj(state.me);
    const scopes = Array.isArray(me.scopes) ? me.scopes.filter((s) => typeof s === "string") : null;

    const machineRows = await query(
      tx,
      sql`select sm.id::text as id, sm.external_id, sm.external_name, sm.external_device_no,
                 sm.awish_online, sm.awish_status, sm.awish_seen_at,
                 m.id::text as machine_id, m.code, m.name as machine_name,
                 (select s.name from public.machine_placements p
                   join public.stores s on s.organization_id = p.organization_id and s.id = p.store_id
                   where p.organization_id = m.organization_id and p.machine_id = m.id
                     and p.valid_from <= current_date
                     and (p.valid_to is null or p.valid_to >= current_date)
                   order by p.valid_from desc limit 1) as store_name,
                 lp.status as push_status, lp.created_at as push_at, lp.error as push_error
          from public.source_machines sm
          left join public.machines m on m.organization_id = sm.organization_id and m.id = sm.machine_id
          left join lateral (
            select p.status, p.created_at, p.error from public.vndy_pushes p
            where p.organization_id = sm.organization_id and p.machine_id = sm.machine_id
            order by p.created_at desc, p.id desc limit 1
          ) lp on sm.machine_id is not null
          where sm.organization_id = ${org}::uuid and sm.data_source_id = ${id}::uuid
          order by m.code nulls last, sm.external_device_no nulls last, sm.external_id`,
    );
    const machines: VndyMachinePanel[] = machineRows.map((r) => {
      const ext = String(r.external_id);
      const ms = vndyMachineState(row.config, ext);
      const info = obj(ms.info);
      const health = obj(ms.health);
      const stock = obj(ms.stock);
      const issues = Array.isArray(health.openIssues) ? health.openIssues.map(obj) : [];
      const temp = num(health.temperature1) ?? num(health.temperature2);
      return {
        id: String(r.id),
        externalId: ext,
        name: String(r.external_name ?? "").trim() || ext,
        vmNumber: r.external_device_no === null ? null : String(r.external_device_no),
        machine: r.machine_id
          ? {
              id: String(r.machine_id),
              code: String(r.code),
              name: String(r.machine_name ?? ""),
              store: str(r.store_name),
            }
          : null,
        connected: typeof r.awish_online === "boolean" ? r.awish_online : null,
        status: str(r.awish_status) ?? str(info.status),
        lastSeen: str(info.lastSeen) ?? iso(r.awish_seen_at),
        stockReadAt: str(ms.stockReadAt),
        unmappedSlots: num(stock.unmappedSlots),
        health:
          Object.keys(health).length === 0
            ? null
            : {
                doorOpen: typeof health.doorOpen === "boolean" ? health.doorOpen : null,
                temperature: temp,
                openIssues: issues.length,
                firstIssue: str(issues[0]?.message) ?? str(issues[0]?.type),
              },
        lastPush:
          r.push_status === "ok" || r.push_status === "nothing" || r.push_status === "failed"
            ? {
                status: r.push_status,
                at: iso(r.push_at) ?? "",
                error: str(r.push_error),
              }
            : null,
      };
    });

    const productRows = await query(
      tx,
      sql`select p.product_id, p.name, p.price_ore, p.title_id::text as title_id, t.name as title_name,
                 p.match,
                 (select count(*) from public.vndy_order_products vo
                   join public.orders o on o.organization_id = vo.organization_id and o.id = vo.order_id
                   where vo.organization_id = p.organization_id and vo.data_source_id = p.data_source_id
                     and vo.product_id = p.product_id and o.title_id is null
                     and o.replaced_by_order_id is null)::int as untitled,
                 exists (select 1 from public.vndy_lanes l
                   join public.source_machines sm
                     on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
                   join public.machines m
                     on m.organization_id = sm.organization_id and m.id = sm.machine_id
                    and m.archived_at is null
                   where l.organization_id = p.organization_id and l.data_source_id = p.data_source_id
                     and l.product_id = p.product_id and not l.hidden
                     and sm.machine_id is not null) as in_lane
          from public.vndy_products p
          left join public.titles t on t.organization_id = p.organization_id and t.id = p.title_id
          where p.organization_id = ${org}::uuid and p.data_source_id = ${id}::uuid
          order by (p.title_id is null and p.match is distinct from 'none') desc, in_lane desc, lower(coalesce(p.name, p.product_id))`,
    );
    const products: VndyProductPanel[] = productRows.map((r) => ({
      productId: String(r.product_id),
      name: str(r.name),
      priceOre: r.price_ore === null ? null : Number(r.price_ore),
      titleId: str(r.title_id),
      titleName: str(r.title_name),
      match: r.match === "auto" || r.match === "manual" || r.match === "none" ? r.match : null,
      untitledOrders: Number(r.untitled ?? 0),
      inLane: r.in_lane === true,
    }));

    const titles =
      products.length === 0
        ? []
        : await query<{ id: string; name: string }>(
            tx,
            sql`select id::text as id, name from public.titles
                where organization_id = ${org}::uuid and archived_at is null and merged_into_id is null
                order by lower(name)
                limit 2000`,
          );

    return {
      source: {
        id,
        status: String(row.status),
        tokenLast4: str(token.tokenLast4),
        tokenSavedAt: str(token.savedAt),
        clientName: str(me.clientName),
        missingScopes: scopes
          ? vndyNeededScopes(deps.env ?? process.env).filter((s) => !scopes.includes(s))
          : [],
        lastSyncedAt: iso(row.last_synced_at),
        lastOkAt: str(state.lastOkAt),
        lastTestAt: str(state.lastTestAt),
        lastError: str(state.lastError),
        lastErrorAt: str(state.lastErrorAt),
        pushEnabled: vndyPushEnabled(deps.env ?? process.env),
        machines,
        products,
        titles: titles.map((t) => ({ id: String(t.id), name: String(t.name) })),
        transactions: Number(row.total ?? 0),
        pending: Number(row.pending ?? 0),
        needsRefund: Number(row.needs_refund ?? 0),
        stale: Number(row.stale ?? 0),
        refundOpen: Number(row.refund_open ?? 0),
        untitledOrders: Number(row.untitled ?? 0),
        latestSaleAt: iso(row.latest_sale_at),
      },
    };
  });
}

function rpcError(error: unknown): never {
  const pg = pgErrorOf(error);
  if (pg && ["22023", "42501", "P0002", "BL092"].includes(pg.code ?? "") && pg.message) {
    throw new VndySetupError(pg.message);
  }
  // Aldrig frågans parametrar (token) i felet.
  throw Object.assign(
    new Error(`vndy_save_token misslyckades${pg ? ` (SQLSTATE ${pg.code})` : ""}.`),
    pg ? { code: pg.code, severity: "ERROR" } : {},
  );
}

/** Sparar token (Vault). Skapar datakällan "Vndy" om den saknas. */
export async function saveVndyTokenFor(
  viewer: Viewer,
  input: z.infer<typeof saveVndyTokenSchema>,
  deps: VndyDeps = {},
): Promise<{ dataSourceId: string }> {
  await requireVndyOperator(viewer);
  const orgId = viewer.organization.id;
  const id = await vndySourceId(deps.serviceDb ?? getServiceDb(), orgId);
  await asOperator(viewer, async (tx) => {
    try {
      await tx.execute(
        sql`select public.vndy_save_token(${orgId}::uuid, ${id}::uuid, ${input.token})`,
      );
    } catch (error) {
      rpcError(error);
    }
  });
  return { dataSourceId: id };
}

async function operatorSourceId(viewer: Viewer): Promise<string> {
  const id = await asOperator(viewer, (tx) => findVndySourceId(tx, viewer.organization.id));
  if (!id) throw new VndySetupError("Spara token från Vndy först.");
  return id;
}

/** "Testa anslutningen": vem token tillhör, behörigheterna och automaterna (bara läsning). */
export async function testVndyConnectionFor(
  viewer: Viewer,
  deps: VndyDeps = {},
): Promise<VndyConnectionTest> {
  await requireVndyOperator(viewer);
  const id = await operatorSourceId(viewer);
  return testVndyConnection(
    { db: deps.serviceDb ?? getServiceDb(), connect: deps.connect, now: deps.now, env: deps.env },
    id,
  );
}

export const retryVndyPushSchema = z.object({
  machineId: z.string().uuid("Ogiltig automat."),
});

/**
 * "Försök igen" i Vndy-kortet: skickar automatens antal till Vndy en gång till (samma väg som
 * efter en påfyllning; planen räknas om mot Vndys antal nu). Ägare och admin, aldrig i en demo
 * och bara organisationens egna Vndy-automater.
 */
export async function retryVndyPushFor(
  viewer: Viewer,
  input: z.infer<typeof retryVndyPushSchema>,
  deps: VndyDeps = {},
): Promise<{ ok: boolean; message: string }> {
  await requireVndyOperator(viewer);
  const org = viewer.organization.id;
  const db = deps.serviceDb ?? getServiceDb();
  const env = deps.env ?? process.env;
  if (!vndyPushEnabled(env)) {
    return { ok: false, message: "Sändningen till Vndy är avstängd (VNDY_PUSH_ENABLED)." };
  }
  if ((await vndyMachinesOf(db, org, [input.machineId])).length === 0) {
    throw new VndySetupError("Automaten är inte kopplad till Vndy.");
  }
  const r = await pushStockToVndy(org, [input.machineId], {
    serviceDb: db,
    connect: deps.connect,
    env,
    now: deps.now,
    actorId: viewer.user.userId,
  });
  const m = r.status === "done" ? r.machines[0] : undefined;
  if (!m) return { ok: false, message: "Ingen token från Vndy är sparad." };
  if (m.status === "error") {
    return {
      ok: false,
      message: `Till Vndy gick det inte: ${(m.error ?? "okänt fel").replace(/[.!\s]+$/, "")}. Appen försöker igen själv.`,
    };
  }
  return {
    ok: true,
    message:
      m.status === "pushed"
        ? `Skickat till Vndy (${m.slotsUpdated} fack).`
        : "Vndy hade redan rätt antal.",
  };
}

/** "Hämta nu": samma som cron, men direkt. */
export async function pollVndyNowFor(viewer: Viewer, deps: VndyDeps = {}): Promise<VndyPollResult> {
  await requireVndyOperator(viewer);
  const id = await operatorSourceId(viewer);
  return pollVndySource(
    { db: deps.serviceDb ?? getServiceDb(), connect: deps.connect, now: deps.now, env: deps.env },
    id,
    { force: true },
  );
}

/**
 * Ägarens val för en vara: en titel (kopplingen blir "manual" och följer inte namnet), en ny
 * titel med varans namn, "koppla inte" (match = 'none': ingen titel och ingen automatisk
 * koppling igen, t.ex. en fel automatisk koppling eller en dryck) eller ingen (null: tillbaka
 * till automatiskt på namnet). Orderna för varan får titeln, utom i stängda månader; order som
 * redan fått en titel behåller den när kopplingen tas bort. Svarar antalet order som fick titeln.
 */
export async function mapVndyProductFor(
  viewer: Viewer,
  input: z.infer<typeof mapVndyProductSchema>,
  deps: VndyDeps = {},
): Promise<{ titleId: string | null; retitled: number; ignored: boolean }> {
  await requireVndyOperator(viewer);
  const org = viewer.organization.id;
  const sourceId = await operatorSourceId(viewer);
  const db = deps.serviceDb ?? getServiceDb();
  return db.transaction(async (tx) => {
    const [product] = await query<{ name: string | null }>(
      tx,
      sql`select name from public.vndy_products
          where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
            and product_id = ${input.productId}
          for update`,
    );
    if (!product) throw new VndySetupError("Varan finns inte. Ladda om sidan.");

    let titleId: string | null = null;
    if (input.titleId === "new") {
      const name = (product.name ?? "").trim();
      if (!name) throw new VndySetupError("Varan har inget namn. Välj en titel i listan.");
      const [inserted] = await query<{ id: string }>(
        tx,
        sql`insert into public.titles (organization_id, name, created_by)
            values (${org}::uuid, ${name.slice(0, 200)}, ${viewer.user.userId}::uuid)
            on conflict do nothing
            returning id::text as id`,
      );
      if (inserted) titleId = inserted.id;
      else {
        const [existing] = await query<{ id: string }>(
          tx,
          sql`select id::text as id from public.titles
              where organization_id = ${org}::uuid and lower(name) = lower(${name})
                and archived_at is null and merged_into_id is null
              order by created_at limit 1`,
        );
        if (!existing) throw new VndySetupError("Titeln kunde inte skapas. Välj en i listan.");
        titleId = existing.id;
      }
    } else if (input.titleId && input.titleId !== "none") {
      const [title] = await query<{ id: string }>(
        tx,
        sql`select id::text as id from public.titles
            where organization_id = ${org}::uuid and id = ${input.titleId}::uuid
              and archived_at is null`,
      );
      if (!title) throw new VndySetupError("Titeln finns inte eller är arkiverad.");
      titleId = title.id;
    }

    await tx.execute(
      sql`update public.vndy_products
          set title_id = ${titleId}::uuid,
              match = ${titleId !== null ? "manual" : input.titleId === "none" ? "none" : null}
          where organization_id = ${org}::uuid and data_source_id = ${sourceId}::uuid
            and product_id = ${input.productId}`,
    );
    const retitled =
      titleId === null
        ? 0
        : await retitleVndyOrders(tx, {
            org,
            sourceId,
            productId: input.productId,
            titleId,
            override: true,
          });
    return { titleId, retitled, ignored: titleId === null && input.titleId === "none" };
  });
}
