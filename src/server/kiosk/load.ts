/**
 * Data till Styrning (/automater/<kod>/styrning) för en automat med Egen app.
 *
 * Ägare, admin och läsare (läsaren ser allt men ändrar inget). Påfyllaren och butiken får null
 * (404): påfyllaren ändrar antal under Fyll på → Fack. Allt läses som användaren med RLS;
 * loggen (kiosk_actions, kiosk_events) är bara ägarens och adminens. Prisvaktens varningar
 * (med inköpspriset) bara för ägare och admin. Varje läsning för sig (keep): ett fel i en av
 * dem visas som en rad överst i stället för att ta ner sidan.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Tx } from "@/db/client";
import type { MemberRole } from "@/db/schema";
import { getRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { isDemoFor } from "@/server/demo/guard";
import { safeErrorForLog } from "@/server/errors";

import { COMMAND_KIND_LABEL, commandLine, type StockCommandKind } from "./commands-model";
import {
  compareSlotCodes,
  pendingSlotChanges,
  slotsOfBody,
  type PendingSlotChange,
} from "./config-model";
import { KIOSK_OFFLINE_AFTER_MS } from "./connectivity";
import { loadDeviceCommands, type DeviceCommandView } from "./device-commands";
import { faultPayload } from "./device-edits";
import type { DeviceHealth } from "./heartbeat-model";
import { MAX_PROJECTION_ATTEMPTS } from "./limits";
import { kioskMediaPreviewPath } from "./media";
import { kioskPriceWarning, loadKioskPriceGuard } from "./price-guard";
import type { RolloutView } from "./releases";
import { kioskStandardImageSrc } from "./standard-images";

type Row = Record<string, unknown>;

async function rows<T extends Row>(tx: Tx, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** En titel att välja i ett fack, med titelns bild för webben (eller null). */
export interface KioskTitleOption {
  readonly id: string;
  readonly name: string;
  readonly imageSrc: string | null;
}

export type KioskCountStatus = "raknat" | "uppskattat" | "behover_raknas";

export interface KioskSlotView {
  readonly id: string;
  readonly code: string;
  readonly motorAddr: number;
  readonly motorSlot: number;
  readonly titleId: string | null;
  readonly titleName: string | null;
  readonly displayName: string | null;
  /** Öre; utelämnat för den som inte ser kronor. null = inget pris satt. */
  readonly priceOre?: number | null;
  /** Priset ändrades senast på automaten (B.5): tiden. Bara roller som ser kronor. */
  readonly priceFromDeviceAt?: string | null;
  /** Automatens pris när Binderlabs var nyare ("Binderlabs pris är nyare"). */
  readonly olderDevicePrice?: { priceOre: number; at: string } | null;
  /** Namn, dold, kapacitet eller kategori ändrades senast på automaten: tiden. */
  readonly productFromDeviceAt?: string | null;
  readonly capacity: number | null;
  readonly hidden: boolean;
  readonly stopped: boolean;
  readonly stoppedReason: string | null;
  /** Automatens antal (null = okänt). */
  readonly quantity: number | null;
  readonly quantityAt: string | null;
  readonly countStatus: KioskCountStatus | null;
  /** Kommandon som väntar på automaten. */
  readonly pendingCommands: number;
  /** Ändringar i den senast skickade versionen som automaten inte kvitterat än. */
  readonly pendingChanges: readonly PendingSlotChange[];
}

export interface KioskCommandView {
  readonly id: string;
  readonly at: string;
  readonly text: string;
  readonly status: "pending" | "applied" | "conflict" | "cancelled";
  readonly deviceQuantity: number | null;
}

export interface KioskLogRow {
  readonly id: string;
  readonly at: string;
  readonly what: string;
  readonly status: "ok" | "failed" | "pending" | "blocked" | "unknown";
  /** Versionen som raden skickade (null = ingen). */
  readonly revision?: number | null;
}

export interface KioskDeviceView {
  readonly appVersion: string | null;
  readonly mode: "SIMULATOR" | "REAL" | null;
  readonly latch: { vend: string | null; payment: string | null } | null;
  readonly lastFault: string | null;
  readonly outboxLen: number | null;
  readonly lastSeenAt: string | null;
  readonly online: boolean;
  readonly confirmed: boolean;
  readonly appliedRevision: number | null;
  readonly versionCode: number | null;
  readonly versionName: string | null;
  /** Livstecknets hälsa (B.1), eller null från en äldre app. */
  readonly health: DeviceHealth | null;
  readonly healthAt: string | null;
  /** Försäljningen läses från automaten sedan (steg 3), eller null (Nayax gör orderna). */
  readonly ordersFrom: string | null;
}

