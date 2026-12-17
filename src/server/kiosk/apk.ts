/**
 * Läser det appversionerna behöver ur en APK (Appversioner, ./releases.ts): paketnamnet,
 * versionCode och versionName ur den binära AndroidManifest.xml, och sha256 av signerarens
 * certifikat (DER) ur APK-signaturblocket (schema v3, annars v2). Ren kod utan beroenden
 * utöver node:zlib och node:crypto; testerna bygger egna små APK:er (./testing/apk-builder.ts).
 *
 * Bara det som behövs tolkas, och allt kontrolleras mot filens längd: en trasig eller fientlig
 * fil ger ett ApkError med svensk text, aldrig en läsning utanför bufferten.
 *
 * Signaturen kontrolleras INTE kryptografiskt här: Android gör det vid installationen, och
 * automaten jämför certifikatets sha256 med sin egen signerare innan den installerar
 * (docs/automat-api.md B.7). Servern visar signeraren och nekar en ny signerare utan ett ja.
 */

import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

export class ApkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApkError";
  }
}

export interface ApkInfo {
  readonly packageName: string;
  readonly versionCode: number;
  readonly versionName: string;
  /** sha256 (gemener, hex) av första signerarens certifikat (DER). */
  readonly signerSha256: string;
  /** Vilket signaturschema certifikatet lästes ur. */
  readonly signatureScheme: "v2" | "v3";
  /** sha256 (gemener, hex) av hela filen. */
  readonly sha256: string;
  readonly sizeBytes: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const APK_SIG_MAGIC = "APK Sig Block 42";
export const APK_SIGNATURE_SCHEME_V2_ID = 0x7109871a;
export const APK_SIGNATURE_SCHEME_V3_ID = 0xf05368c0;

/** Resurs-id:n för android:versionCode och android:versionName. */
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

class Reader {
  constructor(
    readonly buf: Buffer,
    readonly start = 0,
    readonly end = buf.length,
  ) {
    if (start < 0 || end > buf.length || start > end) throw new ApkError("Filen är trasig.");
  }
  check(off: number, n: number): void {
    if (!Number.isInteger(off) || off < this.start || n < 0 || off + n > this.end) {
      throw new ApkError("Filen är trasig.");
    }
  }
  u8(off: number): number {
    this.check(off, 1);
    return this.buf.readUInt8(off);
  }
  u16(off: number): number {
    this.check(off, 2);
    return this.buf.readUInt16LE(off);
  }
  u32(off: number): number {
    this.check(off, 4);
    return this.buf.readUInt32LE(off);
  }
  u64(off: number): number {
    this.check(off, 8);
    const v = this.buf.readBigUInt64LE(off);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ApkError("Filen är trasig.");
    return Number(v);
  }
  slice(off: number, n: number): Buffer {
    this.check(off, n);
    return this.buf.subarray(off, off + n);
  }
}

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------

interface ZipLayout {
  readonly cdOffset: number;
  readonly cdSize: number;
  readonly entries: number;
}

function zipLayout(r: Reader): ZipLayout {
  const buf = r.buf;
  const min = Math.max(0, buf.length - (0xffff + 22));
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = r.u16(i + 20);
    if (i + 22 + commentLen !== buf.length) continue;
    const entries = r.u16(i + 10);
    const cdSize = r.u32(i + 12);
    const cdOffset = r.u32(i + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new ApkError("ZIP64 stöds inte.");
    }
    if (cdOffset + cdSize > i) throw new ApkError("Filen är trasig.");
    return { cdOffset, cdSize, entries };
  }
  throw new ApkError("Filen är inte en APK (ingen ZIP-katalog).");
}

