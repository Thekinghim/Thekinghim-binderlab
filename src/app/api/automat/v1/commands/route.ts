/**
 * GET och POST /api/automat/v1/commands: fjärrkommandon till automaten (synka nu, starta om,
 * testa fack, diagnostik, loggar, skärmbild) och automatens svar.
 *
 * Binderlab Automat ("Egen app"). Ingen session: varje anrop är signerat med enhetens nyckel
 * (src/server/kiosk/auth.ts) och kräver en bekräftad koppling. Kontraktet: docs/automat-api.md.
 * KIOSK_API_ENABLED=false stänger av (503).
 */

import { handleCommandsGet, handleCommandsPost } from "@/server/kiosk/device-api";
import { handle } from "@/server/kiosk/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handle(() => handleCommandsGet(request));
}

export async function POST(request: Request): Promise<Response> {
  return handle(() => handleCommandsPost(request));
}
