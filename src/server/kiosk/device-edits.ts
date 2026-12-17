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
 * Tiden är händelsens occurredAt (redan rättad för automatens klocka). Systemrollen; bara
 * automatens eget utkastpris (kiosk_slot_prices), aldrig butikens pris mot kund.
 */

import "server-only";

import { sql } from "drizzle-orm";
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

/** price_changed → utkastets pris (senaste ändringen vinner). Svarar en notering eller null. */
export async function projectPriceChanged(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const p = parse(priceChangedPayload, e.payload);
  const slotId = await liveSlot(tx, scope, p.slot);
  const at = e.occurredAt.toISOString();
  const [current] = await q<{ id: string; newer: boolean }>(
    tx,
    sql`select id::text as id,
               coalesce(price_changed_at, updated_at) >= ${at}::timestamptz as newer
        from public.kiosk_slot_prices
        where organization_id = ${scope.orgId}::uuid and slot_id = ${slotId}::uuid
        for update`,
  );
  if (!current) {
    await tx.execute(
      sql`insert into public.kiosk_slot_prices (organization_id, machine_id, slot_id, price_ore,
            price_changed_at, price_source, device_price_ore, device_price_at)
          values (${scope.orgId}::uuid, ${scope.machineId}::uuid, ${slotId}::uuid, ${p.priceOre},
            ${at}::timestamptz, 'device', ${p.priceOre}, ${at}::timestamptz)
          on conflict (organization_id, slot_id) do nothing`,
    );
    return null;
  }
  if (!current.newer) {
    await tx.execute(
      sql`update public.kiosk_slot_prices
          set price_ore = ${p.priceOre}, price_changed_at = ${at}::timestamptz, price_source = 'device',
              device_price_ore = ${p.priceOre}, device_price_at = ${at}::timestamptz
          where organization_id = ${scope.orgId}::uuid and id = ${current.id}::uuid`,
    );
    return null;
  }
  // Binderlab ändrade priset efter automaten: utkastet står kvar, automatens pris sparas.
  await tx.execute(
    sql`update public.kiosk_slot_prices
        set device_price_ore = ${p.priceOre}, device_price_at = ${at}::timestamptz
        where organization_id = ${scope.orgId}::uuid and id = ${current.id}::uuid
          and (device_price_at is null or device_price_at < ${at}::timestamptz)`,
  );
  return DEVICE_PRICE_OLDER_NOTE;
}

/** product_changed → utkastets fack (senaste ändringen vinner, hela ändringen eller ingenting). */
export async function projectProductChanged(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const p = parse(productChangedPayload, e.payload);
  const slotId = await liveSlot(tx, scope, p.slot);
  const c = p.changes;
  const at = e.occurredAt.toISOString();
  const has = (k: keyof typeof c) =>
    Object.prototype.hasOwnProperty.call(c, k) && c[k] !== undefined;
  if (
    !has("name") &&
    !has("hidden") &&
    !has("capacity") &&
    !has("category") &&
    !has("isPopular") &&
    !has("isNew")
  ) {
    return null;
  }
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
  return updated.length > 0 ? null : "Binderlabs fack är nyare.";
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

const otaPayload = z.object({
  releaseId: z.string().uuid("Ogiltig version."),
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

/** Bytets händelser → kiosk_app_rollouts. En okänd version ger en notering (förgiftar inte). */
export async function projectOtaEvent(
  tx: Executor,
  scope: Scope,
  e: EventLike,
): Promise<string | null> {
  const kind = e.kind as OtaEventKind;
  const p = parse(otaPayload, e.payload);
  const next = STATUS_OF[kind];
  const [row] = await q<{ id: string; status: string }>(
    tx,
    sql`select id::text as id, status from public.kiosk_app_rollouts
        where organization_id = ${scope.orgId}::uuid and machine_id = ${scope.machineId}::uuid
          and release_id = ${p.releaseId.toLowerCase()}::uuid
        order by approved_at desc
        limit 1
        for update`,
  );
  if (!row) return "Okänd appversion för automaten.";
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