export interface KioskConfigView {
  readonly revision: number;
  readonly publishedAt: string;
  readonly ackedAt: string | null;
  readonly ackStatus: "applied" | "rejected" | null;
}

export interface KioskMachineView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

export interface KioskFaultView {
  readonly id: string;
  readonly at: string;
  readonly code: string;
  readonly severity: "info" | "warning" | "error" | "critical";
  /** Felet är kvar (senaste händelsen för samma kod och fack säger active). */
  readonly active: boolean;
  /** Händelsen själv rensade felet. */
  readonly cleared: boolean;
  readonly slot: string | null;
  readonly latch: "vend" | "payment" | null;
  readonly message: string | null;
}

export type StyrningPageData =
  | { kind: "demo"; machine: KioskMachineView }
  | { kind: "not_paired"; machine: KioskMachineView; canEdit: boolean }
  | {
      kind: "ready";
      machine: KioskMachineView;
      role: MemberRole;
      /** Ägare och admin ändrar; läsaren ser. */
      canEdit: boolean;
      showPrices: boolean;
      device: KioskDeviceView | null;
      stopped: { at: string; reason: string | null } | null;
      config: KioskConfigView | null;
      slots: KioskSlotView[];
      /** Titlarna att välja i facken, med titelns uppladdade bild (webbens bildväg) eller null. */
      titles: KioskTitleOption[];
      commands: KioskCommandView[];
      log: KioskLogRow[];
      /** Händelser som inte gick att räkna in (parkerade). */
      parked: { seq: number; kind: string; error: string; at: string }[];
      /** Prisvaktens varningar (ägare och admin). */
      priceWarnings: {
        slot: string;
        titleId: string;
        priceOre: number;
        text: string;
        severity: "critical" | "warning";
      }[];
      /** Fjärrkommandon (nyast först). */
      remote: DeviceCommandView[];
      /** Automatens fel (fault, B.6), nyast först. */
      faults: KioskFaultView[];
      /** Senaste appbytet för automaten. */
      rollout: RolloutView | null;
      errors: string[];
    };

const ACTION_TEXT: Record<string, string> = {
  pair_code: "Kopplingskod skapad",
  pair: "Kopplad",
  confirm: "Kopplingen bekräftad",
  revoke: "Spärrad",
  publish: "Version skickad",
  stop_machine: "Automaten stoppad",
  start_machine: "Automaten startad",
  stop_slot: "Fack stoppat",
  start_slot: "Fack startat",
  stock_command: "Antal skickat",
  review_decision: "Granskning",
  theme: "Tema",
  event_conflict: "Händelse med samma nummer",
  orders_from: "Försäljningen läses från automaten",
  device_command: "Fjärrkommando",
  device_command_cancel: "Fjärrkommando avbrutet",
  app_rollout: "Appversion godkänd",
  app_rollout_cancel: "Appbyte avbrutet",
};

const REASON_TEXT: Record<string, string> = {
  planogram: "fack och priser",
  stop: "stopp",
  command: "antal",
  decision: "granskning",
  theme: "tema",
  pairing: "kopplingen",
};

function describeAction(
  kind: string,
  request: Record<string, unknown>,
  revision: number | null,
): string {
  const base = ACTION_TEXT[kind] ?? kind;
  const parts: string[] = [];
  if (kind === "publish" && typeof request.reason === "string") {
    parts.push(REASON_TEXT[request.reason] ?? request.reason);
  }
  if ((kind === "stop_slot" || kind === "start_slot") && typeof request.slot === "string") {
    parts.push(request.slot);
  }
  if (
    kind === "stock_command" &&
    typeof request.kind === "string" &&
    typeof request.slot === "string"
  ) {
    const k = request.kind as StockCommandKind;
    if (k in COMMAND_KIND_LABEL)
      parts.push(commandLine(k, Number(request.quantity ?? 0), request.slot));
  }
  if (
    (kind === "stop_machine" || kind === "stop_slot") &&
    typeof request.reason === "string" &&
    request.reason
  ) {
    parts.push(request.reason);
  }
  if (kind === "review_decision" && typeof request.reference === "string") {
    parts.push(`köp ${request.reference}`);
    if (request.decision === "REFUND_APPROVED") parts.push("återbetalning godkänd");
    if (request.decision === "NO_REFUND") parts.push("ingen återbetalning");
  }
  if (kind === "theme") {
    if (typeof request.copiedFrom === "string") parts.push(`kopierat från ${request.copiedFrom}`);
    else if (request.saved === true) parts.push("sparat");
  }
  if (revision !== null) parts.push(`version ${revision}`);
  return parts.length > 0 ? `${base} · ${parts.join(" · ")}` : base;
}

