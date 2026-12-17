/**
 * Privata filer för Binderlab Automat: appens APK-filer (bucket 'kiosk-apk') och automatens
 * loggar och skärmbilder ('kiosk-device-uploads'). Ingen fil går genom en route-kropp på
 * Vercel: webbläsaren och automaten laddar upp direkt till lagringen med en kortlivad signerad
 * adress, och automaten hämtar APK:n med en signerad adress.
 *
 * - supabase (standard i preview och production): Supabase Storage med systemnyckeln
 *   (createSignedUploadUrl / createSignedUrl / download).
 * - local (standard i development): disk under .data/kiosk-private. Adresserna går då till
 *   appens egen route /api/automat/v1/filer?t=<token> (HMAC-signerad, kortlivad), som bara
 *   svarar i local-läget. En riktig automat kan inte nå den; provas mot supabase-läget.
 *
 * Testerna använder en egen katalog (KIOSK_PRIVATE_STORAGE_DIR) eller ett eget lager i deps.
 */

import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const KIOSK_APK_BUCKET = "kiosk-apk";
export const KIOSK_UPLOADS_BUCKET = "kiosk-device-uploads";
export type KioskPrivateBucket = typeof KIOSK_APK_BUCKET | typeof KIOSK_UPLOADS_BUCKET;

type Env = Readonly<Record<string, string | undefined>>;

/** Filen finns redan och får inte skrivas över (en APK). */
export class FileExistsError extends Error {
  constructor() {
    super("Filen finns redan.");
    this.name = "FileExistsError";
  }
}

export interface SignedUpload {
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Record<string, string>;
  /** ms sedan 1970. */
  readonly expiresAt: number;
}

export interface SignedDownload {
  readonly url: string;
  readonly expiresAt: number;
}

export interface PrivateFileStore {
  readonly kind: "local" | "supabase";
  signedUpload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { contentType: string; expiresInS: number; now?: number },
  ): Promise<SignedUpload>;
  signedDownload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { expiresInS: number; now?: number; downloadName?: string },
  ): Promise<SignedDownload>;
  /** Filen, eller null om den inte finns. */
  get(bucket: KioskPrivateBucket, storagePath: string): Promise<Uint8Array | null>;
  /** Filens första n byte (högst), eller null om den inte finns. Hämtar inte hela filen. */
  prefix(bucket: KioskPrivateBucket, storagePath: string, n: number): Promise<Uint8Array | null>;
  /** Bara local-läget och testerna: lägg en fil (som en uppladdning hade gjort). */
  put?(bucket: KioskPrivateBucket, storagePath: string, bytes: Uint8Array): Promise<void>;
}

// Samma form som private.storage_path_org(): "{uuid}/…" med säkra tecken.
const PATH_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,199})+$/;

/**
 * En APK skrivs en gång: adressen får inte ersätta en fil som redan finns (versionen har sparat
 * filens sha256). Automatens loggar och skärmbilder får skrivas om (automaten försöker igen).
 */
export function mayOverwrite(bucket: KioskPrivateBucket): boolean {
  return bucket !== KIOSK_APK_BUCKET;
}

export function assertPrivatePath(storagePath: string): void {
  if (!PATH_RE.test(storagePath) || storagePath.includes("..")) {
    throw new RangeError(`Ogiltig sökväg: ${storagePath}`);
  }
}

export function kioskPrivateStoreKind(env: Env = process.env): "local" | "supabase" {
  const v = (env.KIOSK_PRIVATE_STORAGE ?? env.KIOSK_MEDIA_STORAGE ?? "").trim().toLowerCase();
  if (v === "local" || v === "supabase") return v;
  return (env.APP_ENV ?? "development") === "development" ? "local" : "supabase";
}

// ---------------------------------------------------------------------------
// local: disk + HMAC-signerade adresser till /api/automat/v1/filer
// ---------------------------------------------------------------------------

/** Nyckeln för de lokala adresserna (en ny per process om ingen är satt). */
let processSecret: Buffer | null = null;
function localSecret(env: Env): Buffer {
  const fromEnv = env.KIOSK_LOCAL_FILES_SECRET?.trim();
  if (fromEnv && fromEnv.length >= 16) return Buffer.from(fromEnv, "utf8");
  processSecret ??= randomBytes(32);
  return processSecret;
}

