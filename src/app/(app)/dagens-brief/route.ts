/**
 * GET /dagens-brief  Korten i Dagens brief (rutan som öppnas första gången appen öppnas
 *                    varje dag, src/app/(app)/_hem/brief) som JSON: { day, cards }.
 *
 * Hämtas av klienten efter att sidan laddats, så att den aldrig fördröjer sidan. Rollen
 * avgörs på servern (../_hem/brief/data.ts): påfyllaren får bara påfyllning och rutt, utan
 * kronor. Utan inloggning: 401. Enkel vy: { day: null, cards: [] }. Vid ett oväntat fel: 500
 * (klienten visar då "gick inte att hämta"; felet loggas här). Svaret cachas aldrig.
 *
 * Körs i ett eget förfrågningsminne (runInRequestScope): React cache minns ingenting i en
 * route handler, och utan minnet läses sessionen (kakorna) en gång till inne i
 * unstable_cache (cachedViewState), vilket Next inte tillåter, och hela briefen föll.
 */

import type { NextRequest } from "next/server";

import { runInRequestScope } from "@/server/request-cache";
import { getSessionUser } from "@/server/session";

import { loadBrief } from "../_hem/brief/data";

export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "private, no-store" };
const NOTHING = { day: null, cards: [] };

/** redirect() från next/navigation (t.ex. enkel vy) kastar ett fel med den här digesten. */
function isRedirect(error: unknown): boolean {
  const digest = (error as { digest?: unknown } | null)?.digest;
  return typeof digest === "string" && digest.startsWith("NEXT_REDIRECT");
}

export function GET(request: NextRequest): Promise<Response> {
  return runInRequestScope(() => handle(request));
}

async function handle(request: NextRequest): Promise<Response> {
  // Öppnad som sida (bokmärke, historik): till Hem i stället för rå JSON.
  if (request.headers.get("accept")?.includes("text/html")) {
    return Response.redirect(new URL("/", request.url), 307);
  }
  try {
    const user = await getSessionUser();
    if (!user) return Response.json(NOTHING, { status: 401, headers: HEADERS });
    const brief = await loadBrief();
    return Response.json(brief ?? NOTHING, { headers: HEADERS });
  } catch (error) {
    // En omdirigering (enkel vy, utloggad mitt i) är inget fel: inga kort.
    if (isRedirect(error)) return Response.json(NOTHING, { headers: HEADERS });
    console.error("[brief] Dagens brief kunde inte läsas:", error);
    return Response.json(NOTHING, { status: 500, headers: HEADERS });
  }
}