/** Automaten med koden (under RLS), eller null. */
async function machineByCode(viewer: Viewer, code: string): Promise<KioskMachineView | null> {
  return withUserDbFor(viewer.user, async (tx) => {
    const [row] = await rows<{ id: string; code: string; name: string }>(
      tx,
      sql`select id::text as id, code, name from public.machines
          where organization_id = ${viewer.organization.id}::uuid
            and lower(code) = lower(${code}) and archived_at is null
          limit 1`,
    );
    return row ?? null;
  });
}

/** Har automaten Egen app (fack eller en kopplad enhet)? Läst som användaren. */
export async function hasKioskFor(viewer: Viewer, machineId: string): Promise<boolean> {
  return withUserDbFor(viewer.user, async (tx) => {
    const [row] = await rows<{ yes: boolean }>(
      tx,
      sql`select (exists (select 1 from public.kiosk_slots s
                          where s.organization_id = ${viewer.organization.id}::uuid
                            and s.machine_id = ${machineId}::uuid and s.archived_at is null)
                  or exists (select 1 from public.kiosk_devices d
                             where d.organization_id = ${viewer.organization.id}::uuid
                               and d.machine_id = ${machineId}::uuid and d.revoked_at is null)) as yes`,
    );
    return row?.yes === true;
  });
}

const VIEW_ROLES: readonly MemberRole[] = ["owner", "admin", "viewer"];

interface VersionPair {
  latest: { revision: number; body: unknown; rejected: boolean };
  applied: { revision: number; body: unknown } | null;
}

