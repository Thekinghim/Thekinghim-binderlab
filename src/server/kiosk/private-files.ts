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
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const KIOSK_APK_BUCKET = "kiosk-apk";
export const KIOSK_UPLOADS_BUCKET = "kiosk-device-uploads";
export type KioskPrivateBucket = typeof KIOSK_APK_BUCKET | typeof KIOSK_UPLOADS_BUCKET;

type Env = Readonly<Record<string, string | undefined>>;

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
  /** Bara local-läget och testerna: lägg en fil (som en uppladdning hade gjort). */
  put?(bucket: KioskPrivateBucket, storagePath: string, bytes: Uint8Array): Promise<void>;
}

// Samma form som private.storage_path_org(): "{uuid}/…" med säkra tecken.
const PATH_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,199})+$/;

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

  async put(bucket: KioskPrivateBucket, storagePath: string, bytes: Uint8Array): Promise<void> {
    const full = this.file(bucket, storagePath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, bytes);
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
    const { data, error } = await this.client.storage
      .from(bucket)
      .createSignedUploadUrl(storagePath, { upsert: true });
    if (error || !data)
      throw new Error(`Kunde inte skapa uppladdningsadressen: ${error?.message ?? "okänt"}`);
    const now = opts.now ?? Date.now();
    return {
      url: data.signedUrl,
      method: "PUT",
      headers: { "content-type": opts.contentType, "x-upsert": "true" },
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
