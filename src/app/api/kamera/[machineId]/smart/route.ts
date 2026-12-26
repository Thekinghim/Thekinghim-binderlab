/**
 * POST /api/kamera/{automat}/smart → ändrar eller provar kamerans smarta funktioner
 * (src/server/kamera/smart.ts). Ägare och admin.
 */

import type { NextRequest } from "next/server";

import { requireViewer } from "@/server/data/core";
import { denied, problem, readJson, sameOrigin } from "@/server/kamera/http";
import { changeSmartFor, smartInput } from "@/server/kamera/smart";
import { cameraStateFor } from "@/server/kamera/store";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ machineId: string }> },
): Promise<Response> {
  if (!sameOrigin(request)) return problem(403, "Öppna kameran från Binderlab.");
  try {
    const viewer = await requireViewer();
    const { machineId } = await ctx.params;
    await cameraStateFor(viewer, machineId);
    const input = smartInput.safeParse(await readJson(request));
    if (!input.success) return problem(400, "Något saknas. Ladda om sidan och försök igen.");
    const reply = await changeSmartFor(viewer, machineId, input.data);
    if (!reply.ok) return problem(409, reply.error);
    return Response.json(reply, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return denied(error);
  }
}
