/**
 * Appversioner (OTA, docs/automat-api.md B.7): ägaren laddar upp en APK direkt från
 * webbläsaren till den privata bucketen 'kiosk-apk' (signerad adress), servern läser filen,
 * tar ut versionen och signeraren (./apk.ts) och sparar versionen. "Godkänn för <automat>"
 * skapar ett byte (kiosk_app_rollouts); automaten ser det i livstecknet (pendingRelease) och
 * hämtar filen med GET /release (signerad adress, 15 minuter). Bytets läge kommer från
 * händelserna ota_* (./device-edits.ts) och livstecknets versionCode (här).
 *
 * Ingen nedgradering. En annan signerare än förra versionens kräver ett uttryckligt ja
 * (automaten installerar ändå aldrig en APK med en annan signerare än sin egen). Ägare och admin
 * ändrar (kontrollerat mot databasen); läsaren ser. Systemrollen skriver.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Db, Tx } from "@/db/client";
import type { MemberRole } from "@/db/schema";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { isDemoFor } from "@/server/demo/guard";

import { ApkError, inspectApk, type ApkInfo } from "./apk";
import type { AuthenticatedDevice } from "./auth";
import { pauseRelease } from "./device-edits";
import type { DeviceHealth } from "./heartbeat-model";
import {
  KIOSK_OPERATOR_ROLES,
  KioskPanelError,
  keyOf,
  logKioskAction,
  requireKioskRole,
  rowsOf,
  serviceDbOf,
} from "./panel-common";
import { KIOSK_APK_BUCKET, kioskPrivateStore, type PrivateFileStore } from "./private-files";
import type { ReleaseView, RolloutStatus, RolloutView } from "./releases-model";

export type { ReleaseView, RolloutStatus, RolloutView };

type Executor = Db | Tx;

export const AUTOMAT_PACKAGE = "se.binderlab.automat";
export const MAX_APK_BYTES = 200 * 1024 * 1024;
/** Den signerade hämtadressen till automaten. */
export const RELEASE_URL_TTL_S = 15 * 60;
/** Ett byte som installerar men inte rapporterat den nya versionen efter så här lång tid har misslyckats. */
export const INSTALL_TIMEOUT_MS = 15 * 60_000;

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function ms(v: unknown): number | null {
  const s = iso(v);
  return s === null ? null : Date.parse(s);
}

// ---------------------------------------------------------------------------
// Automaten
// ---------------------------------------------------------------------------

interface ActiveRelease {
  readonly rollout_id: string;
  readonly release_id: string;
  readonly version_code: number;
  readonly version_name: string;
  readonly sha256: string;
  readonly size_bytes: string | number;
  readonly signer_sha256: string;
  readonly storage_path: string;
  readonly approved_at: unknown;
}

async function activeReleaseFor(
  db: Executor,
  a: AuthenticatedDevice,
  versionCode: number | null,
): Promise<ActiveRelease | null> {
  const [row] = await rowsOf<ActiveRelease & Record<string, unknown>>(
    db,
    sql`select ro.id::text as rollout_id, r.id::text as release_id, r.version_code, r.version_name,
               r.sha256, r.size_bytes, r.signer_sha256, r.storage_path, ro.approved_at
        from public.kiosk_app_rollouts ro
        join public.kiosk_app_releases r on r.organization_id = ro.organization_id and r.id = ro.release_id
        where ro.organization_id = ${a.orgId}::uuid and ro.machine_id = ${a.machineId}::uuid
          and ro.status in ('approved', 'downloaded', 'installing')
          and r.yanked_at is null and r.paused_at is null
          and r.version_code > ${versionCode ?? 0}::int
        order by ro.approved_at desc
        limit 1`,
  );
  return row ?? null;
}

/** Enhetens version: livstecknets, annars den senast sparade. */
async function deviceVersionCode(db: Executor, a: AuthenticatedDevice): Promise<number | null> {
  const [row] = await rowsOf<{ version_code: number | null }>(
    db,
    sql`select version_code from public.kiosk_devices
        where organization_id = ${a.orgId}::uuid and id = ${a.device.id}::uuid`,
  );
  return row?.version_code === null || row?.version_code === undefined
    ? null
    : Number(row.version_code);
}

