/**
 * GET /automater/<kod>/styrning/fil/{id} → skärmbilden eller loggarna från ett fjärrkommando
 * (privata bucketen kiosk-device-uploads). Ägare, admin och läsare i automatens organisation:
 * raden läses som användaren med RLS (src/server/kiosk/device-commands.ts), och innehållet
 * kontrolleras (PNG eller ZIP) innan det lämnas ut. En vanlig skärmbild skickas direkt (CSP
 * tillåter bara 'self' för bilder); loggarna och stora skärmbilder svarar 302 till en signerad
 * adress som gäller i 60 sekunder (en funktion kan inte svara med flera MB).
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
    if (file.kind === "redirect") {
      return new Response(null, {
        status: 302,
        headers: {
          location: file.url,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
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
