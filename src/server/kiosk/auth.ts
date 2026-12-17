/**
 * Vem anropar? Varje anrop från Binderlab Automat är signerat med enhetens nyckel
 * (./signature.ts). Ordningen:
 *
 *   1. Rubrikerna finns och har rätt form (annars 400). Gränsen per IP räknas.
 *   2. Klockan: |nu − tidpunkt| ≤ 5 min, annars 401 med serverTime (enheten sparar
 *      skillnaden och signerar om; kort utan klockbatteri startar med fel tid).
 *   3. Enheten: finns, inte spärrad, organisationen inte arkiverad eller demo, automaten
 *      inte arkiverad. Okänd och spärrad får SAMMA 401.
 *   4. Kroppens sha256 räknas om och signaturen prövas. Fel: 401, och IP:ns räknare för
 *      felaktiga signaturer (20/min) räknas.
 *   5. Noncen sparas (private.kiosk_nonces); fanns den redan är anropet uppspelat: 401.
 *   6. Gränsen per enhet (120/min): 429 med retry-after.
 *   7. Bekräftad koppling krävs för allt utom /heartbeat och /config: annars 403.
 *
 * Svaret har organisationen, automaten, datakällan och källautomaten ur ENHETENS rad.
 * Varje fråga efter det använder bara de värdena, aldrig något ur anropet.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import { clientIp } from "@/server/request-info";
import type { RateLimiter } from "@/server/rate-limit";

import { KioskHttpError } from "./http";
import {
  automatLimiter,
  badSignatureLimit,
  deviceLimit,
  ipLimit,
  MAX_SKEW_MS,
  NONCE_TTL_MS,
} from "./limits";
import {
  canonical,
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  isUuid,
  NONCE_PATTERN,
  pathAndQueryOf,
  sha256Hex,
  verifySignature,
} from "./signature";

export const UNKNOWN_DEVICE_MESSAGE = "Okänd eller spärrad enhet.";
export const CLOCK_MESSAGE = "Fel klocka på enheten.";
export const UNCONFIRMED_MESSAGE = "Kopplingen är inte bekräftad i Binderlab.";
export const BAD_SIGNATURE_MESSAGE = "Fel signatur.";
export const REPLAY_MESSAGE = "Anropet har redan tagits emot.";
export const RATE_MESSAGE = "För många anrop. Vänta en stund.";

export interface KioskDeviceRow {
  readonly id: string;
  readonly organizationId: string;
  readonly machineId: string;
  readonly dataSourceId: string;
  readonly sourceMachineId: string;
  readonly publicKey: Uint8Array;
  readonly confirmedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly orgArchived: boolean;
  readonly orgDemo: boolean;
  readonly machineArchived: boolean;
  readonly machineCode: string;
  readonly machineName: string;
  readonly lastSeq: number;
  readonly appliedRevision: number | null;
}

/** Det auth behöver ur databasen (en låtsas i auth.test.ts). */
export interface KioskAuthStore {
  loadDevice(id: string): Promise<KioskDeviceRow | null>;
  /** Sparar noncen; false = den fanns redan (uppspelning). */
  consumeNonce(deviceId: string, nonce: string, expiresAt: Date): Promise<boolean>;
}

export interface KioskAuthDeps {
  readonly store: KioskAuthStore;
  readonly limiter: RateLimiter;
  readonly now: () => number;
}

export interface AuthenticatedDevice {
  readonly device: KioskDeviceRow;
  readonly orgId: string;
  readonly machineId: string;
  readonly dataSourceId: string;
  readonly sourceMachineId: string;
}

export interface SignedHeaders {
  readonly deviceId: string;
  readonly ts: number;
  readonly tsRaw: string;
  readonly nonce: string;
  readonly signature: string;
}

/** Rubrikerna (steg 1). `pair`: enhetens id är "pair" eller saknas. */
export function readSignedHeaders(req: Request, opts: { pair?: boolean } = {}): SignedHeaders {
  const deviceRaw = req.headers.get(HEADER_DEVICE)?.trim().toLowerCase() ?? "";
  const tsRaw = req.headers.get(HEADER_TIMESTAMP)?.trim() ?? "";
  const nonce = req.headers.get(HEADER_NONCE)?.trim() ?? "";
  const signature = req.headers.get(HEADER_SIGNATURE)?.trim() ?? "";
  const deviceId = opts.pair ? "pair" : deviceRaw;
  if (opts.pair ? deviceRaw !== "" && deviceRaw !== "pair" : !isUuid(deviceId)) {
    throw new KioskHttpError(400, "Enhetens id saknas eller är ogiltigt.");
  }
  if (!/^[0-9]{10,16}$/.test(tsRaw)) throw new KioskHttpError(400, "Tidpunkten saknas.");
  if (!NONCE_PATTERN.test(nonce)) throw new KioskHttpError(400, "Nonce saknas eller är ogiltig.");
  if (signature === "") throw new KioskHttpError(400, "Signaturen saknas.");
  return { deviceId, ts: Number(tsRaw), tsRaw, nonce, signature };
}

/** Steg 2: klockan. 401 med serverTime när skillnaden är för stor. */
export function checkSkew(ts: number, now: number): void {
  if (Math.abs(now - ts) > MAX_SKEW_MS) {
    throw new KioskHttpError(401, CLOCK_MESSAGE, { code: "clock", serverTime: now });
  }
}

