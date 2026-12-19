/**
 * GET /api/widget/v1/idag (route.ts anropar handleWidgetToday): dagens försäljning för
 * widgeten. Kräver en widgetnyckel ("Authorization: Bearer blw_…"). Svaret sparas aldrig
 * någonstans (no-store). Okänd, spärrad och ogiltig nyckel ger samma 401.
 */

import "server-only";

import type { Db } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";
import type { RateLimiter } from "@/server/rate-limit";
import { clientIp } from "@/server/request-info";

import { authenticateWidget } from "./auth";
import { loadWidgetToday } from "./today";

const NO_STORE = {
  "cache-control": "no-store, max-age=0",
  "CDN-Cache-Control": "no-store",
  "Vercel-CDN-Cache-Control": "no-store",
} as const;

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

export interface WidgetHttpDeps {
  readonly db: () => Promise<Db>;
  readonly limiter: RateLimiter;
  readonly badLimiter: RateLimiter;
  readonly now?: () => Date;
}

function tooMany(retryAfterMs: number): Response {
  return json({ error: "För många anrop. Försök igen om en stund." }, 429, {
    "retry-after": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });
}

export async function handleWidgetToday(request: Request, deps: WidgetHttpDeps): Promise<Response> {
  const now = deps.now ?? (() => new Date());
  const ip = clientIp(request.headers);
  try {
    const limit = await deps.limiter.consume([{ key: `ip:${ip}` }]);
    if (!limit.allowed) return tooMany(limit.retryAfterMs);

    const db = await deps.db();
    const who = await authenticateWidget(db, request.headers.get("authorization"), now());
    if (!who) {
      // Felaktiga nycklar räknas för sig: för många från samma adress ger 429.
      const bad = await deps.badLimiter.consume([{ key: `ip:${ip}` }]);
      if (!bad.allowed) return tooMany(bad.retryAfterMs);
      return json(
        { error: "Ogiltig eller spärrad nyckel. Skapa en ny under Inställningar → Widget." },
        401,
      );
    }
    return json(await loadWidgetToday(db, who.organizationId, now()), 200);
  } catch (error) {
    console.error("[widget]", safeErrorForLog(error));
    return json({ error: "Kunde inte hämta dagens siffror just nu." }, 500);
  }
}
