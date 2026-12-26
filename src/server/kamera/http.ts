/** Gemensamt för /api/kamera: bara från appens egna sidor, och fel som svar på svenska. */

import "server-only";

import { AuthorizationError } from "@/server/access";

export function sameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function problem(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Behörighetsfel blir 403, allt annat kastas vidare (Nexts omdirigering till inloggningen). */
export function denied(error: unknown): Response {
  if (error instanceof AuthorizationError) return problem(403, error.message);
  throw error;
}

export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 4_000) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
