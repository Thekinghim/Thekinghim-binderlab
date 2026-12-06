/**
 * Vakten utan pg_cron: GET /api/cron/vakt med `Authorization: Bearer <CRON_SECRET>`.
 *
 * Awish-synken och kontrollen startas av pg_cron i Supabase. Står schemat still (pg_cron,
 * pg_net, hemligheten i Vault eller en CRON_SECRET som inte stämmer) körs inget av dem, och
 * det enda andra jobbet (larmjobbet på Vercel) går en gång per dygn. Därför anropar GitHub
 * Actions den här routen var 15:e minut (.github/workflows/vakt.yml), oberoende av Supabase:
 * vakten räknar ut läget ur databasen (hämtningen som har stannat, schemats svar, Nayax,
 * påfyllningar som inte når Awish) och utskicken som är på tur skickas. Billig: inga anrop
 * till Awish eller Nayax.
 *
 * Kör som systemroll (getServiceDb). Utan CRON_SECRET svarar routen 503 och gör ingenting.
 */

import { freshServiceDb } from "@/db/client";
import { getServerEnv } from "@/lib/env";
import { cronAuthorized } from "@/server/alerts/cron-auth";
import { deliverDue } from "@/server/alerts/deliver";
import { syncWatchAlertsForAll } from "@/server/monitoring/watch";
import { resolveAppBaseUrl } from "@/server/request-info";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function appBaseUrl(request: Request): string | null {
  try {
    return resolveAppBaseUrl(getServerEnv(), request.headers);
  } catch {
    return null;
  }
}

export async function GET(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return json({ error: "CRON_SECRET är inte satt (minst 16 tecken). Vakten körs inte." }, 503);
  }
  if (!cronAuthorized(request.headers.get("authorization"), secret)) {
    return json({ error: "Obehörig." }, 401);
  }
  const db = await freshServiceDb();
  // Vakten först: larmen sparas och köas även om utskicken sedan misslyckas.
  const watch = await syncWatchAlertsForAll(db);
  const baseUrl = appBaseUrl(request);
  let deliveries: { sent: number; failed: number } | null = null;
  let failed = false;
  if (baseUrl) {
    try {
      const d = await deliverDue(db, { baseUrl });
      deliveries = { sent: d.sent, failed: d.failed };
    } catch (error) {
      failed = true;
      console.error("[vakt] utskicken", error instanceof Error ? error.name : "fel");
    }
  }
  return json({ watch, deliveries }, failed ? 500 : 200);
}
