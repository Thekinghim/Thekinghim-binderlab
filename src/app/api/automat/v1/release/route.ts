/**
 * GET /api/automat/v1/release: den appversion som ägaren godkänt för automaten, med en signerad
 * hämtadress (15 minuter) till den privata bucketen, eller release: null.
 *
 * Binderlab Automat ("Egen app"). Signerat med enhetens nyckel, kräver en bekräftad koppling.
 * Kontraktet: docs/automat-api.md. KIOSK_API_ENABLED=false stänger av (503).
 */

import { handleRelease } from "@/server/kiosk/device-api";
import { handle } from "@/server/kiosk/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handle(() => handleRelease(request));
}
