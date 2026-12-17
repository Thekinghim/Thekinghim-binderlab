/**
 * GET /automater/<kod>/styrning/fil/{id} → skärmbilden eller loggarna från ett fjärrkommando
 * (privata bucketen kiosk-device-uploads). Ägare, admin och läsare i automatens organisation:
 * raden läses som användaren med RLS (src/server/kiosk/device-commands.ts), och innehållet
 * kontrolleras (PNG eller ZIP) innan det skickas. CSP tillåter bara 'self' för bilder.
 */

import { AuthorizationError, isUuid } from "@/server/access";
import { requireViewer } from "@/server/data/core";
import { readDeviceCommandFileFor } from "@/server/kiosk/device-commands";

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ automat: string; id: string }> },
): Promise<Response> {
  const { id } = await ctx.params;
  if (!isUuid(id)) return text(404, "Filen finns inte.");
  try {
    const viewer = await requireViewer();
    const file = await readDeviceCommandFileFor(viewer, id.toLowerCase());
    if (!file) return text(404, "Filen finns inte.");
    const headers: Record<string, string> = {
      "content-type": file.type,
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    };
    if (file.type !== "image/png")
      headers["content-disposition"] = `attachment; filename="${file.name}"`;
    return new Response(Buffer.from(file.bytes), { status: 200, headers });
  } catch (error) {
    if (error instanceof AuthorizationError) return text(403, error.message);
    throw error;
  }
}
