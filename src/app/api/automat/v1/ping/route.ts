/**
 * GET /api/automat/v1/ping: 204 utan kropp och med x-automat-server-time. Automaten känner av
 * ett nät som kräver inloggning (allt annat än 204 över TLS). Osignerat, ingen databas.
 * KIOSK_API_ENABLED=false stänger av (503). Kontraktet: docs/automat-api.md.
 */

import { handlePing } from "@/server/kiosk/device-api";
import { handle } from "@/server/kiosk/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  return handle(async () => handlePing());
}