interface LocalToken {
  b: KioskPrivateBucket;
  p: string;
  m: "GET" | "PUT";
  e: number;
  n?: string;
}

function signToken(t: LocalToken, env: Env): string {
  const body = Buffer.from(JSON.stringify(t), "utf8").toString("base64url");
  const mac = createHmac("sha256", localSecret(env)).update(body).digest("base64url");
  return `${body}.${mac}`;
}

/** Den lokala adressens innehåll, eller null (fel signatur, gått ut, fel form). */
export function verifyLocalToken(
  token: string,
  now: number,
  env: Env = process.env,
): LocalToken | null {
  const [body, mac] = token.split(".");
  if (!body || !mac || body.length > 2000) return null;
  const want = createHmac("sha256", localSecret(env)).update(body).digest();
  let got: Buffer;
  try {
    got = Buffer.from(mac, "base64url");
  } catch {
    return null;
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as LocalToken;
    if (t.e < now) return null;
    if (t.b !== KIOSK_APK_BUCKET && t.b !== KIOSK_UPLOADS_BUCKET) return null;
    if (t.m !== "GET" && t.m !== "PUT") return null;
    assertPrivatePath(t.p);
    return t;
  } catch {
    return null;
  }
}

export class LocalPrivateFileStore implements PrivateFileStore {
  readonly kind = "local" as const;
  readonly root: string;

  constructor(
    root: string,
    private readonly env: Env = process.env,
  ) {
    this.root = path.resolve(/*turbopackIgnore: true*/ root);
  }

  private file(bucket: KioskPrivateBucket, storagePath: string): string {
    assertPrivatePath(storagePath);
    const full = path.resolve(this.root, bucket, ...storagePath.split("/"));
    if (!full.startsWith(path.resolve(this.root, bucket) + path.sep)) {
      throw new RangeError(`Ogiltig sökväg: ${storagePath}`);
    }
    return full;
  }

  private url(t: LocalToken): string {
    const app = (this.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
    return `${app}/api/automat/v1/filer?t=${signToken(t, this.env)}`;
  }

  async signedUpload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { contentType: string; expiresInS: number; now?: number },
  ): Promise<SignedUpload> {
    assertPrivatePath(storagePath);
    const expiresAt = (opts.now ?? Date.now()) + opts.expiresInS * 1000;
    return {
      url: this.url({ b: bucket, p: storagePath, m: "PUT", e: expiresAt }),
      method: "PUT",
      headers: { "content-type": opts.contentType },
      expiresAt,
    };
  }