/** Livstecknets pendingRelease (null för en obekräftad enhet). */
export async function pendingReleaseFor(
  db: Executor,
  a: AuthenticatedDevice,
  versionCode: number | null,
): Promise<{ releaseId: string; versionCode: number } | null> {
  if (a.device.confirmedAt === null) return null;
  const vc = versionCode ?? (await deviceVersionCode(db, a));
  const r = await activeReleaseFor(db, a, vc);
  return r ? { releaseId: r.release_id, versionCode: Number(r.version_code) } : null;
}

/** GET /release: versionen med en ny signerad adress, eller null. */
export async function releaseForDevice(
  db: Executor,
  a: AuthenticatedDevice,
  now: Date,
  files?: PrivateFileStore,
): Promise<Record<string, unknown> | null> {
  const r = await activeReleaseFor(db, a, await deviceVersionCode(db, a));
  if (!r) return null;
  const link = await (files ?? kioskPrivateStore()).signedDownload(
    KIOSK_APK_BUCKET,
    r.storage_path,
    {
      expiresInS: RELEASE_URL_TTL_S,
      now: now.getTime(),
    },
  );
  return {
    releaseId: r.release_id,
    versionCode: Number(r.version_code),
    versionName: r.version_name,
    apkUrl: link.url,
    apkUrlExpiresAt: link.expiresAt,
    sha256: r.sha256,
    sizeBytes: Number(r.size_bytes),
    signerSha256: r.signer_sha256,
    approvedAt: ms(r.approved_at),
  };
}

/**
 * Livstecknets versionCode → bytet: installerat när automaten kör versionen (eller nyare);
 * misslyckat när den installerat i mer än 15 minuter och fortfarande har den gamla (versionen
 * pausas då för alla automater).
 */
export async function reconcileRollouts(
  db: Executor,
  a: AuthenticatedDevice,
  versionCode: number | null,
  now: Date,
): Promise<void> {
  if (versionCode === null) return;
  const at = now.toISOString();
  await db.execute(
    sql`update public.kiosk_app_rollouts ro
        set status = 'installed', installed_at = coalesce(ro.installed_at, ${at}::timestamptz)
        from public.kiosk_app_releases r
        where ro.organization_id = ${a.orgId}::uuid and ro.machine_id = ${a.machineId}::uuid
          and r.organization_id = ro.organization_id and r.id = ro.release_id
          and ro.status in ('approved', 'downloaded', 'installing')
          and r.version_code <= ${versionCode}::int`,
  );
  const failed = await rowsOf<{ release_id: string }>(
    db,
    sql`update public.kiosk_app_rollouts ro
        set status = 'failed', failed_at = ${at}::timestamptz, reason = 'health_timeout',
            stage = 'install', detail = 'Automaten har fortfarande den gamla versionen.'
        from public.kiosk_app_releases r
        where ro.organization_id = ${a.orgId}::uuid and ro.machine_id = ${a.machineId}::uuid
          and r.organization_id = ro.organization_id and r.id = ro.release_id
          and ro.status = 'installing'
          and ro.installing_at < ${new Date(now.getTime() - INSTALL_TIMEOUT_MS).toISOString()}::timestamptz
          and r.version_code > ${versionCode}::int
        returning ro.release_id::text as release_id`,
  );
  for (const f of failed) await pauseRelease(db, a.orgId, f.release_id, at, "health_timeout");
}

// ---------------------------------------------------------------------------
// Webben: ladda upp, spara, godkänn, avbryt, återuppta (ägare och admin)
// ---------------------------------------------------------------------------

const key = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "Ladda om sidan och försök igen.");
const uuid = z.string().uuid("Ladda om sidan och försök igen.");

export interface ApkUploadTarget {
  readonly storagePath: string;
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Record<string, string>;
  readonly expiresAt: number;
  readonly maxBytes: number;
}

/** En signerad adress för en ny APK (webbläsaren laddar upp direkt). */
export async function prepareApkUploadFor(
  viewer: Viewer,
  deps: { files?: PrivateFileStore; now?: Date } = {},
): Promise<ApkUploadTarget> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const storagePath = `${viewer.organization.id}/${randomUUID()}.apk`;
  const up = await (deps.files ?? kioskPrivateStore()).signedUpload(KIOSK_APK_BUCKET, storagePath, {
    contentType: "application/vnd.android.package-archive",
    expiresInS: 3600,
    now: (deps.now ?? new Date()).getTime(),
  });
  return {
    storagePath,
    url: up.url,
    method: up.method,
    headers: up.headers,
    expiresAt: up.expiresAt,
    maxBytes: MAX_APK_BYTES,
  };
}

