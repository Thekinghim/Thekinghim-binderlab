/**
 * Hjälp för routerna under /api/automat/v1: läsa kroppen med en storleksgräns, svara JSON
 * utan cache och göra om fel till svar. Ett okänt fel loggas utan detaljer och svarar 500.
 */

import "server-only";

import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";

import { safeErrorForLog } from "@/server/errors";

import { kioskApiEnabled } from "./flag";

/** Ett fel med en status och ett svenskt meddelande till automaten. */
export class KioskHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "KioskHttpError";
  }
}

export const DISABLED_MESSAGE = "Tillfälligt avstängt.";

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });
}

/**
 * Kroppen som text och bytes, högst maxBytes. content-length kontrolleras först, sedan den
 * lästa storleken (en klient kan ljuga om längden).
 */
export async function readBody(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new KioskHttpError(413, "För stort anrop.");
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new KioskHttpError(413, "För stort anrop.");
  return bytes;
}

/** JSON ur kroppen (tom kropp = {}). */
export function parseJson(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return {};
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new KioskHttpError(400, "Ogiltig JSON.");
  }
}

/** Felkoden (docs/automat-api.md B.9) när kastaren inte satt en egen. */
export function defaultErrorCode(status: number): string {
  switch (status) {
    case 400:
      return "invalid";
    case 401:
      // Varje 401 sätter sin egen code (clock, unknown_device, bad_signature, replay). En utan
      // code får inte se ut som fel nyckel (automaten väntar då länge och ber om ny koppling).
      return "invalid";
    case 403:
      return "unconfirmed";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 413:
      return "too_large";
    case 429:
      return "rate_limited";
    case 503:
      return "disabled";
    default:
      return status >= 500 ? "server_error" : "invalid";
  }
}

/** Kör hanteraren; flaggan först, fel blir svar (med en maskinläsbar code). */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  if (!kioskApiEnabled()) return json(503, { error: DISABLED_MESSAGE, code: "disabled" });
  try {
    return await fn();
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof KioskHttpError) {
      return json(
        error.status,
        { error: error.message, code: defaultErrorCode(error.status), ...error.extra },
        error.headers,
      );
    }
    if (error instanceof ZodError) {
      return json(400, { error: error.issues[0]?.message ?? "Ogiltigt anrop.", code: "invalid" });
    }
    console.error("[automat]", safeErrorForLog(error));
    return json(500, { error: "Något gick fel.", code: "server_error" });
  }
}