  async signedDownload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { expiresInS: number; now?: number; downloadName?: string },
  ): Promise<SignedDownload> {
    assertPrivatePath(storagePath);
    const expiresAt = (opts.now ?? Date.now()) + opts.expiresInS * 1000;
    return {
      url: this.url({ b: bucket, p: storagePath, m: "GET", e: expiresAt, n: opts.downloadName }),
      expiresAt,
    };
  }

  async get(bucket: KioskPrivateBucket, storagePath: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.file(bucket, storagePath)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async prefix(
    bucket: KioskPrivateBucket,
    storagePath: string,
    n: number,
  ): Promise<Uint8Array | null> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(this.file(bucket, storagePath), "r");
      const buf = Buffer.alloc(Math.max(0, n));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return new Uint8Array(buf.subarray(0, bytesRead));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    } finally {
      await fh?.close();
    }
  }

  /** Lägger filen. En APK som redan finns skrivs inte över (FileExistsError). */
  async put(bucket: KioskPrivateBucket, storagePath: string, bytes: Uint8Array): Promise<void> {
    const full = this.file(bucket, storagePath);
    await mkdir(path.dirname(full), { recursive: true });
    try {
      await writeFile(full, bytes, { flag: mayOverwrite(bucket) ? "w" : "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FileExistsError();
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// supabase
// ---------------------------------------------------------------------------

/** Supabase ger en signerad uppladdningsadress som gäller i 2 timmar. */
const SUPABASE_UPLOAD_TTL_S = 2 * 3600;

export class SupabasePrivateFileStore implements PrivateFileStore {
  readonly kind = "supabase" as const;

  constructor(private readonly client: SupabaseClient) {}

  async signedUpload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { contentType: string; expiresInS: number; now?: number },
  ): Promise<SignedUpload> {
    assertPrivatePath(storagePath);
    // Supabase låter uppladdningsadressen gälla i 2 timmar; en APK-adress får därför aldrig
    // kunna ersätta filen efter att versionen sparat dess sha256 (upsert av).
    const upsert = mayOverwrite(bucket);
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUploadUrl(storagePath, { upsert });
    if (error || !data)
      throw new Error(`Kunde inte skapa uppladdningsadressen: ${error?.message ?? "okänt"}`);
    const now = opts.now ?? Date.now();
    return {
      url: data.signedUrl,
      method: "PUT",
      headers: upsert
        ? { "content-type": opts.contentType, "x-upsert": "true" }
        : { "content-type": opts.contentType },
      // Adressen gäller längre hos Supabase; vi lovar bara det kortare.
      expiresAt: now + Math.min(opts.expiresInS, SUPABASE_UPLOAD_TTL_S - 60) * 1000,
    };
  }

  async signedDownload(
    bucket: KioskPrivateBucket,
    storagePath: string,
    opts: { expiresInS: number; now?: number; downloadName?: string },
  ): Promise<SignedDownload> {
    assertPrivatePath(storagePath);
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUrl(
        storagePath,
        opts.expiresInS,
        opts.downloadName ? { download: opts.downloadName } : {},
      );
    if (error || !data)
      throw new Error(`Kunde inte skapa hämtadressen: ${error?.message ?? "okänt"}`);
    return { url: data.signedUrl, expiresAt: (opts.now ?? Date.now()) + opts.expiresInS * 1000 };
  }

  async get(bucket: KioskPrivateBucket, storagePath: string): Promise<Uint8Array | null> {
    assertPrivatePath(storagePath);
    const { data, error } = await this.client.storage.from(bucket).download(storagePath);
    if (error || !data) {
      const status = String(
        (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
          (error as { status?: unknown } | null)?.status ??
          "",
      );
      if (status === "404" || status === "400" || /not.?found/i.test(error?.message ?? ""))
        return null;
      throw new Error(`Kunde inte läsa filen: ${error?.message ?? "saknas"}`);
    }
    return new Uint8Array(await data.arrayBuffer());
  }

  async prefix(
    bucket: KioskPrivateBucket,
    storagePath: string,
    n: number,
  ): Promise<Uint8Array | null> {
    const { url } = await this.signedDownload(bucket, storagePath, { expiresInS: 60 });
    const res = await fetch(url, {
      headers: { range: `bytes=0-${Math.max(0, n - 1)}` },
      cache: "no-store",
    });
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Kunde inte läsa filen: ${res.status}`);
    }
    // Svarar lagringen med hela filen (utan Range) läses ändå bara början.
    const reader = res.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const out = new Uint8Array(Math.max(0, n));
    let got = 0;
    try {
      while (got < out.length) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const take = Math.min(value.byteLength, out.length - got);
        out.set(value.subarray(0, take), got);
        got += take;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    return out.subarray(0, got);
  }
}

let cached: { key: string; store: PrivateFileStore } | null = null;

/** Lagret för privata filer (systemnyckeln i supabase-läget; disk lokalt). */
export function kioskPrivateStore(env: Env = process.env): PrivateFileStore {
  const kind = kioskPrivateStoreKind(env);
  const key = `${kind}:${env.KIOSK_PRIVATE_STORAGE_DIR ?? ""}:${env.SUPABASE_URL ?? ""}`;
  if (cached?.key === key) return cached.store;
  let store: PrivateFileStore;
  if (kind === "local") {
    store = new LocalPrivateFileStore(
      env.KIOSK_PRIVATE_STORAGE_DIR?.trim() || path.join(process.cwd(), ".data", "kiosk-private"),
      env,
    );
  } else {
    if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) {
      throw new Error("SUPABASE_URL och SUPABASE_SECRET_KEY krävs för automatens privata filer.");
    }
    store = new SupabasePrivateFileStore(
      createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      }),
    );
  }
  cached = { key, store };
  return store;
}
