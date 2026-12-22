/**
 * Publicera en ny version av automatens inställningar (kiosk_configs): facken, priserna,
 * stoppen, väntande antalskommandon (de som gått ut avbryts först), granskningens beslut som
 * automaten inte kvitterat (steg 3) och temat (steg 4). En rad per version, versionsnumret
 * räknas upp under ett lås per automat.
 *
 * Vad som tas ur utkastet beror på varför versionen skickas:
 * - 'planogram' (Styrning → Skicka) och 'pairing': facken och priserna ur utkastet, temat som
 *   redan är skickat.
 * - 'theme' (Tema → Skicka): som 'planogram', men med automatens sparade tema.
 * - 'stop', 'command', 'decision': den senast publicerade versionen, där bara stoppen,
 *   kommandona och besluten byts (carryOverBody). Ett osparat pris eller ett sparat men inte
 *   skickat tema följer aldrig med utan förhandsvisning.
 *
 * Kör med systemrollen (servern) för just organisationen och automaten som anroparen redan
 * fått behörighet till. Svarar bara versionsnumret, aldrig kroppen: en påfyllare kan
 * utlösa en publicering (steg 2), och kroppen har priser.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db, Tx } from "@/db/client";
import { expireAppData } from "@/server/data/core";
import type { Viewer } from "@/server/data/core/loaders";

import {
  buildConfigBody,
  carryOverBody,
  configFingerprint,
  type ConfigBody,
  type ConfigCommand,
  type ConfigDraft,
} from "./config-model";
import {
  KIOSK_OPERATOR_ROLES,
  keyOf,
  kioskMachineFor,
  liveDeviceOf,
  requireKioskRole,
  serviceDbOf,
} from "./panel-common";
import { kioskPriceWarning, loadKioskPriceGuard, syncKioskPriceAlerts } from "./price-guard";
import { kioskMediaPublicUrl } from "./media";
import { publishDiff } from "./publish-model";
import { kioskStandardImage } from "./standard-images";
import { loadConfigTheme } from "./theme-config";

type Row = Record<string, unknown>;
type Executor = Db | Tx;

async function q<T extends Row>(db: Executor, query: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

export type PublishReason = "planogram" | "stop" | "command" | "decision" | "theme" | "pairing";

export interface PublishInput {
  readonly orgId: string;
  readonly machineId: string;
  readonly reason: PublishReason;
  readonly actorId: string | null;
  /** Publicera bara om automaten inte har någon version än (kopplingen). */
  readonly onlyIfNone?: boolean;
  /** Förhandsvisningens fingeravtryck: skiljer sig utkastet nu publiceras inget (KioskStaleError). */
  readonly expectFingerprint?: string;
  /** Förhandsvisningens nyckel: samma nyckel igen publicerar inget nytt (svarar samma version). */
  readonly idempotencyKey?: string;
}

/** Utkastet har ändrats sedan förhandsvisningen. */
export class KioskStaleError extends Error {
  constructor() {
    super("Något har ändrats sedan förhandsvisningen. Titta på förhandsvisningen igen.");
    this.name = "KioskStaleError";
  }
}

/** Låset per automat för versionsnumret (samma i ack och publicering). */
export function configLock(machineId: string) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:kiosk-config:${machineId}`}, 0))`;
}

