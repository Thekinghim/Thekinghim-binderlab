/**
 * Bygger små APK:er för testerna av ./apk.ts (inga riktiga APK-filer i repot): en binär
 * AndroidManifest.xml (strängpool i UTF-8 eller UTF-16, resurskarta, <manifest> med package,
 * versionCode och versionName), en ZIP med manifestet (lagrat eller packat) och ett
 * APK-signaturblock (v2 eller v3) med ett låtsascertifikat. Signaturerna är inte riktiga.
 */

import { deflateRawSync } from "node:zlib";

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

function stringPool(strings: string[], utf8: boolean): Buffer {
  const datas: Buffer[] = [];
  const offsets: number[] = [];
  let pos = 0;
  for (const s of strings) {
    offsets.push(pos);
    let d: Buffer;
    if (utf8) {
      const bytes = Buffer.from(s, "utf8");
      d = Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
    } else {
      d = Buffer.concat([u16(s.length), Buffer.from(s, "utf16le"), u16(0)]);
    }
    datas.push(d);
    pos += d.length;
  }
  let body = Buffer.concat(datas);
  while (body.length % 4 !== 0) body = Buffer.concat([body, Buffer.from([0])]);
  const headerSize = 28;
  const stringsStart = headerSize + strings.length * 4;
  const size = stringsStart + body.length;
  return Buffer.concat([
    u16(0x0001),
    u16(headerSize),
    u32(size),
    u32(strings.length),
    u32(0),
    u32(utf8 ? 0x100 : 0),
    u32(stringsStart),
    u32(0),
    ...offsets.map(u32),
    body,
  ]);
}

function attribute(ns: number, name: number, raw: number, type: number, data: number): Buffer {
  return Buffer.concat([u32(ns), u32(name), u32(raw), u16(8), Buffer.from([0, type]), u32(data)]);
}

export interface ManifestSpec {
  packageName: string;
  versionCode: number;
  versionName: string;
  /** Strängpoolen i UTF-16 (som aapt) i stället för UTF-8. */
  utf16?: boolean;
  /** Första elementet heter något annat (för feltester). */
  rootName?: string;
}

/** En binär AndroidManifest.xml med <manifest package versionCode versionName>. */
export function buildBinaryManifest(spec: ManifestSpec): Buffer {
  // Resurskartan täcker de första strängarna: versionCode, versionName.
  const strings = [
    "versionCode",
    "versionName",
    "android",
    "http://schemas.android.com/apk/res/android",
    "package",
    spec.rootName ?? "manifest",
    spec.packageName,
    spec.versionName,
  ];
  const pool = stringPool(strings, !spec.utf16);
  const resMap = Buffer.concat([u16(0x0180), u16(8), u32(8 + 8), u32(0x0101021b), u32(0x0101021c)]);
  const NONE = 0xffffffff;
  const attrs = [
    attribute(3, 0, NONE, 0x10, spec.versionCode),
    attribute(3, 1, 7, 0x03, 7),
    attribute(NONE, 4, 6, 0x03, 6),
  ];
  const ext = Buffer.concat([
    u32(NONE),
    u32(5),
    u16(20),
    u16(20),
    u16(attrs.length),
    u16(0),
    u16(0),
    u16(0),
    ...attrs,
  ]);
  const element = Buffer.concat([
    u16(0x0102),
    u16(16),
    u32(16 + ext.length),
    u32(1),
    u32(NONE),
    ext,
  ]);
  const body = Buffer.concat([pool, resMap, element]);
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body]);
}

function lp(...parts: Buffer[]): Buffer {
  const b = Buffer.concat(parts);
  return Buffer.concat([u32(b.length), b]);
}

/** Ett APK-signaturblock med en signerare och ett certifikat. */
export function buildSigningBlock(cert: Buffer, scheme: "v2" | "v3" = "v2"): Buffer {
  const digests = lp(lp(u32(0x0103), lp(Buffer.alloc(32, 7))));
  const certs = lp(lp(cert));
  const signedData =
    scheme === "v3" ? lp(digests, certs, u32(24), u32(0x7fffffff), lp()) : lp(digests, certs, lp());
  const signer = lp(
    signedData,
    ...(scheme === "v3" ? [u32(24), u32(0x7fffffff)] : []),
    lp(),
    lp(Buffer.alloc(65, 4)),
  );
  const value = lp(signer);
  const id = scheme === "v3" ? 0xf05368c0 : 0x7109871a;
  const pair = Buffer.concat([u64(4 + value.length), u32(id), value]);
  // Ett annat par först (som verity-utfyllnad i riktiga APK:er).
  const padding = Buffer.concat([u64(4 + 8), u32(0x42726577), Buffer.alloc(8)]);
  const pairs = Buffer.concat([padding, pair]);
  const size = pairs.length + 8 + 16;
  return Buffer.concat([u64(size), pairs, u64(size), Buffer.from("APK Sig Block 42", "latin1")]);
}

export interface ApkSpec extends ManifestSpec {
  /** Signerarens certifikat (DER; här bara bytes). */
  cert: Buffer;
  scheme?: "v2" | "v3";
  /** Packa manifestet (deflate) i stället för att lagra det. */
  deflate?: boolean;
  /** Ingen signatur alls (v1-signerad eller osignerad APK). */
  unsigned?: boolean;
  /** Utan AndroidManifest.xml. */
  noManifest?: boolean;
}

/** En minimal APK: classes.dex (tom), AndroidManifest.xml, signaturblocket och katalogen. */
export function buildApk(spec: ApkSpec): Buffer {
  const files: { name: string; data: Buffer }[] = [
    { name: "classes.dex", data: Buffer.from("dex\n035\0") },
  ];
  if (!spec.noManifest)
    files.push({ name: "AndroidManifest.xml", data: buildBinaryManifest(spec) });
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const method = spec.deflate ? 8 : 0;
    const comp = method === 8 ? deflateRawSync(f.data) : f.data;
    const name = Buffer.from(f.name, "utf8");
    const local = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(method),
      u16(0),
      u16(0),
      u32(0),
      u32(comp.length),
      u32(f.data.length),
      u16(name.length),
      u16(0),
      name,
      comp,
    ]);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(method),
        u16(0),
        u16(0),
        u32(0),
        u32(comp.length),
        u32(f.data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        name,
      ]),
    );
    locals.push(local);
    offset += local.length;
  }
  const block = spec.unsigned ? Buffer.alloc(0) : buildSigningBlock(spec.cert, spec.scheme);
  const cd = Buffer.concat(central);
  const cdOffset = offset + block.length;
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(files.length),
    u16(files.length),
    u32(cd.length),
    u32(cdOffset),
    u16(0),
  ]);
  return Buffer.concat([...locals, block, cd, eocd]);
}
