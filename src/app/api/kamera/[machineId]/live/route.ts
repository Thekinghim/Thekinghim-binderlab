/**
 * GET /api/kamera/{automat}/live → livebilden från kameran (src/server/kamera/live.ts). Ägare
 * och admin. Svaret är en ström som inte sparas någonstans. Ljudet följer bara med ?ljud=1.
 */

import type { NextRequest } from "next/server";

import { requireViewer } from "@/server/data/core";
import { denied, problem, sameOrigin } from "@/server/kamera/http";
import { openLiveFor } from "@/server/kamera/live";

export const dynamic = "force-dynamic";
/** Längsta tiden för en ström; bildrutan byter till en ny innan dess (SWITCH_AFTER_MS). */
export const maxDuration = 300;

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ machineId: string }> },
): Promise<Response> {
  if (!sameOrigin(request)) return problem(403, "Öppna kameran från Binderlab.");
  try {
    const viewer = await requireViewer();
    const stream = await openLiveFor(viewer, (await ctx.params).machineId, request.signal, {
      sound: request.nextUrl.searchParams.get("ljud") === "1",
    });
    if (!stream) return problem(404, "Ingen kamera är kopplad.");
    return new Response(stream, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return denied(error);
  }
}
