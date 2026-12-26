/**
 * Kameravakten, hyllorna och rörelsenotisen (src/server/kamera/smart.ts): GET /api/cron/kamera
 * med `Authorization: Bearer <CRON_SECRET>`. pg_cron frågar var femte minut men anropar bara
 * när något är på tur (private.kamera_cron_tick). Svaret har bara antal, inga namn.
 *
 * Utan CRON_SECRET svarar routen 503 och gör ingenting.
 */

import { freshServiceDb } from "@/db/client";
import { cronAuthorized } from "@/server/alerts/cron-auth";
import { runCameraJobs } from "@/server/kamera/smart";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return json({ error: "CRON_SECRET är inte satt (minst 16 tecken). Kameran kollas inte." }, 503);
  }
  if (!cronAuthorized(request.headers.get("authorization"), secret)) {
    return json({ error: "Obehörig." }, 401);
  }
  await freshServiceDb();
  return json(await runCameraJobs());
}
