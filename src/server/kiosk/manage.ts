/**
 * Datakällor → kortet "Egen app": enheterna (Android-appen i automaterna), en kopplingskod
 * för en automat, bekräftelsen av nyckelkoden och spärren. Bundet till en verifierad
 * användare (Viewer); bara ägare och admin, aldrig i en demo (RPC:erna kontrollerar samma
 * sak i databasen). Allt läses och skrivs som användaren med RLS; koden lämnar servern bara
 * i klartext till den som skapade den, databasen får hashen.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Tx } from "@/db/client";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { DEMO_MESSAGES, isDemoFor } from "@/server/demo/guard";
import { typedMatches } from "@/server/machine-control/common";

import {
  formatPairingCode,
  generatePairingCode,
  hashPairingCode,
  keyCodeOf,
  pairingQrPayload,
} from "./signature";

export class KioskSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KioskSetupError";
  }
}

/** Så länge en kopplingskod gäller (samma som i kiosk_create_pairing_code). */
export const PAIRING_CODE_TTL_MS = 15 * 60_000;
/** Efter så lång tid utan bekräftelse visas enheten som "Ej bekräftad" i varningsfärg. */
export const UNCONFIRMED_WARN_MS = 24 * 3_600_000;

export const createPairingCodeSchema = z.object({
  machineId: z.string().uuid("Välj en automat."),
});
export const confirmKioskDeviceSchema = z.object({
  deviceId: z.string().uuid(),
  keyCode: z.string().trim().min(1).max(20),
});
export const revokeKioskDeviceSchema = z.object({
  deviceId: z.string().uuid(),
  typed: z.string().max(40),
});

export interface KioskDevicePanel {
  readonly id: string;
  readonly machine: { readonly id: string; readonly code: string; readonly name: string };
  readonly label: string | null;
  readonly appVersion: string | null;
  readonly mode: "SIMULATOR" | "REAL" | null;
  readonly pairedAt: string;
  readonly confirmedAt: string | null;
  readonly lastSeenAt: string | null;
  readonly appliedRevision: number | null;
  readonly latestRevision: number | null;
  /** Nyckelkoden som automaten visar; bara för en enhet som inte är bekräftad. */
  readonly keyCode: string | null;
}

export interface KioskPanelData {
  readonly devices: KioskDevicePanel[];
  /** Automater utan en kopplad (ej spärrad) enhet: kan få en kopplingskod. */
  readonly machines: { readonly id: string; readonly code: string; readonly name: string }[];
}

export interface PairingCodeView {
  readonly code: string;
  readonly expiresAt: string;
  readonly qr: string;
  readonly machine: { readonly code: string; readonly name: string };
}

type Row = Record<string, unknown>;

async function rows<T extends Row>(tx: Tx, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

async function requireKioskOperator(viewer: Viewer): Promise<void> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new KioskSetupError(DEMO_MESSAGES.integrations);
  }
}

