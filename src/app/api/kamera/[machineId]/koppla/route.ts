/**
 * POST /api/kamera/{automat}/koppla → loggar in på kamerakontot och svarar rad för rad (JSON).
 * DELETE → tar bort kameran. Ägare och admin (src/server/kamera/connect.ts).
 */

import type { NextRequest } from "next/server";

import { requireViewer } from "@/server/data/core";
import { connectCameraFor, connectSchema, type ConnectEvent } from "@/server/kamera/connect";
import { denied, problem, readJson, sameOrigin } from "@/server/kamera/http";
import { cameraStateFor, disconnectCameraFor } from "@/server/kamera/store";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ machineId: string }> };

export async function POST(request: NextRequest, ctx: Ctx): Promise<Response> {
  if (!sameOrigin(request)) return problem(403, "Öppna kameran från Binderlab.");
  try {
    const viewer = await requireViewer();
    const { machineId } = await ctx.params;
    await cameraStateFor(viewer, machineId);
    const input = connectSchema.safeParse(await readJson(request));
    if (!input.success) {
      return problem(400, "Fyll i e-post, lösenord och land.");
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (event: ConnectEvent) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            // Rutan stängdes.
          }
        };
        try {
          await connectCameraFor(viewer, machineId, input.data, emit, request.signal);
        } catch {
          emit({ t: "fel", error: "Något gick fel. Försök igen." });
        }
        try {
          controller.close();
        } catch {
          // Rutan stängdes.
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return denied(error);
  }
}

export async function DELETE(request: NextRequest, ctx: Ctx): Promise<Response> {
  if (!sameOrigin(request)) return problem(403, "Öppna kameran från Binderlab.");
  try {
    await disconnectCameraFor(await requireViewer(), (await ctx.params).machineId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return denied(error);
  }
}