export const createReleaseInput = z.object({
  storagePath: z.string().max(300),
  notes: z.string().trim().max(500).optional().nullable(),
  confirmSignerChange: z.boolean().optional(),
});

export type CreateReleaseResult =
  | { kind: "created"; releaseId: string; info: ApkSummary; replayed: boolean }
  | { kind: "signer_changed"; info: ApkSummary; previousSigner: string; previousVersion: string };

export interface ApkSummary {
  readonly versionCode: number;
  readonly versionName: string;
  readonly packageName: string;
  readonly signerSha256: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly signatureScheme: string;
}

function summaryOf(info: ApkInfo): ApkSummary {
  return {
    versionCode: info.versionCode,
    versionName: info.versionName,
    packageName: info.packageName,
    signerSha256: info.signerSha256,
    sha256: info.sha256,
    sizeBytes: info.sizeBytes,
    signatureScheme: info.signatureScheme,
  };
}

/** Läser den uppladdade filen och sparar versionen (eller ber om ett ja till en ny signerare). */
export async function createReleaseFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; files?: PrivateFileStore; now?: Date } = {},
): Promise<CreateReleaseResult> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = createReleaseInput.parse(raw);
  const orgId = viewer.organization.id;
  const pathRe = new RegExp(
    `^${orgId}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.apk$`,
  );
  if (!pathRe.test(input.storagePath)) throw new KioskPanelError("Ladda upp filen igen.");
  const bytes = await (deps.files ?? kioskPrivateStore()).get(KIOSK_APK_BUCKET, input.storagePath);
  if (!bytes) throw new KioskPanelError("Filen kom inte fram. Ladda upp den igen.");
  if (bytes.byteLength > MAX_APK_BYTES) throw new KioskPanelError("Filen är större än 200 MB.");
  let info: ApkInfo;
  try {
    info = inspectApk(bytes);
  } catch (error) {
    if (error instanceof ApkError) throw new KioskPanelError(error.message);
    throw error;
  }
  if (info.packageName !== AUTOMAT_PACKAGE) {
    throw new KioskPanelError(
      `Det här är inte Binderlab Automat (paketet heter ${info.packageName}).`,
    );
  }
  const db = serviceDbOf(deps);
  const summary = summaryOf(info);

  const [same] = await rowsOf<{ id: string }>(
    db,
    sql`select id::text as id from public.kiosk_app_releases
        where organization_id = ${orgId}::uuid and sha256 = ${info.sha256}`,
  );
  if (same) return { kind: "created", releaseId: same.id, info: summary, replayed: true };

  const [latest] = await rowsOf<{
    version_code: number;
    version_name: string;
    signer_sha256: string;
  }>(
    db,
    sql`select version_code, version_name, signer_sha256 from public.kiosk_app_releases
        where organization_id = ${orgId}::uuid
        order by version_code desc
        limit 1`,
  );
  if (latest && info.versionCode <= Number(latest.version_code)) {
    throw new KioskPanelError(
      `Versionen (${info.versionName}, ${info.versionCode}) måste vara nyare än ${latest.version_name} (${latest.version_code}).`,
    );
  }
  const signerChanged = Boolean(latest && latest.signer_sha256 !== info.signerSha256);
  if (signerChanged && input.confirmSignerChange !== true) {
    return {
      kind: "signer_changed",
      info: summary,
      previousSigner: latest!.signer_sha256,
      previousVersion: `${latest!.version_name} (${latest!.version_code})`,
    };
  }
  const id = randomUUID();
  const now = deps.now ?? new Date();
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`insert into public.kiosk_app_releases (id, organization_id, version_code, version_name,
              package_name, sha256, size_bytes, signer_sha256, storage_path, notes,
              signer_change_confirmed, uploaded_by, created_by, created_at)
            values (${id}::uuid, ${orgId}::uuid, ${info.versionCode}, ${info.versionName},
              ${info.packageName}, ${info.sha256}, ${info.sizeBytes}, ${info.signerSha256},
              ${input.storagePath}, ${input.notes?.trim() || null}, ${signerChanged},
              ${viewer.user.userId}::uuid, ${viewer.user.userId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
    });
  } catch (error) {
    if (isUnique(error)) {
      throw new KioskPanelError("Versionen finns redan. Ladda om sidan.");
    }
    throw error;
  }
  return { kind: "created", releaseId: id, info: summary, replayed: false };
}

function isUnique(error: unknown): boolean {
  let e: unknown = error;
  for (let i = 0; i < 4 && e && typeof e === "object"; i += 1) {
    if ((e as { code?: unknown }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export const approveReleaseInput = z.object({
  releaseId: uuid,
  machineId: uuid,
  idempotencyKey: key,
});

/** "Godkänn för <automat>": ett nytt byte; ett annat pågående byte för automaten avbryts. */
export async function approveReleaseFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<{ rolloutId: string; message: string; replayed: boolean }> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = approveReleaseInput.parse(raw);
  const k = `rollout:${keyOf(input.idempotencyKey)}`;
  const orgId = viewer.organization.id;
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();

  const [done] = await rowsOf<{ id: string }>(
    db,
    sql`select id::text as id from public.kiosk_app_rollouts
        where organization_id = ${orgId}::uuid and idempotency_key = ${k}`,
  );
  if (done) return { rolloutId: done.id, message: "Redan godkänd.", replayed: true };

  const [release] = await rowsOf<{
    version_code: number;
    version_name: string;
    paused_at: unknown;
    yanked_at: unknown;
  }>(
    db,
    sql`select version_code, version_name, paused_at, yanked_at from public.kiosk_app_releases
        where organization_id = ${orgId}::uuid and id = ${input.releaseId}::uuid`,
  );
  if (!release || release.yanked_at) throw new KioskPanelError("Versionen finns inte.");
  if (release.paused_at) {
    throw new KioskPanelError(
      "Versionen är pausad efter ett misslyckat byte. Tryck Återuppta först.",
    );
  }
  const [machine] = await rowsOf<{
    code: string;
    device_id: string | null;
    version_code: number | null;
  }>(
    db,
    sql`select m.code, d.id::text as device_id, d.version_code
        from public.machines m
        left join public.kiosk_devices d on d.organization_id = m.organization_id and d.machine_id = m.id
          and d.revoked_at is null and d.confirmed_at is not null
        where m.organization_id = ${orgId}::uuid and m.id = ${input.machineId}::uuid
          and m.archived_at is null`,
  );
  if (!machine) throw new KioskPanelError("Automaten finns inte.");
  if (!machine.device_id)
    throw new KioskPanelError(`${machine.code} har ingen bekräftad Egen app.`);
  if (
    machine.version_code !== null &&
    Number(machine.version_code) >= Number(release.version_code)
  ) {
    throw new KioskPanelError(
      `${machine.code} har redan version ${release.version_name} eller nyare.`,
    );
  }
  const [already] = await rowsOf<{ id: string }>(
    db,
    sql`select id::text as id from public.kiosk_app_rollouts
        where organization_id = ${orgId}::uuid and machine_id = ${input.machineId}::uuid
          and release_id = ${input.releaseId}::uuid and status in ('approved', 'downloaded', 'installing')`,
  );
  if (already)
    return { rolloutId: already.id, message: "Redan godkänd för automaten.", replayed: true };
  // Automaten provar aldrig igen en version som misslyckats på den (den minns versionen), så ett
  // nytt godkännande skulle stå som Godkänd för alltid. Ladda upp en rättad version i stället.
  const [failedBefore] = await rowsOf<{ status: string }>(
    db,
    sql`select status from public.kiosk_app_rollouts
        where organization_id = ${orgId}::uuid and machine_id = ${input.machineId}::uuid
          and release_id = ${input.releaseId}::uuid and status in ('failed', 'rolled_back')
        limit 1`,
  );
  if (failedBefore) {
    throw new KioskPanelError(
      `Versionen ${release.version_name} har redan misslyckats på ${machine.code}. Automaten provar den inte igen; ladda upp en ny version.`,
    );
  }

  const id = randomUUID();
  try {
    await db.transaction(async (tx) => {
      const busy = await rowsOf<{ status: string }>(
        tx,
        sql`select status from public.kiosk_app_rollouts
            where organization_id = ${orgId}::uuid and machine_id = ${input.machineId}::uuid
              and status in ('approved', 'downloaded', 'installing')
            for update`,
      );
      if (busy.some((b) => b.status === "installing")) {
        throw new KioskPanelError(
          `${machine.code} installerar en annan version just nu. Vänta tills den är klar.`,
        );
      }
      await tx.execute(
        sql`update public.kiosk_app_rollouts
            set status = 'cancelled', cancelled_at = ${now.toISOString()}::timestamptz,
                cancelled_by = ${viewer.user.userId}::uuid
            where organization_id = ${orgId}::uuid and machine_id = ${input.machineId}::uuid
              and status in ('approved', 'downloaded')`,
      );
      await tx.execute(
        sql`insert into public.kiosk_app_rollouts (id, organization_id, release_id, machine_id, status,
              approved_at, approved_by, idempotency_key, created_by, created_at)
            values (${id}::uuid, ${orgId}::uuid, ${input.releaseId}::uuid, ${input.machineId}::uuid,
              'approved', ${now.toISOString()}::timestamptz, ${viewer.user.userId}::uuid, ${k},
              ${viewer.user.userId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      await logKioskAction(tx, {
        orgId,
        machineId: input.machineId,
        actorId: viewer.user.userId,
        actorRole: role,
        kind: "app_rollout",
        request: {
          releaseId: input.releaseId,
          rolloutId: id,
          versionCode: Number(release.version_code),
        },
        idempotencyKey: k,
      });
    });
  } catch (error) {
    if (isUnique(error))
      throw new KioskPanelError("Ett annat byte godkändes samtidigt. Ladda om sidan.");
    throw error;
  }
  return {
    rolloutId: id,
    message: `Version ${release.version_name} godkänd för ${machine.code}. Automaten hämtar den och installerar mellan 03 och 05 när ingen handlar.`,
    replayed: false,
  };
}

