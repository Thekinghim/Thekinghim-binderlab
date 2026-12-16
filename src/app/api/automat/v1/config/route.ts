/**
 * GET /api/automat/v1/config: Inställningarna för automaten (planogram, priser, stopp, kommandon).
 *
 * Binderlab Automat ("Egen app"). Ingen session: varje anrop är signerat med enhetens nyckel
 * (src/server/kiosk/auth.ts). Kontraktet: docs/automat-api.md. KIOSK_API_ENABLED=false
 * stänger av (503).
 */

import { handleConfig } from "@/server/kiosk/device-api";
import { handle } from "@/server/kiosk/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handle(() => handleConfig(request));
}
