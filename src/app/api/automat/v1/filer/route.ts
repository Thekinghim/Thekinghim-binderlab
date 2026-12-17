/**
 * GET och PUT /api/automat/v1/filer?t=<token>: bara lokalt (KIOSK_PRIVATE_STORAGE=local, standard
 * i development). Står i stället för Supabase Storages signerade adresser för automatens loggar
 * och skärmbilder och för APK-filerna (src/server/kiosk/private-files.ts). Token är
 * HMAC-signerad och kortlivad och anger bucket, sökväg och metod. I supabase-läget svarar den 404.
 */

import {
  FileExistsError,
  kioskPrivateStore,
  kioskPrivateStoreKind,
  verifyLocalToken,
} from "@/server/kiosk/private-files";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = {
  "kiosk-apk": 200 * 1024 * 1024,
  "kiosk-device-uploads": 25 * 1024 * 1024,
} as const;

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function tokenOf(request: Request, method: "GET" | "PUT") {
  if (kioskPrivateStoreKind() !== "local") return null;
  const t = verifyLocalToken(new URL(request.url).searchParams.get("t") ?? "", Date.now());
  return t && t.m === method ? t : null;
}

export async function GET(request: Request): Promise<Response> {
  const t = tokenOf(request, "GET");
  if (!t) return text(404, "Filen finns inte.");
  const bytes = await kioskPrivateStore().get(t.b, t.p);
  if (!bytes) return text(404, "Filen finns inte.");
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (t.n)
    headers["content-disposition"] =
      `attachment; filename="${t.n.replace(/[^A-Za-z0-9._-]/g, "_")}"`;
  return new Response(Buffer.from(bytes), { status: 200, headers });
}

export async function PUT(request: Request): Promise<Response> {
  const t = tokenOf(request, "PUT");
  if (!t) return text(404, "Filen finns inte.");
  const max = MAX_BYTES[t.b];
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) return text(413, "Filen är för stor.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > max) return text(413, "Filen är för stor.");
  const store = kioskPrivateStore();
  if (!store.put) return text(404, "Filen finns inte.");
  try {
    await store.put(t.b, t.p, bytes);
  } catch (error) {
    // En APK skrivs bara en gång (som upsert av i Supabase).
    if (error instanceof FileExistsError) return text(409, "Filen finns redan.");
    throw error;
  }
  return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
}
