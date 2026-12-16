/**
 * Publicera en ny version av automatens inställningar (kiosk_configs) ur utkastet: facken,
 * priserna, stoppen, väntande antalskommandon (de som gått ut avbryts först), besluten
 * (steg 3) och temat (steg 4). En rad per version, versionsnumret räknas upp under ett lås
 * per automat.
 *
 * Kör med systemrollen (servern) för just organisationen och automaten som anroparen redan
 * fått behörighet till. Svarar bara versionsnumret, aldrig kroppen: en påfyllare kan
 * utlösa en publicering (steg 2), och kroppen har priser.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { expireAppData } from "@/server/data/core";

import {
  buildConfigBody,
  configFingerprint,
  type ConfigCommand,
  type ConfigDraft,
} from "./config-model";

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
): Promise<ConfigDraft> {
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
               s.stopped_at, s.category, s.is_popular, s.is_new
        from public.kiosk_slots s
        left join public.titles t on t.organization_id = s.organization_id and t.id = s.title_id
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
          and c.status = 'pending' and c.expires_at > ${now.toISOString()}::timestamptz`,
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
    })),
    commands: commands.map(
      (c): ConfigCommand => ({
        id: String(c.id),
        slot: String(c.slot_code),
        kind: c.kind as ConfigCommand["kind"],
        quantity: Number(c.quantity),
        expectedQuantity: c.expected_quantity === null ? null : Number(c.expected_quantity),
      }),
    ),
    // Steg 3 (kiosk_vend_attempts): beslut som inte nått automaten än.
    decisions: [],
    // Steg 4 (kiosk_themes).
    theme: null,
  };
}

async function publishIn(
  tx: Executor,
  input: PublishInput,
  now: Date,
): Promise<{ revision: number; created: boolean }> {
  await tx.execute(configLock(input.machineId));
  const [latest] = await q<{ revision: number | null }>(
    tx,
    sql`select max(revision) as revision from public.kiosk_configs
        where organization_id = ${input.orgId}::uuid and machine_id = ${input.machineId}::uuid`,
  );
  const current = latest?.revision === null || latest?.revision === undefined ? 0 : Number(latest.revision);
  if (input.onlyIfNone && current > 0) return { revision: current, created: false };
  // Väntande kommandon som gått ut används aldrig sent.
  await tx.execute(
    sql`update public.kiosk_stock_commands set status = 'cancelled'
        where organization_id = ${input.orgId}::uuid and machine_id = ${input.machineId}::uuid
          and status = 'pending' and expires_at <= ${now.toISOString()}::timestamptz`,
  );
  const draft = await loadConfigDraft(tx, input.orgId, input.machineId, now);
  const revision = current + 1;
  const body = buildConfigBody(draft, { revision, publishedAt: now.toISOString() });
  const fingerprint = configFingerprint(body);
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
  await tx.execute(
    sql`insert into public.kiosk_actions (organization_id, machine_id, actor_id, kind, request,
          idempotency_key, status, config_revision)
        values (${input.orgId}::uuid, ${input.machineId}::uuid, ${input.actorId}::uuid, 'publish',
          ${JSON.stringify({ reason: input.reason, slots: draft.slots.length, commands: draft.commands.length })}::jsonb,
          ${`publish:${input.machineId}:${revision}`}, 'ok', ${revision})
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
