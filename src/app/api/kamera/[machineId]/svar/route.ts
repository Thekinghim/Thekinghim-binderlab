/** POST /api/kamera/{automat}/svar → koden till en inloggning som väntar (se koppla). */

import type { NextRequest } from "next/server";

import { requireViewer } from "@/server/data/core";
import { answerCameraFor, answerSchema } from "@/server/kamera/connect";
import { denied, problem, readJson, sameOrigin } from "@/server/kamera/http";

export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ machineId: string }> },
): Promise<Response> {
  if (!sameOrigin(request)) return problem(403, "Öppna kameran från Binderlab.");
  try {
    const viewer = await requireViewer();
    const input = answerSchema.safeParse(await readJson(request));
    if (!input.success) return problem(400, "Skriv koden.");
    await answerCameraFor(viewer, (await ctx.params).machineId, input.data);
    return new Response(null, { status: 204 });
  } catch (error) {
    return denied(error);
  }
}
