/**
 * Styrning: stoppa och starta automaten eller ett fack. Ett stopp rör aldrig lagret; det
 * skickas till automaten i en ny version (reason 'stop') och automaten stoppar när pågående
 * köp är klart. Bara ägare och admin (ägarens beslut: påfyllaren stoppar inte från webben).
 * Stoppen skrivs som användaren med RLS; loggen och publiceringen med systemrollen.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { typedMatches } from "@/server/machine-control/common";

import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  keyOf,
  kioskMachineFor,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { publishKioskConfig } from "./publish";

export interface ControlResult {
  readonly message: string;
  readonly revision: number;
  readonly replayed: boolean;
}

const reasonSchema = z
  .string()
  .trim()
  .min(5, "Skriv varför (minst 5 tecken).")
  .max(200, "Högst 200 tecken.");

export const stopMachineSchema = z.object({
  machineId: z.string().uuid(),
  typed: z.string().max(40),
  reason: reasonSchema,
  idempotencyKey: z.string(),
});
export const startMachineSchema = z.object({
  machineId: z.string().uuid(),
  idempotencyKey: z.string(),
});
export const slotControlSchema = z.object({
  machineId: z.string().uuid(),
  slotId: z.string().uuid(),
  reason: z.string().trim().max(200, "Högst 200 tecken.").optional(),
  idempotencyKey: z.string(),
});

async function replayed(db: Db, orgId: string, key: string): Promise<number | null> {
  const [row] = await rowsOf<{ config_revision: number | null }>(
    db,
    sql`select config_revision from public.kiosk_actions
        where organization_id = ${orgId}::uuid and idempotency_key = ${key}`,
  );
  return row ? Number(row.config_revision ?? 0) : null;
}

async function finish(
  viewer: Viewer,
  role: string,
  db: Db,
  a: {
    machineId: string;
    kind: "stop_machine" | "start_machine" | "stop_slot" | "start_slot";
    request: Record<string, unknown>;
    key: string;
  },
): Promise<number> {
  const { revision } = await publishKioskConfig(db, {
    orgId: viewer.organization.id,
    machineId: a.machineId,
    reason: "stop",
    actorId: viewer.user.userId,
  });
  await logKioskAction(db, {
    orgId: viewer.organization.id,
    machineId: a.machineId,
    actorId: viewer.user.userId,
    actorRole: role,
    kind: a.kind,
    request: a.request,
    idempotencyKey: a.key,
    revision,
  });
  return revision;
}

/** Stoppar automaten (skriven kod och orsak krävs). */
export async function stopMachineFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<ControlResult> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = stopMachineSchema.parse(raw);
  const key = `stop:${keyOf(input.idempotencyKey)}`;
  const machine = await kioskMachineFor(viewer, input.machineId);
  if (!typedMatches(input.typed, machine.code)) {
    throw new KioskPanelError(`Skriv ${machine.code} för att stoppa automaten.`);
  }
  const db = serviceDbOf(deps);
  const done = await replayed(db, viewer.organization.id, key);
  if (done !== null) return { message: "Redan stoppad.", revision: done, replayed: true };
  await withUserDbFor(viewer.user, (tx) =>
    tx.execute(
      sql`insert into public.kiosk_machine_controls (organization_id, machine_id, stopped_at, stopped_reason)
          values (${viewer.organization.id}::uuid, ${machine.id}::uuid, now(), ${input.reason})
          on conflict (organization_id, machine_id) do update
            set stopped_at = coalesce(kiosk_machine_controls.stopped_at, excluded.stopped_at),
                stopped_reason = excluded.stopped_reason`,
    ),
  );
  const revision = await finish(viewer, role, db, {
    machineId: machine.id,
    kind: "stop_machine",
    request: { reason: input.reason },
    key,
  });
  return {
    message: `${machine.code} stoppas när pågående köp är klart (version ${revision}).`,
    revision,
    replayed: false,
  };
}

/** Startar automaten igen. */
export async function startMachineFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<ControlResult> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = startMachineSchema.parse(raw);
  const key = `start:${keyOf(input.idempotencyKey)}`;
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const done = await replayed(db, viewer.organization.id, key);
  if (done !== null) return { message: "Redan startad.", revision: done, replayed: true };
  await withUserDbFor(viewer.user, (tx) =>
    tx.execute(
      sql`update public.kiosk_machine_controls set stopped_at = null, stopped_reason = null
          where organization_id = ${viewer.organization.id}::uuid and machine_id = ${machine.id}::uuid`,
    ),
  );
  const revision = await finish(viewer, role, db, {
    machineId: machine.id,
    kind: "start_machine",
    request: {},
    key,
  });
  return {
    message: `${machine.code} startas igen (version ${revision}).`,
    revision,
    replayed: false,
  };
}

/** Stoppar eller startar ett fack. */
export async function setSlotStoppedFor(
  viewer: Viewer,
  raw: unknown,
  stop: boolean,
  deps: { serviceDb?: Db } = {},
): Promise<ControlResult> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = slotControlSchema.parse(raw);
  const key = `${stop ? "stop-slot" : "start-slot"}:${keyOf(input.idempotencyKey)}`;
  const machine = await kioskMachineFor(viewer, input.machineId);
  const db = serviceDbOf(deps);
  const done = await replayed(db, viewer.organization.id, key);
  if (done !== null) return { message: "Redan gjort.", revision: done, replayed: true };
  const [slot] = await withUserDbFor(viewer.user, (tx) =>
    rowsOf<{ code: string }>(
      tx,
      stop
        ? sql`update public.kiosk_slots
              set stopped_at = coalesce(stopped_at, now()),
                  stopped_reason = ${input.reason?.trim() || "Stoppat i Binderlab"}
              where organization_id = ${viewer.organization.id}::uuid and machine_id = ${machine.id}::uuid
                and id = ${input.slotId}::uuid and archived_at is null
              returning slot_code as code`
        : sql`update public.kiosk_slots set stopped_at = null, stopped_reason = null
              where organization_id = ${viewer.organization.id}::uuid and machine_id = ${machine.id}::uuid
                and id = ${input.slotId}::uuid and archived_at is null
              returning slot_code as code`,
    ),
  );
  if (!slot) throw new KioskPanelError("Facket finns inte längre.");
  const revision = await finish(viewer, role, db, {
    machineId: machine.id,
    kind: stop ? "stop_slot" : "start_slot",
    request: { slot: slot.code, reason: input.reason ?? null },
    key,
  });
  return {
    message: stop
      ? `Fack ${slot.code} stoppas (version ${revision}).`
      : `Fack ${slot.code} säljer igen (version ${revision}).`,
    revision,
    replayed: false,
  };
}
