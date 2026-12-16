/**
 * Signeringen mellan Binderlab Automat och servern (docs/automat-api.md). Ren kod utan
 * databas: används av servern (./auth.ts), av låtsasautomaten (./testing/fake-device.ts) och
 * av enhetstesterna.
 *
 * Varje anrop signeras med enhetens nyckel i Android Keystore: ECDSA P-256 med SHA-256
 * ("SHA256withECDSA", signaturen i DER). Ed25519 används inte: Keystore har det först i
 * API 33, automaten kör API 25. Den signerade texten (UTF-8, rader med "\n"):
 *
 *   BLA1
 *   <METOD, versaler>
 *   <sökväg + query, utan värd>
 *   <tidpunkt i ms>
 *   <nonce, 16–64 tecken [A-Za-z0-9_-]>
 *   <sha256 hex av kroppens bytes; sha256("") utan kropp>
 *   <enhetens id, eller "pair" för /pair>
 */

import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";

export const CANONICAL_VERSION = "BLA1";
/** Enhetens id i den signerade texten för /pair (enheten har inget id än). */
export const PAIR_DEVICE_ID = "pair";

export const HEADER_DEVICE = "x-automat-device";
export const HEADER_TIMESTAMP = "x-automat-timestamp";
export const HEADER_NONCE = "x-automat-nonce";
export const HEADER_SIGNATURE = "x-automat-signature";

export const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export interface CanonicalParts {
  readonly method: string;
  readonly pathAndQuery: string;
  readonly ts: string | number;
  readonly nonce: string;
  readonly bodySha256: string;
  readonly deviceId: string;
}

/** Den signerade texten. */
export function canonical(req: CanonicalParts): string {
  return [
    CANONICAL_VERSION,
    req.method.toUpperCase(),
    req.pathAndQuery,
    String(req.ts),
    req.nonce,
    req.bodySha256,
    req.deviceId,
  ].join("\n");
}

/** sha256 i hex. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Sökväg + query ur adressen (utan värd), som enheten signerar. */
export function pathAndQueryOf(url: string): string {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
}

/** Nyckeln om den är en EC P-256 i SPKI DER, annars null. */
export function p256KeyOf(spkiDer: Uint8Array): KeyObject | null {
  try {
    const key = createPublicKey({ key: Buffer.from(spkiDer), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return null;
    if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    return key;
  } catch {
    return null;
  }
}

/** Stämmer signaturen (base64, DER) för texten med nyckeln? Bara EC P-256 godtas. */
export function verifySignature(spkiDer: Uint8Array, text: string, sigB64: string): boolean {
  const key = p256KeyOf(spkiDer);
  if (!key) return false;
  if (typeof sigB64 !== "string" || !/^[A-Za-z0-9+/]{8,200}={0,2}$/.test(sigB64)) return false;
  try {
    return verify(
      "sha256",
      Buffer.from(text, "utf8"),
      { key, dsaEncoding: "der" },
      Buffer.from(sigB64, "base64"),
    );
  } catch {
    return false;
  }
}

/** Nyckelns fingeravtryck: sha256 (hex) av SPKI DER. */
export function fingerprint(spkiDer: Uint8Array): string {
  return sha256Hex(spkiDer);
}

/** Crockford base32 (utan I, L, O, U). */
export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Nyckelkoden som automaten och Binderlab visar vid kopplingen: de 6 första tecknen i
 * Crockford base32 av fingeravtrycket (de första 30 bitarna). Samma som
 * private.kiosk_key_code i databasen.
 */
export function keyCodeOf(fp: string): string {
  if (!/^[0-9a-f]{64}$/.test(fp)) throw new Error("Ogiltigt fingeravtryck.");
  const bits = Number.parseInt(fp.slice(0, 8), 16);
  let out = "";
  for (let i = 0; i < 6; i += 1) {
    out += CROCKFORD[Math.floor(bits / 2 ** (27 - 5 * i)) % 32];
  }
  return out;
}

/** Engångskodens längd: 8 tecken (40 bitar), visas som XXXX-XXXX. */
export const PAIRING_CODE_LENGTH = 8;

/** En ny slumpad engångskod (8 tecken Crockford base32, utan bindestreck). */
export function generatePairingCode(random: (n: number) => Uint8Array = randomBytes): string {
  const bytes = random(5);
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  let out = "";
  for (let i = PAIRING_CODE_LENGTH - 1; i >= 0; i -= 1) {
    out += CROCKFORD[Number((value >> BigInt(5 * i)) & 31n)];
  }
  return out;
}

/**
 * Koden som den skrevs (eller lästes i QR-koden) → normaliserad form, eller null.
 * Versaler, utan bindestreck och mellanslag; O → 0 och I/L → 1 (Crockford).
 */
export function normalizePairingCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (code.length !== PAIRING_CODE_LENGTH) return null;
  for (const c of code) if (!CROCKFORD.includes(c)) return null;
  return code;
}

/** XXXX-XXXX för att visa. */
export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Det som sparas i databasen: sha256 av den normaliserade koden. */
export function hashPairingCode(normalized: string): string {
  return sha256Hex(`binderlab-automat-pair:${normalized}`);
}

/** QR-kodens innehåll: appen öppnar kopplingen med adressen och koden ifyllda. */
export function pairingQrPayload(baseUrl: string, code: string): string {
  const u = new URLSearchParams({ u: baseUrl, c: code });
  return `binderlab-automat://pair?${u.toString()}`;
}
