/**
 * POST /api/plats/v1/owntracks: appen OwnTracks skickar telefonens plats hit ("Var är vi",
 * /plats). Öppen utan session (src/server/auth/paths.ts); varje anrop kräver en platsnyckel
 * (src/server/plats/store.ts).
 */

import { getServiceDb } from "@/db/client";
import { handleOwnTracks } from "@/server/plats/http";
import { platsBadTokenLimiter, platsLimiter } from "@/server/plats/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleOwnTracks(request, {
    db: async () => getServiceDb(),
    limiter: platsLimiter,
    badLimiter: platsBadTokenLimiter,
  });
}
