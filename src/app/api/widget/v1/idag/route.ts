/**
 * GET /api/widget/v1/idag: dagens försäljning för widgeten på telefonens hemskärm
 * (docs/widget-iphone.md). Öppen utan session (src/server/auth/paths.ts); varje anrop
 * kräver en widgetnyckel (src/server/widget/auth.ts).
 */

import { getServiceDb } from "@/db/client";
import { handleWidgetToday } from "@/server/widget/http";
import { widgetBadTokenLimiter, widgetLimiter } from "@/server/widget/limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return handleWidgetToday(request, {
    db: async () => getServiceDb(),
    limiter: widgetLimiter,
    badLimiter: widgetBadTokenLimiter,
  });
}