export const cancelRolloutInput = z.object({ rolloutId: uuid });

/** Avbryt ett byte som inte börjat installera. */
export async function cancelRolloutFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db; now?: Date } = {},
): Promise<{ message: string }> {
  const role = await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = cancelRolloutInput.parse(raw);
  const orgId = viewer.organization.id;
  const db = serviceDbOf(deps);
  const now = deps.now ?? new Date();
  const rows = await rowsOf<{ machine_id: string; release_id: string }>(
    db,
    sql`update public.kiosk_app_rollouts
        set status = 'cancelled', cancelled_at = ${now.toISOString()}::timestamptz,
            cancelled_by = ${viewer.user.userId}::uuid
        where organization_id = ${orgId}::uuid and id = ${input.rolloutId}::uuid
          and status in ('approved', 'downloaded')
        returning machine_id::text as machine_id, release_id::text as release_id`,
  );
  const row = rows[0];
  if (!row)
    throw new KioskPanelError(
      "Bytet har redan börjat installera eller är klart och kan inte avbrytas.",
    );
  await logKioskAction(db, {
    orgId,
    machineId: row.machine_id,
    actorId: viewer.user.userId,
    actorRole: role,
    kind: "app_rollout_cancel",
    request: { rolloutId: input.rolloutId, releaseId: row.release_id },
    idempotencyKey: `rollout-cancel:${input.rolloutId}`,
  });
  return { message: "Bytet avbrutet. Automaten behåller sin version." };
}