export async function loadStyrningPage(
  viewer: Viewer,
  code: string,
  now: Date = new Date(),
): Promise<StyrningPageData | null> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (!role || !VIEW_ROLES.includes(role)) return null;
  const machine = await machineByCode(viewer, code);
  if (!machine) return null;
  const canEdit = role === "owner" || role === "admin";
  if (await isDemoFor(viewer.user, viewer.organization.id)) return { kind: "demo", machine };
  if (!(await hasKioskFor(viewer, machine.id))) return { kind: "not_paired", machine, canEdit };

  const orgId = viewer.organization.id;
  const errors: string[] = [];
  async function keep<T>(what: string, fallback: T, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await withUserDbFor(viewer.user, fn);
    } catch (error) {
      console.error("[styrning]", what, safeErrorForLog(error));
      errors.push(`${what} gick inte att läsa just nu.`);
      return fallback;
    }
  }

  const [
    device,
    stopped,
    config,
    slots,
    titles,
    commands,
    log,
    parked,
    guard,
    versions,
    remote,
    faults,
    rollout,
  ] = await Promise.all([
    keep("Automatens läge", null as KioskDeviceView | null, async (tx) => {
      const [d] = await rows<Row>(
        tx,
        sql`select app_version, mode, latch, last_fault, outbox_len, last_seen_at, applied_revision,
                   (confirmed_at is not null) as confirmed, orders_from, version_code, version_name,
                   health, health_at
            from public.kiosk_devices
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and revoked_at is null
            limit 1`,
      );
      if (!d) return null;
      const seen = iso(d.last_seen_at);
      const latch =
        d.latch && typeof d.latch === "object" ? (d.latch as Record<string, unknown>) : null;
      return {
        appVersion: (d.app_version as string | null) ?? null,
        mode: (d.mode as "SIMULATOR" | "REAL" | null) ?? null,
        latch: latch
          ? {
              vend: typeof latch.vend === "string" && latch.vend ? latch.vend : null,
              payment: typeof latch.payment === "string" && latch.payment ? latch.payment : null,
            }
          : null,
        lastFault: (d.last_fault as string | null) ?? null,
        outboxLen:
          d.outbox_len === null || d.outbox_len === undefined ? null : Number(d.outbox_len),
        lastSeenAt: seen,
        online: seen !== null && now.getTime() - Date.parse(seen) < KIOSK_OFFLINE_AFTER_MS,
        confirmed: d.confirmed === true,
        appliedRevision:
          d.applied_revision === null || d.applied_revision === undefined
            ? null
            : Number(d.applied_revision),
        ordersFrom: iso(d.orders_from),
        versionCode:
          d.version_code === null || d.version_code === undefined ? null : Number(d.version_code),
        versionName: (d.version_name as string | null) ?? null,
        health: d.health && typeof d.health === "object" ? (d.health as DeviceHealth) : null,
        healthAt: iso(d.health_at),
      };
    }),
    keep("Stoppet", null as { at: string; reason: string | null } | null, async (tx) => {
      const [c] = await rows<{ stopped_at: unknown; stopped_reason: string | null }>(
        tx,
        sql`select stopped_at, stopped_reason from public.kiosk_machine_controls
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid`,
      );
      const at = iso(c?.stopped_at);
      return at ? { at, reason: c?.stopped_reason ?? null } : null;
    }),
    keep("Versionen", null as KioskConfigView | null, async (tx) => {
      const [c] = await rows<Row>(
        tx,
        sql`select revision, published_at, acked_at, ack_status from public.kiosk_configs
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
            order by revision desc limit 1`,
      );
      if (!c) return null;
      return {
        revision: Number(c.revision),
        publishedAt: iso(c.published_at) ?? now.toISOString(),
        ackedAt: iso(c.acked_at),
        ackStatus: (c.ack_status as "applied" | "rejected" | null) ?? null,
      };
    }),
    keep("Facken", [] as KioskSlotView[], async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`select s.id::text as id, s.slot_code, s.motor_addr, s.motor_slot, s.title_id::text as title_id,
                   t.name as title_name, s.display_name, s.capacity, s.hidden, s.stopped_at,
                   s.stopped_reason, s.quantity, s.quantity_at, s.count_status,
                   case when s.product_source = 'device' then s.product_changed_at end as product_device_at,
                   (select count(*)::int from public.kiosk_stock_commands c
                     where c.organization_id = s.organization_id and c.slot_id = s.id
                       and c.status = 'pending' and c.expires_at > now()) as pending
            from public.kiosk_slots s
            left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
            where s.organization_id = ${orgId}::uuid and s.machine_id = ${machine.id}::uuid
              and s.archived_at is null`,
      );
      // Priserna bara för roller som ser kronor (RLS släpper inte igenom andra).
      const prices = new Map<string, number>();
      const fromDevice = new Map<string, string>();
      const olderDevice = new Map<string, { priceOre: number; at: string }>();
      for (const p of await rows<Row>(
        tx,
        sql`select slot_id::text as slot_id, price_ore, price_source, price_changed_at,
                   device_price_ore, device_price_at
            from public.kiosk_slot_prices
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid`,
      )) {
        const slotId = String(p.slot_id);
        prices.set(slotId, Number(p.price_ore));
        const changed = iso(p.price_changed_at);
        if (p.price_source === "device" && changed) fromDevice.set(slotId, changed);
        const deviceAt = iso(p.device_price_at);
        if (
          p.price_source !== "device" &&
          deviceAt &&
          p.device_price_ore !== null &&
          Number(p.device_price_ore) !== Number(p.price_ore) &&
          (!changed || deviceAt <= changed)
        ) {
          olderDevice.set(slotId, { priceOre: Number(p.device_price_ore), at: deviceAt });
        }
      }
      return list
        .map((s): KioskSlotView => ({
          id: String(s.id),
          code: String(s.slot_code),
          motorAddr: Number(s.motor_addr),
          motorSlot: Number(s.motor_slot),
          titleId: (s.title_id as string | null) ?? null,
          titleName: (s.title_name as string | null) ?? null,
          displayName: (s.display_name as string | null) ?? null,
          priceOre: prices.get(String(s.id)) ?? null,
          priceFromDeviceAt: fromDevice.get(String(s.id)) ?? null,
          olderDevicePrice: olderDevice.get(String(s.id)) ?? null,
          productFromDeviceAt: iso(s.product_device_at),
          capacity: s.capacity === null || s.capacity === undefined ? null : Number(s.capacity),
          hidden: s.hidden === true,
          stopped: s.stopped_at !== null && s.stopped_at !== undefined,
          stoppedReason: (s.stopped_reason as string | null) ?? null,
          quantity: s.quantity === null || s.quantity === undefined ? null : Number(s.quantity),
          quantityAt: iso(s.quantity_at),
          countStatus: (s.count_status as KioskCountStatus | null) ?? null,
          pendingCommands: Number(s.pending ?? 0),
          pendingChanges: [],
        }))
        .sort((a, b) => compareSlotCodes(a.code, b.code));
    }),
    keep("Titlarna", [] as KioskTitleOption[], async (tx) => {
      // Bilden hör till titeln (kiosk_media, en per titel), så den följer produkten till alla fack.
      const list = await rows<{ id: string; name: string; media_id: string | null }>(
        tx,
        sql`select t.id::text as id, t.name, m.id::text as media_id
            from public.titles t
            left join public.kiosk_media m
              on m.organization_id = t.organization_id and m.title_id = t.id and m.archived_at is null
            where t.organization_id = ${orgId}::uuid and t.archived_at is null
              and t.merged_into_id is null
            order by t.name limit 3000`,
      );
      return list.map((t) => ({
        id: t.id,
        name: t.name,
        imageSrc: t.media_id ? kioskMediaPreviewPath(t.media_id) : kioskStandardImageSrc(t.name),
      }));
    }),
    keep("Antalen", [] as KioskCommandView[], async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`select c.id::text as id, c.created_at, c.kind, c.quantity, c.status, c.device_quantity,
                   c.expires_at, s.slot_code
            from public.kiosk_stock_commands c
            join public.kiosk_slots s on s.organization_id = c.organization_id and s.id = c.slot_id
            where c.organization_id = ${orgId}::uuid and c.machine_id = ${machine.id}::uuid
            order by c.created_at desc limit 20`,
      );
      return list.map((c) => {
        const expired =
          c.status === "pending" && Date.parse(iso(c.expires_at) ?? "") <= now.getTime();
        return {
          id: String(c.id),
          at: iso(c.created_at) ?? now.toISOString(),
          text: commandLine(c.kind as StockCommandKind, Number(c.quantity), String(c.slot_code)),
          status: expired ? "cancelled" : (c.status as KioskCommandView["status"]),
          deviceQuantity:
            c.device_quantity === null || c.device_quantity === undefined
              ? null
              : Number(c.device_quantity),
        };
      });
    }),
    keep("Loggen", [] as KioskLogRow[], async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`select a.id::text as id, a.created_at, a.kind, a.request, a.status, a.config_revision
            from public.kiosk_actions a
            where a.organization_id = ${orgId}::uuid and a.machine_id = ${machine.id}::uuid
            order by a.created_at desc limit 30`,
      );
      const acks = await rows<Row>(
        tx,
        sql`select id::text as id, revision, acked_at, ack_status from public.kiosk_configs
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and acked_at is not null
            order by revision desc limit 10`,
      );
      const out: KioskLogRow[] = [
        ...list.map((a) => ({
          id: String(a.id),
          at: iso(a.created_at) ?? now.toISOString(),
          what: describeAction(
            String(a.kind),
            (a.request ?? {}) as Record<string, unknown>,
            a.config_revision === null || a.config_revision === undefined
              ? null
              : Number(a.config_revision),
          ),
          status: (a.status === "ok" || a.status === "failed" || a.status === "blocked"
            ? a.status
            : "unknown") as KioskLogRow["status"],
          revision:
            a.config_revision === null || a.config_revision === undefined
              ? null
              : Number(a.config_revision),
        })),
        ...acks.map((c) => ({
          id: `ack-${String(c.id)}`,
          at: iso(c.acked_at) ?? now.toISOString(),
          what:
            c.ack_status === "applied"
              ? `Automaten bekräftade version ${Number(c.revision)}`
              : `Automaten avvisade version ${Number(c.revision)}`,
          status: (c.ack_status === "applied" ? "ok" : "failed") as KioskLogRow["status"],
          revision: Number(c.revision),
        })),
      ];
      return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, 40);
    }),
    keep(
      "Händelserna",
      [] as { seq: number; kind: string; error: string; at: string }[],
      async (tx) => {
        const list = await rows<Row>(
          tx,
          sql`select seq, kind, projection_error, occurred_at from public.kiosk_events
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
              and projected_at is null and projection_attempts >= ${MAX_PROJECTION_ATTEMPTS}
            order by seq desc limit 20`,
        );
        return list.map((e) => ({
          seq: Number(e.seq),
          kind: String(e.kind),
          error: String(e.projection_error ?? "Okänt fel"),
          at: iso(e.occurred_at) ?? now.toISOString(),
        }));
      },
    ),
    canEdit
      ? keep("Prisvakten", null as Awaited<ReturnType<typeof loadKioskPriceGuard>> | null, (tx) =>
          loadKioskPriceGuard(tx, orgId, machine.id, now),
        )
      : Promise.resolve(null),
    // Den senast skickade versionen och den senast tillämpade (för "väntar på automaten").
    keep("Versionerna", null as VersionPair | null, async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`(select revision, body, ack_status from public.kiosk_configs
             where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
             order by revision desc limit 1)
            union all
            (select revision, body, ack_status from public.kiosk_configs
             where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid
               and ack_status = 'applied'
             order by revision desc limit 1)`,
      );
      const [latest, applied] = list;
      if (!latest) return null;
      return {
        latest: {
          revision: Number(latest.revision),
          body: latest.body,
          rejected: latest.ack_status === "rejected",
        },
        applied: applied ? { revision: Number(applied.revision), body: applied.body } : null,
      };
    }),
    keep("Fjärrkommandona", [] as DeviceCommandView[], (tx) =>
      loadDeviceCommands(tx, orgId, machine.id, now),
    ),
    keep("Felen", [] as KioskFaultView[], async (tx) => {
      const list = await rows<Row>(
        tx,
        sql`select id::text as id, occurred_at, payload from public.kiosk_events
            where organization_id = ${orgId}::uuid and machine_id = ${machine.id}::uuid and kind = 'fault'
            order by occurred_at desc, seq desc limit 50`,
      );
      return faultsOf(list);
    }),
    keep("Appbytet", null as RolloutView | null, async (tx) => {
      const [r] = await rows<Row>(
        tx,
        sql`select ro.id::text as id, ro.release_id::text as release_id, r.version_name, r.version_code,
                   ro.status, ro.approved_at, greatest(ro.downloaded_at, ro.installing_at, ro.installed_at,
                     ro.failed_at, ro.cancelled_at) as updated_at, ro.reason, ro.detail
            from public.kiosk_app_rollouts ro
            join public.kiosk_app_releases r on r.organization_id = ro.organization_id and r.id = ro.release_id
            where ro.organization_id = ${orgId}::uuid and ro.machine_id = ${machine.id}::uuid
            order by ro.approved_at desc limit 1`,
      );
      if (!r) return null;
      return {
        id: String(r.id),
        releaseId: String(r.release_id),
        versionName: String(r.version_name),
        versionCode: Number(r.version_code),
        status: r.status as RolloutView["status"],
        approvedAt: iso(r.approved_at) ?? now.toISOString(),
        updatedAt: iso(r.updated_at),
        reason: (r.reason as string | null) ?? null,
        detail: (r.detail as string | null) ?? null,
      };
    }),
  ]);

  // Senaste versionen som automaten tillämpat (kvittensen eller pulsens appliedRevision).
  const appliedRevision = Math.max(versions?.applied?.revision ?? 0, device?.appliedRevision ?? 0);
  const rejected = new Set<number>();
  for (const r of log) {
    const m = /^ack-/.test(r.id) && r.status === "failed" ? r.revision : null;
    if (m) rejected.add(m);
  }
  const pendingBySlot =
    versions && versions.latest.revision > appliedRevision && !versions.latest.rejected
      ? pendingSlotChanges(
          slotsOfBody(versions.latest.body),
          versions.applied ? slotsOfBody(versions.applied.body) : null,
        )
      : new Map<string, PendingSlotChange[]>();
  const slotsWithPending = slots.map((s) => ({
    ...s,
    pendingChanges: pendingBySlot.get(s.code) ?? [],
  }));
  // En rad som skickade en version är klar först när automaten tillämpat den.
  const logWithAcks = log.map((r) =>
    r.status === "ok" &&
    !r.id.startsWith("ack-") &&
    r.revision != null &&
    r.revision > appliedRevision &&
    !rejected.has(r.revision)
      ? { ...r, status: "pending" as const }
      : r,
  );

  const showPrices = role === "owner" || role === "admin" || role === "viewer";
  return {
    kind: "ready",
    machine,
    role,
    canEdit,
    showPrices,
    device,
    stopped,
    config,
    slots: showPrices
      ? slotsWithPending
      : slotsWithPending.map((s) => {
          const rest = { ...s };
          delete rest.priceOre;
          delete rest.priceFromDeviceAt;
          delete rest.olderDevicePrice;
          return rest;
        }),
    titles,
    commands,
    log: logWithAcks,
    parked,
    priceWarnings: (guard?.flags ?? []).map((f) => ({
      slot: f.slotKey,
      titleId: f.titleId,
      priceOre: f.priceOre,
      text: kioskPriceWarning(f),
      severity: f.severity,
    })),
    remote,
    faults,
    rollout,
    errors,
  };
}

