/**
 * Gemensamt för Styrning (/automater/<kod>/styrning) och Fyll på → Fack för automater med
 * Egen app: rollen (läst ur databasen), demo, automaten i organisationen och loggraden.
 *
 * Organisationen är alltid den inloggades aktiva, aldrig ur begäran. Utkastet (fack, priser,
 * stopp) skrivs som användaren med RLS (withUserDbFor); loggen, publiceringen och kommandona
 * med systemrollen, alltid för organisationen och automaten som redan kontrollerats här.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db, type Tx } from "@/db/client";
import type { MemberRole } from "@/db/schema";
import { AuthorizationError, requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";

type Row = Record<string, unknown>;

export async function rowsOf<T extends Row>(
  db: Db | Tx,
  query: ReturnType<typeof sql>,
): Promise<T[]> {
  return Array.from(await db.execute(query)) as T[];
}

/** Fel som visas som det är (svenska). */
export class KioskPanelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KioskPanelError";
  }
}

export const KIOSK_FORBIDDEN = "Bara ägare och admin kan styra automaten.";
export const KIOSK_COMMAND_FORBIDDEN = "Bara ägare, admin och påfyllare kan ändra antalet.";
export const KIOSK_NOT_PAIRED =
  "Automaten har ingen bekräftad Egen app. Koppla den under Datakällor.";

export const KIOSK_OPERATOR_ROLES = ["owner", "admin"] as const satisfies readonly MemberRole[];
export const KIOSK_COMMAND_ROLES = [
  "owner",
  "admin",
  "refiller",
] as const satisfies readonly MemberRole[];

/** Rollen (ur databasen) och ingen demo; annars ett fel med vår text. */
export async function requireKioskRole(
  viewer: Viewer,
  roles: readonly MemberRole[],
  message: string = KIOSK_FORBIDDEN,
): Promise<MemberRole> {
  let role: MemberRole;
  try {
    role = await requireRoleFor(viewer.user, viewer.organization.id, roles);
  } catch (error) {
    if (error instanceof AuthorizationError) throw new AuthorizationError("forbidden", message);
    throw error;
  }
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new KioskPanelError(DEMO_MESSAGES.integrations);
  }
  return role;
}

export interface KioskMachine {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** Automaten i organisationen (inte arkiverad), läst som användaren. */
export async function kioskMachineFor(viewer: Viewer, machineId: string): Promise<KioskMachine> {
  const machine = await withUserDbFor(viewer.user, async (tx) => {
    const [row] = await rowsOf<{ id: string; code: string; name: string }>(
      tx,
      sql`select id::text as id, code, name from public.machines
          where organization_id = ${viewer.organization.id}::uuid and id = ${machineId}::uuid
            and archived_at is null`,
    );
    return row ?? null;
  });
  if (!machine) throw new KioskPanelError("Automaten finns inte.");
  return machine;
}

/** Automatens kopplade (inte spärrade) enhet, läst med systemrollen. */
export async function liveDeviceOf(
  db: Db | Tx,
  orgId: string,
  machineId: string,
): Promise<{ id: string; confirmed: boolean } | null> {
  const [row] = await rowsOf<{ id: string; confirmed: boolean }>(
    db,
    sql`select id::text as id, (confirmed_at is not null) as confirmed from public.kiosk_devices
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          and revoked_at is null
        limit 1`,
  );
  return row ?? null;
}

/** En rad i kiosk_actions (loggen). Samma nyckel igen gör ingenting. */
export async function logKioskAction(
  db: Db | Tx,
  input: {
    orgId: string;
    machineId: string;
    actorId: string;
    actorRole: string;
    kind:
      | "stop_machine"
      | "start_machine"
      | "stop_slot"
      | "start_slot"
      | "stock_command"
      | "review_decision"
      | "theme"
      | "publish"
      | "device_command"
      | "device_command_cancel"
      | "app_rollout"
      | "app_rollout_cancel";
    request: Record<string, unknown>;
    idempotencyKey: string;
    status?: "ok" | "failed" | "blocked";
    error?: string | null;
    revision?: number | null;
  },
): Promise<boolean> {
  const rows = await rowsOf<{ id: string }>(
    db,
    sql`insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
          request, idempotency_key, status, error, config_revision)
        values (${input.orgId}::uuid, ${input.machineId}::uuid, ${input.actorId}::uuid,
          ${input.actorRole}, ${input.kind}, ${JSON.stringify(input.request)}::jsonb,
          ${input.idempotencyKey}, ${input.status ?? "ok"}, ${input.error ?? null},
          ${input.revision ?? null})
        on conflict (organization_id, idempotency_key) do nothing
        returning id::text as id`,
  );
  return rows.length > 0;
}

export function serviceDbOf(deps: { serviceDb?: Db } = {}): Db {
  return deps.serviceDb ?? getServiceDb();
}

/** Idempotensnyckeln från skärmen. */
export function keyOf(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(raw)) {
    throw new KioskPanelError("Ladda om sidan och försök igen.");
  }
  return raw;
}
