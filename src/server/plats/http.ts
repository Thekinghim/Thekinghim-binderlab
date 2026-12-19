/**
 * POST /api/plats/v1/owntracks (route.ts anropar handleOwnTracks): appen OwnTracks skickar
 * telefonens plats hit, med platsnyckeln som lösenord (Basic). Svaret är de andras senaste
 * plats (som OwnTracks visar på sin karta). Okänd, spärrad och ogiltig nyckel ger samma 401.
 */

import "server-only";

import type { Db } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";
import type { RateLimiter } from "@/server/rate-limit";
import { clientIp } from "@/server/request-info";

import { ownTracksFriends, parseOwnTracks } from "./model";
import { authenticateLocation, loadSharedLocations, saveLocation } from "./store";

const NO_STORE = {
  "cache-control": "no-store, max-age=0",
  "CDN-Cache-Control": "no-store",
  "Vercel-CDN-Cache-Control": "no-store",
} as const;

/** Det OwnTracks skickar är litet; större kroppar läses inte. */
const MAX_BODY = 8_192;

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

export interface PlatsHttpDeps {
  readonly db: () => Promise<Db>;
  readonly limiter: RateLimiter;
  readonly badLimiter: RateLimiter;
  readonly now?: () => Date;
}

function tooMany(retryAfterMs: number): Response {
  return json({ error: "För många anrop." }, 429, {
    "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });
}

async function readBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY) return null;
  const text = await request.text();
  if (!text || text.length > MAX_BODY) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function handleOwnTracks(request: Request, deps: PlatsHttpDeps): Promise<Response> {
  const now = (deps.now ?? (() => new Date()))();
  const ip = clientIp(request.headers);
  try {
    const limit = await deps.limiter.consume([{ key: `ip:${ip}` }]);
    if (!limit.allowed) return tooMany(limit.retryAfterMs);

    const db = await deps.db();
    const who = await authenticateLocation(db, request.headers.get("authorization"));
    if (!who) {
      const bad = await deps.badLimiter.consume([{ key: `ip:${ip}` }]);
      if (!bad.allowed) return tooMany(bad.retryAfterMs);
      return json({ error: "Ogiltig eller spärrad nyckel." }, 401, {
        "www-authenticate": 'Basic realm="Binderlab"',
      });
    }
    const fix = parseOwnTracks(await readBody(request), now);
    if (fix) await saveLocation(db, who, fix, now);
    const others = (await loadSharedLocations(db, who.organizationId)).filter(
      (f) => f.userId !== who.userId,
    );
    return json(ownTracksFriends(others), 200);
  } catch (error) {
    console.error("[plats]", safeErrorForLog(error));
    return json({ error: "Kunde inte spara platsen just nu." }, 500);
  }
}