/** Felen nyast först; ett fel är aktivt om den senaste händelsen för samma kod och fack säger det. */
export function faultsOf(list: readonly Row[]): KioskFaultView[] {
  const out: KioskFaultView[] = [];
  const seen = new Set<string>();
  for (const e of list) {
    const r = faultPayload.safeParse(e.payload);
    if (!r.success) continue;
    const p = r.data;
    const key = `${p.code}:${p.slot ?? ""}`;
    const latest = !seen.has(key);
    seen.add(key);
    out.push({
      id: String(e.id),
      at: iso(e.occurred_at) ?? "",
      code: p.code,
      severity: p.severity,
      active: latest && p.active,
      cleared: !p.active,
      slot: p.slot ?? null,
      latch: p.latch ?? null,
      message: p.message ?? null,
    });
  }
  return out.slice(0, 20);
}

/** Ett fack i Fyll på → Fack (inga kronor). */
export interface KioskSlotCountView {
  readonly id: string;
  readonly code: string;
  readonly title: string | null;
  readonly quantity: number | null;
  readonly capacity: number | null;
  readonly stopped: boolean;
  readonly hidden: boolean;
  readonly countStatus: KioskCountStatus | null;
  readonly pendingCommands: number;
}

/**
 * Fyll på → Fack för en automat med Egen app: facken med antal, kapacitet och stopp (inga
 * kronor), och om antal kan skickas (en bekräftad app). Ägare, admin och påfyllare; null om
 * automaten inte har några fack i Binderlab.
 */