export const resumeReleaseInput = z.object({ releaseId: uuid });

/** Återuppta en pausad version (efter ett misslyckat byte). */
export async function resumeReleaseFor(
  viewer: Viewer,
  raw: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<{ message: string }> {
  await requireKioskRole(viewer, KIOSK_OPERATOR_ROLES);
  const input = resumeReleaseInput.parse(raw);
  const rows = await rowsOf<{ id: string }>(
    serviceDbOf(deps),
    sql`update public.kiosk_app_releases set paused_at = null, paused_reason = null
        where organization_id = ${viewer.organization.id}::uuid and id = ${input.releaseId}::uuid
          and paused_at is not null
        returning id::text as id`,
  );
  if (rows.length === 0) throw new KioskPanelError("Versionen är inte pausad.");
  return { message: "Versionen kan godkännas igen." };
}

// ---------------------------------------------------------------------------
// Sidan Appversioner (ägare och admin; läsare ser)
// ---------------------------------------------------------------------------

export interface AppMachineView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly paired: boolean;
  readonly versionCode: number | null;
  readonly versionName: string | null;
  readonly lastSeenAt: string | null;
  readonly otaState: DeviceHealth["otaState"] | null;
  readonly rollout: RolloutView | null;
}

export interface AppVersionsPage {
  readonly canEdit: boolean;
  readonly releases: ReleaseView[];
  readonly machines: AppMachineView[];
}

