/**
 * POST /api/automat/v1/config/ack: automatens kvittens av en version av inställningarna.
 *
 * Binderlab Automat ("Egen app"). Ingen session: varje anrop är signerat med enhetens nyckel
 * (src/server/kiosk/auth.ts). Kontraktet: docs/automat-api.md. KIOSK_API_ENABLED=false
 * stänger av (503).
 */

import { handleAck } from "@/server/kiosk/device-api";
import { handle } from "@/server/kiosk/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handle(() => handleAck(request));
}