/** Den signerade texten för anropet. */
export function canonicalFor(req: Request, headers: SignedHeaders, body: Uint8Array): string {
  return canonical({
    method: req.method,
    pathAndQuery: pathAndQueryOf(req.url),
    ts: headers.tsRaw,
    nonce: headers.nonce,
    bodySha256: sha256Hex(body),
    deviceId: headers.deviceId,
  });
}

function retryAfter(ms: number): Record<string, string> {
  return { "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) };
}

/** Räknar ett anrop; över gränsen: 429. */
export async function consumeOrThrow(
  limiter: RateLimiter,
  entries: Parameters<RateLimiter["consume"]>[0],
): Promise<void> {
  const decision = await limiter.consume(entries);
  if (!decision.allowed) {
    throw new KioskHttpError(429, RATE_MESSAGE, {}, retryAfter(decision.retryAfterMs));
  }
}

/** Steg 1–7. Kastar KioskHttpError. */
export async function authenticateDevice(
  req: Request,
  rawBody: Uint8Array,
  opts: { requireConfirmed: boolean },
  deps: KioskAuthDeps,
): Promise<AuthenticatedDevice> {
  const headers = readSignedHeaders(req);
  const ip = clientIp(req.headers);
  await consumeOrThrow(deps.limiter, [ipLimit(ip)]);
  const now = deps.now();
  checkSkew(headers.ts, now);

  const device = await deps.store.loadDevice(headers.deviceId);
  if (
    !device ||
    device.revokedAt !== null ||
    device.orgArchived ||
    device.orgDemo ||
    device.machineArchived
  ) {
    throw new KioskHttpError(401, UNKNOWN_DEVICE_MESSAGE, { code: "unknown_device" });
  }

  if (!verifySignature(device.publicKey, canonicalFor(req, headers, rawBody), headers.signature)) {
    const decision = await deps.limiter.consume([badSignatureLimit(ip)]);
    if (!decision.allowed) {
      throw new KioskHttpError(429, RATE_MESSAGE, {}, retryAfter(decision.retryAfterMs));
    }
    throw new KioskHttpError(401, BAD_SIGNATURE_MESSAGE, { code: "bad_signature" });
  }

  const fresh = await deps.store.consumeNonce(
    device.id,
    headers.nonce,
    new Date(headers.ts + NONCE_TTL_MS),
  );
  if (!fresh) throw new KioskHttpError(401, REPLAY_MESSAGE, { code: "replay" });

  await consumeOrThrow(deps.limiter, [deviceLimit(device.id)]);

  if (opts.requireConfirmed && device.confirmedAt === null) {
    throw new KioskHttpError(403, UNCONFIRMED_MESSAGE, { code: "unconfirmed" });
  }
  return {
    device,
    orgId: device.organizationId,
    machineId: device.machineId,
    dataSourceId: device.dataSourceId,
    sourceMachineId: device.sourceMachineId,
  };
}

type Row = Record<string, unknown>;

function dateOrNull(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d : null;
}

/** Enhetens rad ur databasen (systemrollen). */
export async function loadKioskDevice(db: Db | Tx, id: string): Promise<KioskDeviceRow | null> {
  if (!isUuid(id)) return null;
  const [r] = Array.from(
    await db.execute(
      sql`select d.id::text as id, d.organization_id::text as organization_id,
                 d.machine_id::text as machine_id, d.data_source_id::text as data_source_id,
                 d.source_machine_id::text as source_machine_id, d.public_key,
                 d.confirmed_at, d.revoked_at, d.last_seq, d.applied_revision,
                 o.archived_at is not null as org_archived, o.is_demo as org_demo,
                 m.archived_at is not null as machine_archived, m.code as machine_code,
                 m.name as machine_name
          from public.kiosk_devices d
          join public.organizations o on o.id = d.organization_id
          join public.machines m on m.organization_id = d.organization_id and m.id = d.machine_id
          where d.id = ${id}::uuid`,
    ),
  ) as Row[];
  if (!r) return null;
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    machineId: String(r.machine_id),
    dataSourceId: String(r.data_source_id),
    sourceMachineId: String(r.source_machine_id),
    publicKey: r.public_key as Uint8Array,
    confirmedAt: dateOrNull(r.confirmed_at),
    revokedAt: dateOrNull(r.revoked_at),
    orgArchived: r.org_archived === true,
    orgDemo: r.org_demo === true,
    machineArchived: r.machine_archived === true,
    machineCode: String(r.machine_code),
    machineName: String(r.machine_name),
    lastSeq: Number(r.last_seq ?? 0),
    appliedRevision: r.applied_revision === null ? null : Number(r.applied_revision),
  };
}

/** Databasens auth-lager. */
export function dbKioskAuthStore(db: Db): KioskAuthStore {
  return {
    loadDevice: (id) => loadKioskDevice(db, id),
    async consumeNonce(deviceId, nonce, expiresAt) {
      const rows = Array.from(
        await db.execute(
          sql`insert into private.kiosk_nonces (device_id, nonce, expires_at)
              values (${deviceId}::uuid, ${nonce}, ${expiresAt.toISOString()}::timestamptz)
              on conflict do nothing
              returning 1 as ok`,
        ),
      );
      return rows.length === 1;
    },
  };
}

export function defaultAuthDeps(db: Db): KioskAuthDeps {
  return { store: dbKioskAuthStore(db), limiter: automatLimiter, now: () => Date.now() };
}
