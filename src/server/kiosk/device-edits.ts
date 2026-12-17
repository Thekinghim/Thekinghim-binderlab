/**
 * Automatens egna ändringar och appbytet (docs/automat-api.md B.5 och B.7), projicerade ur
 * kiosk_events (./events.ts):
 *
 * - price_changed: priset i utkastet (kiosk_slot_prices) när händelsen är nyare än utkastets
 *   senaste ändring (senaste ändringen vinner), med källan "automaten" och tiden. En äldre
 *   händelse sparas bara som automatens pris (device_price_*): "Binderlabs pris är nyare".
 *   Publiceras aldrig av sig själv; prisvakten körs efteråt (./device-api.ts).
 * - product_changed: samma regel för namn, dold, kapacitet, kategori, populär och nyhet.
 * - ota_*: bytets läge (kiosk_app_rollouts), bara framåt. Misslyckas ett byte pausas versionen
 *   för alla automater tills ägaren återupptar den.
 *
 * Binderlab vinner också när en publicering efter automatens version (basedOnRevision, annars
 * den senaste före ändringen) bytte värdet: automaten släpper då sin egen ändring (B.5), så
 * utkastet ska inte ta den. En händelse med clockTrusted:false vinner aldrig.
 *
 * Tiden är händelsens occurredAt (redan rättad för automatens klocka), men aldrig senare än
 * när servern tog emot den. Systemrollen; bara automatens eget utkastpris (kiosk_slot_prices), aldrig butikens pris mot kund.
 */

import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Db, Tx } from "@/db/client";

import { ProjectionError } from "./projection-error";

type Executor = Db | Tx;
type Row = Record<string, unknown>;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

interface Scope {
  readonly orgId: string;
  readonly machineId: string;
}

interface EventLike {
  readonly id: string;
  readonly kind: string;
  readonly occurredAt: Date;
  /** När servern tog emot händelsen (kiosk_events.received_at). */
  readonly receivedAt?: Date;
  readonly payload: Record<string, unknown>;
}

const slotCode = z.string().regex(/^[A-Z][0-9]{1,2}$/, "Ogiltigt fack.");

export const priceChangedPayload = z.object({
  slot: slotCode,
  priceOre: z.number().int().min(0).max(9_999_900, "Priset är för högt."),
  previousPriceOre: z.number().int().min(0).max(9_999_900).nullable().optional(),
  basedOnRevision: z.number().int().min(0).nullable().optional(),
});

export const productChangedPayload = z.object({
  slot: slotCode,
  changes: z
    .object({
      name: z.string().trim().max(80).nullable().optional(),
      hidden: z.boolean().optional(),
      capacity: z.number().int().min(1).max(999).nullable().optional(),
      category: z.enum(["booster", "box", "graded"]).nullable().optional(),
      isPopular: z.boolean().optional(),
      isNew: z.boolean().optional(),
    })
    .strip(),
});

function parse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const r = schema.safeParse(payload);
  if (!r.success) throw new ProjectionError(r.error.issues[0]?.message ?? "Ogiltig händelse.");
  return r.data;
}

async function liveSlot(tx: Executor, scope: Scope, code: string): Promise<string> {
  const [row] = await q<{ id: string }>(
    tx,
    sql`select id::text as id from public.kiosk_slots
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
          and slot_code = ${code} and archived_at is null`,
  );
  if (!row) throw new ProjectionError(`Okänt fack ${code}.`);
  return row.id;
}

export const DEVICE_PRICE_OLDER_NOTE = "Binderlabs pris är nyare.";
export const DEVICE_PRODUCT_OLDER_NOTE = "Binderlabs fack är nyare.";

/**
 * Tiden som jämförs: händelsens occurredAt, men aldrig senare än när servern tog emot den (en
 * klocka som går före vinner annars varje jämförelse).
 */
export function deviceEditTime(e: Pick<EventLike, "occurredAt" | "receivedAt">): Date {
  const occurred = e.occurredAt.getTime();
  const received = e.receivedAt?.getTime();
  return new Date(
    received !== undefined && Number.isFinite(received) ? Math.min(occurred, received) : occurred,
  );
}

/** En händelse från en start utan rättad klocka (C.3) vinner aldrig över Binderlab. */
export function clockUntrusted(payload: Record<string, unknown>): boolean {
  return payload.clockTrusted === false;
}

type ConfigSlotValues = Record<string, unknown>;

