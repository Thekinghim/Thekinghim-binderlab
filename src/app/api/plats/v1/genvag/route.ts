/**
 * POST /api/plats/v1/genvag: iPhones app Genvägar skickar platsen hit i bakgrunden ("Var är
 * vi", /plats), även när Binderlab är stängt. Öppen utan session (src/server/auth/paths.ts);
 * varje anrop kräver en genvägsnyckel (src/server/plats/shortcut.ts).
 */

import { getServiceDb } from "@/db/client";
import { shortcutBadLimiter, shortcutLimiter } from "@/server/plats/limits";
import { handleShortcut } from "@/server/plats/shortcut";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return handleShortcut(request, {
    db: async () => getServiceDb(),
    limiter: shortcutLimiter,
    badLimiter: shortcutBadLimiter,
  });
}