const VIEW_ROLES: readonly MemberRole[] = ["owner", "admin", "viewer"];

/** null: rollen får inte se sidan (eller demo). */
export async function loadAppVersionsPage(viewer: Viewer): Promise<AppVersionsPage | null> {
  let role: MemberRole;
  try {
    role = await requireRoleFor(viewer.user, viewer.organization.id, VIEW_ROLES);
  } catch {
    return null;
  }
  if (await isDemoFor(viewer.user, viewer.organization.id)) return null;
  const orgId = viewer.organization.id;
  return withUserDbFor(viewer.user, async (tx) => {
    const releases = await rowsOf<Record<string, unknown>>(
      tx,
      sql`select id::text as id, version_code, version_name, signer_sha256, signer_change_confirmed,
                 sha256, size_bytes, notes, created_at, paused_at, paused_reason
          from public.kiosk_app_releases
          where organization_id = ${orgId}::uuid and yanked_at is null
          order by version_code desc
          limit 30`,
    );
    const machines = await rowsOf<Record<string, unknown>>(
      tx,
      sql`select m.id::text as id, m.code, m.name, d.id is not null as paired, d.version_code,
                 d.version_name, d.app_version, d.last_seen_at, d.health
          from public.machines m
          join public.kiosk_devices d on d.organization_id = m.organization_id and d.machine_id = m.id
            and d.revoked_at is null and d.confirmed_at is not null
          where m.organization_id = ${orgId}::uuid and m.archived_at is null
          order by m.code`,
    );
    const rollouts = await rowsOf<Record<string, unknown>>(
      tx,
      sql`select distinct on (ro.machine_id) ro.id::text as id, ro.machine_id::text as machine_id,
                 ro.release_id::text as release_id, r.version_name, r.version_code, ro.status,
                 ro.approved_at, greatest(ro.downloaded_at, ro.installing_at, ro.installed_at,
                   ro.failed_at, ro.cancelled_at) as updated_at, ro.reason, ro.detail
          from public.kiosk_app_rollouts ro
          join public.kiosk_app_releases r on r.organization_id = ro.organization_id and r.id = ro.release_id
          where ro.organization_id = ${orgId}::uuid
          order by ro.machine_id, ro.approved_at desc`,
    );
    const byMachine = new Map<string, RolloutView>();
    for (const r of rollouts) {
      byMachine.set(String(r.machine_id), {
        id: String(r.id),
        releaseId: String(r.release_id),
        versionName: String(r.version_name),
        versionCode: Number(r.version_code),
        status: r.status as RolloutStatus,
        approvedAt: iso(r.approved_at) ?? "",
        updatedAt: iso(r.updated_at),
        reason: (r.reason as string | null) ?? null,
        detail: (r.detail as string | null) ?? null,
      });
    }
    return {
      canEdit: (KIOSK_OPERATOR_ROLES as readonly string[]).includes(role),
      releases: releases.map((r) => ({
        id: String(r.id),
        versionCode: Number(r.version_code),
        versionName: String(r.version_name),
        signerSha256: String(r.signer_sha256),
        signerChangeConfirmed: r.signer_change_confirmed === true,
        sha256: String(r.sha256),
        sizeBytes: Number(r.size_bytes),
        notes: (r.notes as string | null) ?? null,
        createdAt: iso(r.created_at) ?? "",
        pausedAt: iso(r.paused_at),
        pausedReason: (r.paused_reason as string | null) ?? null,
      })),
      machines: machines.map((m) => {
        const health = (m.health as DeviceHealth | null) ?? null;
        return {
          id: String(m.id),
          code: String(m.code),
          name: String(m.name),
          paired: m.paired === true,
          versionCode:
            m.version_code === null || m.version_code === undefined ? null : Number(m.version_code),
          versionName:
            (m.version_name as string | null) ?? (m.app_version as string | null) ?? null,
          lastSeenAt: iso(m.last_seen_at),
          otaState: health?.otaState ?? null,
          rollout: byMachine.get(String(m.id)) ?? null,
        };
      }),
    };
  });
}