interface PublishedForSlot {
  /** Facket i den senast publicerade versionen (null om facket inte finns där). */
  readonly latest: ConfigSlotValues | null;
  /** Facket i versionen automaten utgick från (null om den inte går att hitta). */
  readonly base: ConfigSlotValues | null;
  /** Den senaste versionen publicerades efter ändringen på automaten. */
  readonly publishedAfter: boolean;
}

/**
 * Det automaten utgick från och det som publicerats sedan. Basen är basedOnRevision, annars den
 * senaste versionen som publicerades före ändringen. null: inget publicerat efter basen.
 */
async function publishedSince(
  tx: Executor,
  scope: Scope,
  slot: string,
  basedOnRevision: number | null,
  at: Date,
): Promise<PublishedForSlot | null> {
  const slotOf = (rev: SQL) =>
    sql`(select x from jsonb_array_elements(coalesce(${rev}->'slots', '[]'::jsonb)) x where x->>'code' = ${slot} limit 1)`;
  const [latest] = await q<{ revision: number; slot: ConfigSlotValues | null; after: boolean }>(
    tx,
    sql`select c.revision, ${slotOf(sql`c.body`)} as slot,
               c.published_at >= ${at.toISOString()}::timestamptz as after
        from public.kiosk_configs c
        where c.organization_id = ${scope.orgId}::uuid and c.machine_id = ${scope.machineId}::uuid
        order by c.revision desc
        limit 1`,
  );
  if (!latest) return null;
  const [base] = await q<{ revision: number; slot: ConfigSlotValues | null }>(
    tx,
    basedOnRevision !== null
      ? sql`select c.revision, ${slotOf(sql`c.body`)} as slot
            from public.kiosk_configs c
            where c.organization_id = ${scope.orgId}::uuid and c.machine_id = ${scope.machineId}::uuid
              and c.revision = ${basedOnRevision}::int`
      : sql`select c.revision, ${slotOf(sql`c.body`)} as slot
            from public.kiosk_configs c
            where c.organization_id = ${scope.orgId}::uuid and c.machine_id = ${scope.machineId}::uuid
              and c.published_at < ${at.toISOString()}::timestamptz
            order by c.revision desc
            limit 1`,
  );
  const baseRevision = base ? Number(base.revision) : (basedOnRevision ?? 0);
  if (baseRevision >= Number(latest.revision)) return null;
  return { latest: latest.slot ?? null, base: base?.slot ?? null, publishedAfter: latest.after };
}

/**
 * Har Binderlab publicerat ett annat värde för fältet efter versionen automaten utgick från?
 * Då tappar automaten sin egen ändring (B.5: servern vinner) och utkastet ska inte ta den.
 */
export function serverChangedSince(
  pub: PublishedForSlot | null,
  key: string,
  deviceValue: unknown,
): boolean {
  if (!pub || !pub.latest || !(key in pub.latest)) return false;
  const latest = pub.latest[key] ?? null;
  if (latest === (deviceValue ?? null)) return false;
  if (pub.base && key in pub.base) return latest !== (pub.base[key] ?? null);
  // Basen saknas: publicerat efter ändringen räknas som Binderlabs ändring.
  return pub.publishedAfter;
}