/** Kortets data: enheterna (inte spärrade) och automaterna som kan kopplas. */
export async function loadKioskPanelFor(viewer: Viewer): Promise<KioskPanelData> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  const orgId = viewer.organization.id;
  return withUserDbFor(viewer.user, async (tx) => {
    const devices = await rows<Row>(
      tx,
      sql`select d.id::text as id, d.machine_id::text as machine_id, m.code, m.name,
                 d.label, d.app_version, d.mode, d.paired_at, d.confirmed_at, d.last_seen_at,
                 d.applied_revision, d.key_fingerprint,
                 (select max(c.revision) from public.kiosk_configs c
                   where c.organization_id = d.organization_id and c.machine_id = d.machine_id)
                   as latest_revision
          from public.kiosk_devices d
          join public.machines m on m.organization_id = d.organization_id and m.id = d.machine_id
          where d.organization_id = ${orgId}::uuid and d.revoked_at is null
          order by m.code, d.paired_at`,
    );
    const machines = await rows<Row>(
      tx,
      sql`select m.id::text as id, m.code, m.name
          from public.machines m
          where m.organization_id = ${orgId}::uuid and m.archived_at is null
            and not m.is_example
            and not exists (select 1 from public.kiosk_devices d
                            where d.organization_id = m.organization_id and d.machine_id = m.id
                              and d.revoked_at is null)
          order by m.code`,
    );
    return {
      devices: devices.map((d) => ({
        id: String(d.id),
        machine: { id: String(d.machine_id), code: String(d.code), name: String(d.name) },
        label: typeof d.label === "string" ? d.label : null,
        appVersion: typeof d.app_version === "string" ? d.app_version : null,
        mode: d.mode === "SIMULATOR" || d.mode === "REAL" ? d.mode : null,
        pairedAt: iso(d.paired_at) ?? new Date(0).toISOString(),
        confirmedAt: iso(d.confirmed_at),
        lastSeenAt: iso(d.last_seen_at),
        appliedRevision: d.applied_revision === null ? null : Number(d.applied_revision),
        latestRevision: d.latest_revision === null ? null : Number(d.latest_revision),
        keyCode: d.confirmed_at === null ? keyCodeOf(String(d.key_fingerprint)) : null,
      })),
      machines: machines.map((m) => ({
        id: String(m.id),
        code: String(m.code),
        name: String(m.name),
      })),
    };
  });
}

/** En ny kopplingskod för automaten (ersätter en äldre oanvänd). */
export async function createPairingCodeFor(
  viewer: Viewer,
  input: z.infer<typeof createPairingCodeSchema>,
  baseUrl: string,
  now: () => Date = () => new Date(),
): Promise<PairingCodeView> {
  await requireKioskOperator(viewer);
  const code = generatePairingCode();
  const orgId = viewer.organization.id;
  return withUserDbFor(viewer.user, async (tx) => {
    const [m] = await rows<Row>(
      tx,
      sql`select code, name from public.machines
          where organization_id = ${orgId}::uuid and id = ${input.machineId}::uuid`,
    );
    if (!m) throw new KioskSetupError("Automaten finns inte.");
    await tx.execute(
      sql`select public.kiosk_create_pairing_code(${orgId}::uuid, ${input.machineId}::uuid,
                                                  ${hashPairingCode(code)})`,
    );
    return {
      code: formatPairingCode(code),
      expiresAt: new Date(now().getTime() + PAIRING_CODE_TTL_MS).toISOString(),
      qr: pairingQrPayload(baseUrl, code),
      machine: { code: String(m.code), name: String(m.name) },
    };
  });
}

/** "Ja, koppla": koden som automaten visar stämmer. */
export async function confirmKioskDeviceFor(
  viewer: Viewer,
  input: z.infer<typeof confirmKioskDeviceSchema>,
): Promise<void> {
  await requireKioskOperator(viewer);
  const orgId = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    await tx.execute(
      sql`select public.kiosk_confirm_device(${orgId}::uuid, ${input.deviceId}::uuid,
                                             ${input.keyCode})`,
    );
  });
}

/** Spärra enheten (efter att automatens kod skrivits). Går inte att ångra: koppla på nytt. */
export async function revokeKioskDeviceFor(
  viewer: Viewer,
  input: z.infer<typeof revokeKioskDeviceSchema>,
): Promise<void> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  const orgId = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    const [d] = await rows<Row>(
      tx,
      sql`select m.code from public.kiosk_devices d
          join public.machines m on m.organization_id = d.organization_id and m.id = d.machine_id
          where d.organization_id = ${orgId}::uuid and d.id = ${input.deviceId}::uuid`,
    );
    if (!d) throw new KioskSetupError("Enheten finns inte.");
    if (!typedMatches(input.typed, String(d.code))) {
      throw new KioskSetupError(`Skriv ${String(d.code)} för att spärra.`);
    }
    await tx.execute(
      sql`select public.kiosk_revoke_device(${orgId}::uuid, ${input.deviceId}::uuid)`,
    );
  });
}