/** Utkastet ur databasen (levande fack, priser, stopp, väntande kommandon). */
export async function loadConfigDraft(
  db: Executor,
  orgId: string,
  machineId: string,
  now: Date,
  opts: { savedTheme?: boolean } = {},
): Promise<ConfigDraft> {
  // Temat: med savedTheme automatens sparade tema (Tema → "Skicka till automaten"), annars det
  // som redan skickats (den senaste versionens tema).
  const [machine] = await q<{ code: string; name: string }>(
    db,
    sql`select code, name from public.machines
        where organization_id = ${orgId}::uuid and id = ${machineId}::uuid`,
  );
  if (!machine) throw new Error("Automaten finns inte.");
  const [controls] = await q<{ stopped_at: Date | null; stopped_reason: string | null }>(
    db,
    sql`select stopped_at, stopped_reason from public.kiosk_machine_controls
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
  );
  const slots = await q<Row>(
    db,
    sql`select s.slot_code, s.motor_addr, s.motor_slot, s.title_id::text as title_id,
               t.name as title_name, s.display_name, p.price_ore, s.capacity, s.hidden,
               s.stopped_at, s.category, s.is_popular, s.is_new,
               m.id::text as media_id, m.storage_path as media_path, m.sha256 as media_sha256
        from public.kiosk_slots s
        left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
        left join public.kiosk_media m
          on m.organization_id = s.organization_id and m.title_id = s.title_id and m.archived_at is null
        left join public.kiosk_slot_prices p
          on p.organization_id = s.organization_id and p.slot_id = s.id
        where s.organization_id = ${orgId}::uuid and s.machine_id = ${machineId}::uuid
          and s.archived_at is null`,
  );
  const commands = await q<Row>(
    db,
    sql`select c.id::text as id, s.slot_code, c.kind, c.quantity, c.expected_quantity
        from public.kiosk_stock_commands c
        join public.kiosk_slots s on s.organization_id = c.organization_id and s.id = c.slot_id
        where c.organization_id = ${orgId}::uuid and c.machine_id = ${machineId}::uuid
          and c.status = 'pending' and c.expires_at > ${now.toISOString()}::timestamptz
          -- Ett arkiverat facks kod kan ha fått ett nytt fack: kommandot skickas aldrig.
          and s.archived_at is null`,
  );
  // Beslut från webben som automaten inte har kvitterat än (bara den kopplade enhetens köp:
  // en ny enhet har inte den gamla enhetens köp).
  const decisions = await q<{ order_ref: string; decision: string; decided_at: Date | string }>(
    db,
    sql`select a.order_ref, a.decision, a.decided_at
        from public.kiosk_vend_attempts a
        join public.kiosk_devices d on d.organization_id = a.organization_id and d.id = a.device_id
        where a.organization_id = ${orgId}::uuid and a.machine_id = ${machineId}::uuid
          and d.revoked_at is null and a.decision_origin = 'web' and a.decision_acked_at is null
        order by a.decided_at, a.order_ref
        limit 200`,
  );
  return {
    machine: { code: machine.code, name: machine.name },
    controls: controls
      ? { stoppedAt: controls.stopped_at, stoppedReason: controls.stopped_reason }
      : null,
    slots: slots.map((s) => ({
      code: String(s.slot_code),
      motorAddr: Number(s.motor_addr),
      motorSlot: Number(s.motor_slot),
      titleId: (s.title_id as string | null) ?? null,
      titleName: (s.title_name as string | null) ?? null,
      displayName: (s.display_name as string | null) ?? null,
      priceOre: s.price_ore === null || s.price_ore === undefined ? null : Number(s.price_ore),
      capacity: s.capacity === null ? null : Number(s.capacity),
      hidden: s.hidden === true,
      stoppedAt: (s.stopped_at as Date | null) ?? null,
      category: (s.category as "booster" | "box" | "graded" | null) ?? null,
      isPopular: s.is_popular === true,
      isNew: s.is_new === true,
      // Titelns bild (docs/automat-api.md B.8), annars standardbilden: automaten kontrollerar
      // sha256 efter hämtningen.
      image:
        typeof s.media_path === "string" && typeof s.media_sha256 === "string"
          ? { url: kioskMediaPublicUrl(s.media_path, String(s.media_id)), sha256: s.media_sha256 }
          : kioskStandardImage((s.title_name as string | null) ?? null),
    })),
    commands: commands.map((c): ConfigCommand => ({
      id: String(c.id),
      slot: String(c.slot_code),
      kind: c.kind as ConfigCommand["kind"],
      quantity: Number(c.quantity),
      expectedQuantity: c.expected_quantity === null ? null : Number(c.expected_quantity),
    })),
    decisions: decisions.map((d) => ({
      orderRef: d.order_ref,
      decision: d.decision as "REFUND_APPROVED" | "NO_REFUND",
      decidedAt: (d.decided_at instanceof Date
        ? d.decided_at
        : new Date(d.decided_at)
      ).toISOString(),
    })),
    theme: await loadConfigTheme(db, orgId, machineId, { saved: opts.savedTheme === true }),
  };
}

/** Versioner som bara byter sin egen del av den senast publicerade (se filens början). */
const CARRY_OVER: ReadonlySet<PublishReason> = new Set(["stop", "command", "decision"]);

async function latestBody(
  tx: Executor,
  orgId: string,
  machineId: string,
): Promise<ConfigBody | null> {
  const [row] = await q<{ body: ConfigBody }>(
    tx,
    sql`select body from public.kiosk_configs
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
        order by revision desc limit 1`,
  );
  return row?.body ?? null;
}

async function publishIn(
  tx: Executor,
  input: PublishInput,
  now: Date,
): Promise<{ revision: number; created: boolean }> {
  await tx.execute(configLock(input.machineId));
  const actionKey = input.idempotencyKey ? `publish:${input.idempotencyKey}` : null;
  if (actionKey) {
    const [done] = await q<{ config_revision: number | null }>(
      tx,
      sql`select config_revision from public.kiosk_actions
          where organization_id = ${input.orgId}::uuid and idempotency_key = ${actionKey}`,
    );
    if (done) return { revision: Number(done.config_revision ?? 0), created: false };
  }
  const [latest] = await q<{ revision: number | null }>(
    tx,
    sql`select max(revision) as revision from public.kiosk_configs
        where organization_id = ${input.orgId}::uuid and machine_id = ${input.machineId}::uuid`,
  );
  const current =
    latest?.revision === null || latest?.revision === undefined ? 0 : Number(latest.revision);
  if (input.onlyIfNone && current > 0) return { revision: current, created: false };
  // Väntande kommandon som gått ut används aldrig sent.
  await tx.execute(
    sql`update public.kiosk_stock_commands set status = 'cancelled'
        where organization_id = ${input.orgId}::uuid and machine_id = ${input.machineId}::uuid
          and status = 'pending' and expires_at <= ${now.toISOString()}::timestamptz`,
  );
  // Kommandon för ett arkiverat fack skickas aldrig (koden kan ha fått ett nytt fack).
  await tx.execute(
    sql`update public.kiosk_stock_commands c set status = 'cancelled'
        from public.kiosk_slots s
        where c.organization_id = ${input.orgId}::uuid and c.machine_id = ${input.machineId}::uuid
          and c.status = 'pending' and s.organization_id = c.organization_id and s.id = c.slot_id
          and s.archived_at is not null`,
  );
  const draft = await loadConfigDraft(tx, input.orgId, input.machineId, now, {
    savedTheme: input.reason === "theme",
  });
  const revision = current + 1;
  const built = buildConfigBody(draft, { revision, publishedAt: now.toISOString() });
  const body = CARRY_OVER.has(input.reason)
    ? carryOverBody(await latestBody(tx, input.orgId, input.machineId), built)
    : built;
  const fingerprint = configFingerprint(body);
  if (input.expectFingerprint !== undefined && input.expectFingerprint !== fingerprint) {
    throw new KioskStaleError();
  }
  await tx.execute(
    sql`insert into public.kiosk_configs (organization_id, machine_id, revision, body, fingerprint,
          reason, published_at, published_by)
        values (${input.orgId}::uuid, ${input.machineId}::uuid, ${revision},
          ${JSON.stringify(body)}::jsonb, ${fingerprint}, ${input.reason},
          ${now.toISOString()}::timestamptz, ${input.actorId}::uuid)`,
  );
  if (draft.commands.length > 0) {
    await tx.execute(
      sql`update public.kiosk_stock_commands set config_revision = ${revision}
          where organization_id = ${input.orgId}::uuid
            and id in (select jsonb_array_elements_text(${JSON.stringify(draft.commands.map((c) => c.id))}::jsonb)::uuid)`,
    );
  }
  if (draft.decisions.length > 0) {
    await tx.execute(
      sql`update public.kiosk_vend_attempts a set decision_revision = ${revision}
          from public.kiosk_devices d
          where a.organization_id = ${input.orgId}::uuid and a.machine_id = ${input.machineId}::uuid
            and d.organization_id = a.organization_id and d.id = a.device_id and d.revoked_at is null
            and a.decision_revision is null and a.decision_origin = 'web'
            and a.order_ref in (select jsonb_array_elements_text(${JSON.stringify(draft.decisions.map((d) => d.orderRef))}::jsonb))`,
    );
  }
  await tx.execute(
    sql`insert into public.kiosk_actions (organization_id, machine_id, actor_id, kind, request,
          idempotency_key, status, config_revision)
        values (${input.orgId}::uuid, ${input.machineId}::uuid, ${input.actorId}::uuid, 'publish',
          ${JSON.stringify({ reason: input.reason, slots: body.slots.length, commands: draft.commands.length })}::jsonb,
          ${actionKey ?? `publish:${input.machineId}:${revision}`}, 'ok', ${revision})
        on conflict (organization_id, idempotency_key) do nothing`,
  );
  return { revision, created: true };
}

/**
 * Publicerar en ny version (eller, med onlyIfNone, bara den första). Med en transaktion
 * (Tx) körs det i den; annars i en egen. Rensar organisationens sparade tal efteråt.
 */
export async function publishKioskConfig(
  db: Executor,
  input: PublishInput,
  now: Date = new Date(),
): Promise<{ revision: number; created: boolean }> {
  const result = await db.transaction((tx) => publishIn(tx, input, now));
  if (result.created) expireAppData(input.orgId);
  return result;
}

// ---------------------------------------------------------------------------
// Styrning: förhandsvisning och "Skicka till automaten" (ägare och admin)
// ---------------------------------------------------------------------------

/** Förhandsvisningen (samma form som ControlPreview i src/server/machine-control/common.ts). */
export interface KioskPublishPreview {
  readonly lines: string[];
  readonly warnings: string[];
  readonly blocking: string | null;
  readonly confirm: string | null;
  readonly typed: string | null;
  readonly fingerprint: string;
  readonly idempotencyKey: string;
  /** Versionen som skickas. */
  readonly revision: number;
}

async function latestConfig(
  db: Executor,
  orgId: string,
  machineId: string,
): Promise<{ revision: number; body: ConfigBody; fingerprint: string } | null> {
  const [row] = await q<{ revision: number; body: ConfigBody; fingerprint: string }>(
    db,
    sql`select revision, body, fingerprint from public.kiosk_configs
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
        order by revision desc limit 1`,
  );
  return row
    ? { revision: Number(row.revision), body: row.body, fingerprint: row.fingerprint }
    : null;
}

/** Vad som skickas: skillnaden mot senaste versionen och prisvaktens varningar. */
export async function previewPublishFor(
  viewer: Viewer,
  machineIdRaw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
  opts: { savedTheme?: boolean } = {},
): Promise<KioskPublishPreview> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const machineId = z.string().uuid("Automaten saknas.").parse(machineIdRaw);
  const machine = await kioskMachineFor(viewer, machineId);
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  const orgId = viewer.organization.id;
  // Temat (steg 4): med savedTheme skickas automatens sparade tema (Tema → "Skicka till automaten").
  const draft = await loadConfigDraft(db, orgId, machine.id, now, { savedTheme: opts.savedTheme });
  const latest = await latestConfig(db, orgId, machine.id);
  const revision = (latest?.revision ?? 0) + 1;
  const body = buildConfigBody(draft, { revision, publishedAt: now.toISOString() });
  const fingerprint = configFingerprint(body);
  const lines = publishDiff(latest?.body ?? null, body, { showPrices: true });
  const guard = await loadKioskPriceGuard(db, orgId, machine.id, now);
  const warnings = guard.flags.map(kioskPriceWarning);
  const device = await liveDeviceOf(db, orgId, machine.id);
  if (!device?.confirmed) {
    warnings.push(
      "Automaten har ingen bekräftad Egen app ännu. Versionen hämtas när den är kopplad.",
    );
  }
  const unchanged = latest !== null && latest.fingerprint === fingerprint;
  const noTheme = opts.savedTheme === true && body.theme === null;
  return {
    lines: lines.length > 0 ? lines : ["Inga ändringar i facken."],
    warnings,
    blocking: noTheme
      ? "Spara temat först."
      : unchanged
        ? `Inget nytt att skicka: version ${latest.revision} är samma.`
        : null,
    confirm: guard.flags.length > 0 ? "Jag har sett prisvarningarna och vill skicka ändå." : null,
    typed: null,
    fingerprint,
    idempotencyKey: randomUUID(),
    revision,
  };
}

/** Skickar utkastet (samma fingeravtryck som förhandsvisningen), sedan prisvaktens larm. */
export async function publishFor(
  viewer: Viewer,
  machineIdRaw: unknown,
  confirm: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
  opts: {
    reason?: PublishReason;
    /** Körs efter roll- och automatkontrollen, före publiceringen (temat sätter theme_id). */
    before?: (machine: { id: string; code: string }) => Promise<void>;
  } = {},
): Promise<{ revision: number; replayed: boolean; message: string }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const machineId = z.string().uuid("Automaten saknas.").parse(machineIdRaw);
  const c = z
    .object({
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/, "Titta på förhandsvisningen först."),
      idempotencyKey: z.string(),
    })
    .parse(confirm);
  const key = keyOf(c.idempotencyKey);
  const machine = await kioskMachineFor(viewer, machineId);
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  if (opts.before) await opts.before(machine);
  const result = await publishKioskConfig(
    db,
    {
      orgId: viewer.organization.id,
      machineId: machine.id,
      reason: opts.reason ?? "planogram",
      actorId: viewer.user.userId,
      expectFingerprint: c.fingerprint,
      idempotencyKey: key,
    },
    now,
  );
  if (result.created) {
    await syncKioskPriceAlerts(db, {
      org: viewer.organization.id,
      machineId: machine.id,
      code: machine.code,
      now,
    });
  }
  return {
    revision: result.revision,
    replayed: !result.created,
    message: result.created
      ? `Version ${result.revision} skickad. Automaten hämtar den inom en minut.`
      : `Version ${result.revision} är redan skickad.`,
  };
}
