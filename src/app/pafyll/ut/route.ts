/**
 * Utloggning när kontot är avstängt eller inte använts på 90 dagar (requireStaff skickar
 * hit, eftersom en sida inte kan ta bort cookies). Sedan till inloggningen med mobilnummer.
 *
 * En GET (requireStaff skickar hit med redirect), så vem som helst kan länka hit. Därför
 * loggas bara den ut som requireStaff själv skulle ha skickat hit: avstängd, oanvänd i 90
 * dagar eller med en session som inte längre gäller. En påfyllare vars session gäller
 * skickas tillbaka till /pafyll, och en inloggad som inte är påfyllare till appen; en länk
 * från en annan webbplats loggar alltså inte ut någon. Knappen Logga ut i /pafyll är en
 * server action (POST) och går inte hit.
 */

import { NextResponse, type NextRequest } from "next/server";

import { getServiceDb } from "@/db/client";
import { getAuthProvider } from "@/server/auth";
import { staffSessionState } from "@/server/auth/phone-login";
import { getSessionUser } from "@/server/session";

const redirectTo = (path: string, request: NextRequest) =>
  NextResponse.redirect(new URL(path, request.url), 303);

export async function GET(request: NextRequest): Promise<NextResponse> {
  const provider = await getAuthProvider();
  const user = await getSessionUser();
  if (user) {
    const state = await staffSessionState(getServiceDb, user.userId);
    if (state.state === "none") return redirectTo("/", request);
    const live = provider.sessionIsLive ? await provider.sessionIsLive(user.userId) : true;
    if (state.state === "ok" && live) return redirectTo("/pafyll", request);
  }
  await provider.signOut();
  return redirectTo("/logga-in/mobil?ute=1", request);
}