/** Innehållet i en fil i ZIP:en, eller null. */
function zipEntry(r: Reader, layout: ZipLayout, wanted: string): Buffer | null {
  let off = layout.cdOffset;
  const end = layout.cdOffset + layout.cdSize;
  for (let n = 0; n < layout.entries && off < end; n += 1) {
    if (r.u32(off) !== CD_SIG) throw new ApkError("Filen är trasig.");
    const method = r.u16(off + 10);
    const compSize = r.u32(off + 20);
    const size = r.u32(off + 24);
    const nameLen = r.u16(off + 28);
    const extraLen = r.u16(off + 30);
    const commentLen = r.u16(off + 32);
    const localOff = r.u32(off + 42);
    const name = r.slice(off + 46, nameLen).toString("utf8");
    off += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if (r.u32(localOff) !== LOCAL_SIG) throw new ApkError("Filen är trasig.");
    const lNameLen = r.u16(localOff + 26);
    const lExtraLen = r.u16(localOff + 28);
    const data = r.slice(localOff + 30 + lNameLen + lExtraLen, compSize);
    if (size > MAX_MANIFEST_BYTES) throw new ApkError(`${wanted} är för stor.`);
    if (method === 0) return Buffer.from(data);
    if (method === 8) {
      try {
        const out = inflateRawSync(data, { maxOutputLength: MAX_MANIFEST_BYTES });
        return out;
      } catch {
        throw new ApkError(`${wanted} gick inte att packa upp.`);
      }
    }
    throw new ApkError(`${wanted} är packad på ett sätt som inte stöds.`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Binär AndroidManifest.xml
// ---------------------------------------------------------------------------

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const UTF8_FLAG = 0x100;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const NO_INDEX = 0xffffffff;

function readStringPool(r: Reader, chunk: number): string[] {
  const headerSize = r.u16(chunk + 2);
  const size = r.u32(chunk + 4);
  const count = r.u32(chunk + 8);
  const flags = r.u32(chunk + 16);
  const stringsStart = r.u32(chunk + 20);
  if (count > 200_000) throw new ApkError("Manifestet är trasigt.");
  const utf8 = (flags & UTF8_FLAG) !== 0;
  const out: string[] = [];
  const base = chunk + stringsStart;
  const limit = chunk + size;
  for (let i = 0; i < count; i += 1) {
    let p = base + r.u32(chunk + headerSize + i * 4);
    if (p >= limit) throw new ApkError("Manifestet är trasigt.");
    if (utf8) {
      // Längden i tecken (hoppas över), sedan längden i byte.
      let n = r.u8(p);
      p += n & 0x80 ? 2 : 1;
      n = r.u8(p);
      if (n & 0x80) {
        n = ((n & 0x7f) << 8) | r.u8(p + 1);
        p += 2;
      } else p += 1;
      out.push(r.slice(p, n).toString("utf8"));
    } else {
      let n = r.u16(p);
      if (n & 0x8000) {
        n = ((n & 0x7fff) << 16) | r.u16(p + 2);
        p += 4;
      } else p += 2;
      out.push(r.slice(p, n * 2).toString("utf16le"));
    }
  }
  return out;
}

interface ManifestInfo {
  readonly packageName: string;
  readonly versionCode: number;
  readonly versionName: string;
}

/** Paketnamnet och versionen ur en binär AndroidManifest.xml. */
export function parseBinaryManifest(bytes: Uint8Array): ManifestInfo {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new Reader(buf);
  if (r.u16(0) !== RES_XML_TYPE) throw new ApkError("AndroidManifest.xml är inte binär XML.");
  const total = Math.min(r.u32(4), buf.length);
  let off = r.u16(2);
  let strings: string[] = [];
  let resMap: number[] = [];
  while (off + 8 <= total) {
    const type = r.u16(off);
    const headerSize = r.u16(off + 2);
    const size = r.u32(off + 4);
    if (size < 8 || off + size > total) throw new ApkError("Manifestet är trasigt.");
    if (type === RES_STRING_POOL_TYPE) {
      strings = readStringPool(new Reader(buf, off, off + size), off);
    } else if (type === RES_XML_RESOURCE_MAP_TYPE) {
      const n = (size - headerSize) / 4;
      resMap = [];
      for (let i = 0; i < n; i += 1) resMap.push(r.u32(off + headerSize + i * 4));
    } else if (type === RES_XML_START_ELEMENT_TYPE) {
      const ext = off + headerSize;
      const nameIdx = r.u32(ext + 4);
      if (strings[nameIdx] !== "manifest") {
        throw new ApkError("Manifestet börjar inte med <manifest>.");
      }
      const attrStart = r.u16(ext + 8);
      const attrSize = r.u16(ext + 10);
      const attrCount = r.u16(ext + 12);
      let pkg: string | null = null;
      let code: number | null = null;
      let name: string | null = null;
      for (let i = 0; i < attrCount; i += 1) {
        const a = ext + attrStart + i * attrSize;
        const aName = r.u32(a + 4);
        const raw = r.u32(a + 8);
        const dataType = r.u8(a + 15);
        const data = r.u32(a + 16);
        const resId = aName < resMap.length ? resMap[aName] : undefined;
        const attrName = strings[aName] ?? "";
        const str = (idx: number) =>
          idx !== NO_INDEX && idx < strings.length ? strings[idx]! : null;
        if (resId === ATTR_VERSION_CODE || (resId === undefined && attrName === "versionCode")) {
          if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) code = data;
          else if (dataType === TYPE_STRING && /^[0-9]{1,10}$/.test(str(raw) ?? ""))
            code = Number(str(raw));
        } else if (
          resId === ATTR_VERSION_NAME ||
          (resId === undefined && attrName === "versionName")
        ) {
          name = str(raw) ?? (dataType === TYPE_STRING ? str(data) : null);
        } else if (attrName === "package" && resId === undefined) {
          pkg = str(raw) ?? (dataType === TYPE_STRING ? str(data) : null);
        }
      }
      if (!pkg) throw new ApkError("Paketnamnet saknas i manifestet.");
      if (code === null || code < 1 || code > 2_100_000_000) {
        throw new ApkError("versionCode saknas i manifestet.");
      }
      return {
        packageName: pkg,
        versionCode: code,
        versionName: (name ?? String(code)).slice(0, 40),
      };
    }
    off += size;
  }
  throw new ApkError("Manifestet saknar <manifest>.");
}

// ---------------------------------------------------------------------------
// APK-signaturblocket (v2/v3)
// ---------------------------------------------------------------------------

/** Ett värde med 4 byte längd före; svarar [start, slut). */
function lengthPrefixed(r: Reader, off: number, end: number): [number, number] {
  const n = r.u32(off);
  const s = off + 4;
  if (s + n > end) throw new ApkError("Signaturen är trasig.");
  return [s, s + n];
}

/** Första certifikatet (DER) hos första signeraren i ett v2- eller v3-block. */
function firstCertificate(r: Reader, start: number, end: number): Buffer {
  const [signersS, signersE] = lengthPrefixed(r, start, end);
  const [signerS, signerE] = lengthPrefixed(r, signersS, signersE);
  const [signedS, signedE] = lengthPrefixed(r, signerS, signerE);
  const [, digestsE] = lengthPrefixed(r, signedS, signedE);
  const [certsS, certsE] = lengthPrefixed(r, digestsE, signedE);
  const [certS, certE] = lengthPrefixed(r, certsS, certsE);
  if (certE - certS < 16) throw new ApkError("Signerarens certifikat saknas.");
  return r.slice(certS, certE - certS);
}

/** Certifikatet ur APK-signaturblocket före ZIP-katalogen. */
function signerCertificate(r: Reader, layout: ZipLayout): { der: Buffer; scheme: "v2" | "v3" } {
  const cd = layout.cdOffset;
  if (cd < 32 || r.slice(cd - 16, 16).toString("latin1") !== APK_SIG_MAGIC) {
    throw new ApkError("APK:n saknar signatur (v2/v3). Bygg den med apksigner eller Gradle.");
  }
  const size = r.u64(cd - 24);
  const blockStart = cd - size - 8;
  if (blockStart < 0 || r.u64(blockStart) !== size) throw new ApkError("Signaturen är trasig.");
  const found = new Map<number, [number, number]>();
  let off = blockStart + 8;
  const pairsEnd = cd - 24;
  while (off < pairsEnd) {
    const len = r.u64(off);
    if (len < 4 || off + 8 + len > pairsEnd) throw new ApkError("Signaturen är trasig.");
    const id = r.u32(off + 8);
    found.set(id, [off + 12, off + 8 + len]);
    off += 8 + len;
  }
  const v3 = found.get(APK_SIGNATURE_SCHEME_V3_ID);
  if (v3) return { der: firstCertificate(r, v3[0], v3[1]), scheme: "v3" };
  const v2 = found.get(APK_SIGNATURE_SCHEME_V2_ID);
  if (v2) return { der: firstCertificate(r, v2[0], v2[1]), scheme: "v2" };
  throw new ApkError("APK:n saknar signatur (v2/v3). Bygg den med apksigner eller Gradle.");
}

/** Allt appversionerna behöver ur filen. Kastar ApkError. */
export function inspectApk(bytes: Uint8Array): ApkInfo {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 100) throw new ApkError("Filen är för liten för att vara en APK.");
  const r = new Reader(buf);
  const layout = zipLayout(r);
  const manifest = zipEntry(r, layout, "AndroidManifest.xml");
  if (!manifest) throw new ApkError("AndroidManifest.xml saknas i filen.");
  const info = parseBinaryManifest(manifest);
  const cert = signerCertificate(r, layout);
  return {
    ...info,
    signerSha256: createHash("sha256").update(cert.der).digest("hex"),
    signatureScheme: cert.scheme,
    sha256: createHash("sha256").update(buf).digest("hex"),
    sizeBytes: buf.length,
  };
}