export async function loadKioskSlotCountsFor(
  viewer: Viewer,
  machineId: string,
): Promise<{ slots: KioskSlotCountView[]; canSend: boolean } | null> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (role !== "owner" && role !== "admin" && role !== "refiller") return null;
  const orgId = viewer.organization.id;
  const slots = await withUserDbFor(viewer.user, async (tx) => {
    const list = await rows<Row>(
      tx,
      sql`select s.id::text as id, s.slot_code, coalesce(t.name, s.display_name) as title, s.quantity,
                 s.capacity, (s.stopped_at is not null) as stopped, s.hidden, s.count_status,
                 (select count(*)::int from public.kiosk_stock_commands c
                   where c.organization_id = s.organization_id and c.slot_id = s.id
                     and c.status = 'pending' and c.expires_at > now()) as pending
          from public.kiosk_slots s
          left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
          where s.organization_id = ${orgId}::uuid and s.machine_id = ${machineId}::uuid
            and s.archived_at is null`,
    );
    return list
      .map((s): KioskSlotCountView => ({
        id: String(s.id),
        code: String(s.slot_code),
        title: (s.title as string | null) ?? null,
        quantity: s.quantity === null || s.quantity === undefined ? null : Number(s.quantity),
        capacity: s.capacity === null || s.capacity === undefined ? null : Number(s.capacity),
        stopped: s.stopped === true,
        hidden: s.hidden === true,
        countStatus: (s.count_status as KioskCountStatus | null) ?? null,
        pendingCommands: Number(s.pending ?? 0),
      }))
      .sort((a, b) => compareSlotCodes(a.code, b.code));
  });
  if (slots.length === 0) return null;
  // Påfyllaren läser inte enheterna: läget (bara ja/nej) läses med systemrollen.
  const [device] = Array.from(
    await getServiceDb().execute(
      sql`select 1 as ok from public.kiosk_devices
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
            and revoked_at is null and confirmed_at is not null
          limit 1`,
    ),
  );
  return { slots, canSend: device !== undefined };
}
