/**
 * Uppgifterna till kameran: inloggningen ligger krypterad i Vault (bara servern läser den) och
 * automaten vet vilken kamera som är dess (machines.camera_serial). Bara ägare och admin.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb } from "@/db/client";
import { AuthorizationError, isUuid, requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";

export interface CameraLogin {
  readonly email: string;
  readonly password: string;
  readonly country: string;
  /** Vår egen enhet hos kameratjänsten, så att inloggningen i telefonen inte störs. */
  readonly deviceId: string;
}

type Kind = "login" | "session" | "svar" | "push";

export async function readSecret(orgId: string, kind: Kind): Promise<Record<string, unknown>> {
  const rows = await getServiceDb().execute(
    sql`select private.kamera_secret_read(${orgId}::uuid, ${kind}) as v`,
  );
  const v = (Array.from(rows)[0] as { v?: unknown } | undefined)?.v;
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

export async function saveSecret(orgId: string, kind: Kind, value: object): Promise<void> {
  await getServiceDb().execute(
    sql`select private.kamera_secret_save(${orgId}::uuid, ${kind}, ${JSON.stringify(value)}::jsonb)`,
  );
}

/**
 * Sparar inloggningen eller mottagaren efter en körning, men bara om kontot är detsamma och
 * ingen annan har sparat under tiden (Byt konto, ta bort kameran eller en annan körning).
 * Svaret är om det sparades.
 */
export async function saveSecretAfter(
  orgId: string,
  kind: "session" | "push",
  value: object,
  before: { readonly login: CameraLogin; readonly saved: object },
): Promise<boolean> {
  const done = await getServiceDb().execute(sql`
    select private.kamera_secret_save(${orgId}::uuid, ${kind}, ${JSON.stringify(value)}::jsonb)
    where private.kamera_secret_read(${orgId}::uuid, 'login') @> ${JSON.stringify(before.login)}::jsonb
      and coalesce(private.kamera_secret_read(${orgId}::uuid, ${kind}), '{}'::jsonb)
          = ${JSON.stringify(before.saved)}::jsonb`);
  return Array.from(done).length > 0;
}

export async function readLogin(orgId: string): Promise<CameraLogin | null> {
  const { email, password, country, deviceId } = await readSecret(orgId, "login");
  if (![email, password, country, deviceId].every((v) => typeof v === "string" && v !== "")) {
    return null;
  }
  return { email, password, country, deviceId } as CameraLogin;
}

export interface CameraState {
  /** Kamerakontot är kopplat till organisationen. */
  readonly connected: boolean;
  /** Kameran som hör till automaten. */
  readonly serial: string | null;
}

/** Kastar AuthorizationError för alla utom ägare och admin, och för andras automater. */
export async function cameraStateFor(viewer: Viewer, machineId: string): Promise<CameraState> {
  const orgId = viewer.organization.id;
  await requireRoleFor(viewer.user, orgId, ["owner", "admin"]);
  if (!isUuid(machineId)) throw new AuthorizationError("forbidden", "Automaten finns inte.");
  const rows = await withUserDbFor(viewer.user, (tx) =>
    tx.execute(sql`select camera_serial from public.machines
      where organization_id = ${orgId}::uuid and id = ${machineId}::uuid and archived_at is null`),
  );
  const row = Array.from(rows)[0] as { camera_serial: string | null } | undefined;
  if (!row) throw new AuthorizationError("forbidden", "Automaten finns inte.");
  return { connected: (await readLogin(orgId)) !== null, serial: row.camera_serial };
}

/** Automaterna med livebild, för Hem. Tom lista för alla utom ägare och admin. */
export async function listCamerasFor(
  viewer: Viewer,
): Promise<{ machineId: string; code: string; name: string }[]> {
  const orgId = viewer.organization.id;
  try {
    await requireRoleFor(viewer.user, orgId, ["owner", "admin"]);
  } catch (error) {
    if (error instanceof AuthorizationError) return [];
    throw error;
  }
  const rows = await withUserDbFor(viewer.user, (tx) =>
    tx.execute(sql`select id as "machineId", code, name from public.machines
      where organization_id = ${orgId}::uuid and camera_serial is not null
        and archived_at is null order by code`),
  );
  return Array.from(rows) as { machineId: string; code: string; name: string }[];
}

export async function saveCameraSerialFor(
  viewer: Viewer,
  machineId: string,
  serial: string | null,
): Promise<void> {
  const before = await cameraStateFor(viewer, machineId);
  await withUserDbFor(viewer.user, (tx) =>
    tx.execute(sql`update public.machines set camera_serial = ${serial}
      where organization_id = ${viewer.organization.id}::uuid and id = ${machineId}::uuid`),
  );
  if (serial !== before.serial)
    await resetSmart(viewer.organization.id, machineId, serial === null);
}

/** En annan kamera ser något annat: rutorna och det normala gäller inte längre. */
async function resetSmart(orgId: string, machineId: string, motionOff: boolean): Promise<void> {
  await getServiceDb().execute(sql`
    update public.camera_smart set watch_on = false, shelf_on = false, areas = null,
      reference = null, candidate = null, state = '{}', version = version + 1,
      motion_on = motion_on and not ${motionOff},
      motion_user_ids = case when ${motionOff} then '{}' else motion_user_ids end
    where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`);
  await getServiceDb().execute(sql`
    update public.alerts set status = 'closed', closed_at = now()
    where organization_id = ${orgId}::uuid and kind = 'camera_watch' and status = 'open'
      and incident_key in (${`camera_watch:${machineId}`}, ${`camera_shelf:${machineId}`},
        ${`camera_login:${machineId}`})`);
}

/** Efter en ny inloggning: stäng larmen om inloggningen och titta igen direkt. */
export async function resumeSmart(orgId: string): Promise<void> {
  await getServiceDb().execute(sql`
    update public.alerts set status = 'closed', closed_at = now()
    where organization_id = ${orgId}::uuid and kind = 'camera_watch' and status = 'open'
      and incident_key like 'camera\\_login:%'`);
  await getServiceDb().execute(sql`
    update public.camera_smart set check_at = now(), motion_at = now(), version = version + 1,
      state = (state - 'at') || '{"problem": null, "streak": 0, "motionFailed": false}'::jsonb
    where organization_id = ${orgId}::uuid
      and (state->>'problem' = 'logga-in' or state->>'motionFailed' = 'true')`);
}

/** Tar bort kameran från automaten, och kontot när ingen annan automat använder det. */
export async function disconnectCameraFor(viewer: Viewer, machineId: string): Promise<void> {
  const orgId = viewer.organization.id;
  await saveCameraSerialFor(viewer, machineId, null);
  const left = await getServiceDb().execute(
    sql`select 1 from public.machines
        where organization_id = ${orgId}::uuid and camera_serial is not null limit 1`,
  );
  if (Array.from(left).length > 0) return;
  await saveSecret(orgId, "login", {});
  await saveSecret(orgId, "session", {});
  await saveSecret(orgId, "push", {});
}