/** price_changed → utkastets pris (senaste ändringen vinner). Svarar en notering eller null. */
export async function projectPriceChanged(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const p = parse(priceChangedPayload, e.payload);
  const slotId = await liveSlot(tx, scope, p.slot);
  const when = deviceEditTime(e);
  const at = when.toISOString();
  const pub = await publishedSince(tx, scope, p.slot, p.basedOnRevision ?? null, when);
  const serverWins = serverChangedSince(pub, "priceOre", p.priceOre);
  const untrusted = clockUntrusted(e.payload);
  const [current] = await q<{ id: string; newer: boolean }>(
    tx,
    sql`select id::text as id,
               coalesce(price_changed_at, updated_at) >= ${at}::timestamptz as newer
        from public.kiosk_slot_prices
        where organization_id = ${scope.orgId}::uuid and slot_id = ${slotId}::uuid
        for update`,
  );
  if (!current) {
    const publishedPrice = Number(pub?.latest?.priceOre);
    const draft = serverWins && Number.isInteger(publishedPrice) ? publishedPrice : p.priceOre;
    await tx.execute(
      sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore,
            price_changed_at, price_source, device_price_ore, device_price_at)
          values (${scope.orgId}::uuid, ${scope.machineId}::uuid, ${slotId}::uuid, ${draft},
            ${at}::timestamptz, ${draft === p.priceOre ? "device" : "panel"}, ${p.priceOre}, ${at}::timestamptz)
          on conflict (organization_id, slot_id) do nothing`,
    );
    return draft === p.priceOre ? null : DEVICE_PRICE_OLDER_NOTE;
  }
  if (!current.newer && !serverWins && !untrusted) {
    await tx.execute(
      sql`update public.kiosk_slot_prices
          set price_ore = ${p.priceOre}, price_changed_at = ${at}::timestamptz, price_source = 'device',
              device_price_ore = ${p.priceOre}, device_price_at = ${at}::timestamptz
          where organization_id = ${scope.orgId}::uuid and id = ${current.id}::uuid`,
    );
    return null;
  }
  // Binderlab ändrade (eller publicerade) priset efter automaten, eller automatens klocka var inte
  // rättad: utkastet står kvar, automatens pris sparas. Tiden för utkastets ändring fästs (en rad
  // från före migreringen har bara updated_at, som annars flyttas av den här uppdateringen).
  await tx.execute(
    sql`update public.kiosk_slot_prices
        set price_changed_at = coalesce(price_changed_at, updated_at),
            device_price_ore = case when device_price_at is null or device_price_at < ${at}::timestamptz
                                    then ${p.priceOre} else device_price_ore end,
            device_price_at = case when device_price_at is null or device_price_at < ${at}::timestamptz
                                   then ${at}::timestamptz else device_price_at end
        where organization_id = ${scope.orgId}::uuid and id = ${current.id}::uuid`,
  );
  return DEVICE_PRICE_OLDER_NOTE;
}

const PRODUCT_KEYS = ["name", "hidden", "capacity", "category", "isPopular", "isNew"] as const;
type ProductKey = (typeof PRODUCT_KEYS)[number];

/**
 * product_changed → utkastets fack (senaste ändringen vinner). Ett fält som Binderlab publicerat
 * ett annat värde för efter automatens version tas inte (automaten släpper det själv); resten
 * skrivs tillsammans, eller ingenting när utkastet är nyare.
 */
export async function projectProductChanged(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const p = parse(productChangedPayload, e.payload);
  const slotId = await liveSlot(tx, scope, p.slot);
  const c = p.changes;
  const when = deviceEditTime(e);
  const at = when.toISOString();
  const sent = PRODUCT_KEYS.filter(
    (k) => Object.prototype.hasOwnProperty.call(c, k) && c[k] !== undefined,
  );
  if (sent.length === 0) return null;
  if (clockUntrusted(e.payload)) return DEVICE_PRODUCT_OLDER_NOTE;
  const basedOn = (e.payload as { basedOnRevision?: unknown }).basedOnRevision;
  const pub = await publishedSince(
    tx,
    scope,
    p.slot,
    typeof basedOn === "number" && Number.isInteger(basedOn) && basedOn >= 0 ? basedOn : null,
    when,
  );
  const deviceValue = (k: ProductKey): unknown => (k === "name" ? c.name?.trim() || null : c[k]);
  const take = new Set(sent.filter((k) => !serverChangedSince(pub, k, deviceValue(k))));
  if (take.size === 0) return DEVICE_PRODUCT_OLDER_NOTE;
  const has = (k: ProductKey) => take.has(k);
  const updated = await q<{ id: string }>(
    tx,
    sql`update public.kiosk_slots
        set display_name = case when ${has("name")} then ${c.name?.trim() || null} else display_name end,
            hidden = case when ${has("hidden")} then ${c.hidden ?? false} else hidden end,
            capacity = case when ${has("capacity")} then ${c.capacity ?? null}::int else capacity end,
            category = case when ${has("category")} then ${c.category ?? null} else category end,
            is_popular = case when ${has("isPopular")} then ${c.isPopular ?? false} else is_popular end,
            is_new = case when ${has("isNew")} then ${c.isNew ?? false} else is_new end,
            product_changed_at = ${at}::timestamptz,
            product_source = 'device'
        where organization_id = ${scope.orgId}::uuid and id = ${slotId}::uuid
          and coalesce(product_changed_at, created_at) < ${at}::timestamptz
        returning id::text as id`,
  );
  if (updated.length === 0) return DEVICE_PRODUCT_OLDER_NOTE;
  return take.size < sent.length ? DEVICE_PRODUCT_OLDER_NOTE : null;
}

// ---------------------------------------------------------------------------
// Appbytet (ota_*)
// ---------------------------------------------------------------------------

export const OTA_EVENT_KINDS = [
  "ota_downloaded",
  "ota_installing",
  "ota_installed",
  "ota_rolled_back",
  "ota_failed",
] as const;
export type OtaEventKind = (typeof OTA_EVENT_KINDS)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const otaPayload = z.object({
  // Automaten skickar "unknown" när den tappat sitt läge: sparas med en notering, parkeras inte.
  releaseId: z.string().max(64),
  versionCode: z.number().int().min(1).max(2_100_000_000).nullable().optional(),
  fromVersionCode: z.number().int().min(0).max(2_100_000_000).nullable().optional(),
  toVersionCode: z.number().int().min(0).max(2_100_000_000).nullable().optional(),
  reason: z.string().max(60).nullable().optional(),
  stage: z.string().max(20).nullable().optional(),
  detail: z.string().max(300).nullable().optional(),
});

const STATUS_OF: Record<OtaEventKind, string> = {
  ota_downloaded: "downloaded",
  ota_installing: "installing",
  ota_installed: "installed",
  ota_rolled_back: "rolled_back",
  ota_failed: "failed",
};

const RANK: Record<string, number> = {
  approved: 0,
  downloaded: 1,
  installing: 2,
  installed: 3,
  rolled_back: 3,
  failed: 3,
  cancelled: 3,
};

/** Bytet går bara framåt; ett avslut efter Avbryt sparas ändå (automaten bytte faktiskt). */
export function rolloutStep(stored: string, next: string): boolean {
  if (stored === next) return false;
  if (stored === "cancelled")
    return next === "installed" || next === "rolled_back" || next === "failed";
  return (RANK[next] ?? -1) > (RANK[stored] ?? 99);
}

export const UNKNOWN_RELEASE_NOTE = "Okänd appversion för automaten.";

/** Bytets händelser → kiosk_app_rollouts. En okänd version ger en notering (förgiftar inte). */
export async function projectOtaEvent(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const kind = e.kind as OtaEventKind;
  const p = parse(otaPayload, e.payload);
  const next = STATUS_OF[kind];
  if (!UUID_RE.test(p.releaseId)) return UNKNOWN_RELEASE_NOTE;
  const [row] = await q<{ id: string; status: string }>(
    tx,
    sql`select id::text as id, status from public.kiosk_app_rollouts
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
          and release_id = ${p.releaseId.toLowerCase()}::uuid
        order by approved_at desc
        limit 1
        for update`,
  );
  if (!row) return UNKNOWN_RELEASE_NOTE;
  if (!rolloutStep(row.status, next)) return null;
  const at = e.occurredAt.toISOString();
  const failed = next === "failed" || next === "rolled_back";
  await tx.execute(
    sql`update public.kiosk_app_rollouts
        set status = ${next},
            downloaded_at = case when ${next === "downloaded"} then coalesce(downloaded_at, ${at}::timestamptz) else downloaded_at end,
            installing_at = case when ${next === "installing"} then coalesce(installing_at, ${at}::timestamptz) else installing_at end,
            installed_at = case when ${next === "installed"} then ${at}::timestamptz else installed_at end,
            failed_at = case when ${failed} then ${at}::timestamptz else failed_at end,
            from_version_code = coalesce(from_version_code, ${p.fromVersionCode ?? null}::int),
            reason = case when ${failed} then ${p.reason ?? null} else reason end,
            stage = case when ${failed} then ${kind === "ota_rolled_back" ? "health" : (p.stage ?? null)} else stage end,
            detail = case when ${failed} then ${p.detail ?? null} else detail end
        where organization_id = ${scope.orgId}::uuid and id = ${row.id}::uuid`,
  );
  if (failed) await pauseRelease(tx, scope.orgId, p.releaseId.toLowerCase(), at, p.reason ?? kind);
  return null;
}

/** Ett misslyckat byte pausar versionen för alla automater (tills ägaren återupptar). */
export async function pauseRelease(
  tx: Executor,
  orgId: string,
  releaseId: string,
  atIso: string,
  reason: string,
): Promise<void> {
  await tx.execute(
    sql`update public.kiosk_app_releases
        set paused_at = ${atIso}::timestamptz, paused_reason = ${reason.slice(0, 60)}
        where organization_id = ${orgId}::uuid and id = ${releaseId}::uuid and paused_at is null`,
  );
}

// ---------------------------------------------------------------------------
// Fel (fault, B.6): sparas som rådata; läses här för Styrning.
// ---------------------------------------------------------------------------

export const faultPayload = z.object({
  code: z.string().regex(/^[A-Z0-9_]{1,40}$/),
  severity: z.enum(["info", "warning", "error", "critical"]).catch("error"),
  active: z.boolean().catch(true),
  slot: slotCode.nullable().optional().catch(null),
  latch: z.enum(["vend", "payment"]).nullable().optional().catch(null),
  message: z.string().max(200).nullable().optional().catch(null),
});
export type FaultPayload = z.infer<typeof faultPayload>;
