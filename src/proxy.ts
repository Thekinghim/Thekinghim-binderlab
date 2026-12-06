/**
 * Proxy (Next 16:s efterföljare till middleware).
 *
 * Skickar oinloggade till /logga-in?next=… för skyddade sökvägar och förnyar
 * Supabase-sessionen. Öppna sökvägar: /logga-in, /inbjudan/*, /rapport/*,
 * /api/cron/* och statiska filer i roten (se src/server/auth/paths.ts).
 *
 * Proxyn är BARA en bekvämlighet. Behörigheten kontrolleras alltid i
 * serverkoden (requireUser/requireRole och RLS), eftersom en matcher eller en
 * flyttad server action tyst kan hamna utanför proxyn.
 */

import { NextResponse, type NextRequest } from "next/server";

import {
  PERIOD_COOKIE,
  PERIOD_COOKIE_MAX_AGE,
  parseVmbView,
  periodCookieFromUrl,
  periodRedirect,
  readStoreShareParam,
  STORE_SHARE_COOKIE,
  STORE_SHARE_HEADER,
  STORE_SHARE_URL_HEADER,
  storeShareViewOf,
  VMB_HEADER,
} from "@/components/shell/period-state";
import { PATHNAME_HEADER } from "@/components/shell/simple-view";
import { getServerEnv } from "@/lib/env";
import { LOGIN_PATH, isPublicPath, loginRedirectPath } from "@/server/auth/paths";
import { checkProxySession } from "@/server/auth/proxy-session";

let reportedEnvError = false;

/**
 * Skickar förfrågan vidare med vyknapparna som headers, så att serverns laddare läser samma
 * val som URL:en: "Med VMB" (?vmb=1, requestVmbView) och "Visa butikernas andel" (?andel=1
 * eller kakan som knappen sparar, requestStoreShareView i src/server/data/core), och
 * adressens eget val för sig (STORE_SHARE_URL_HEADER: då går det före personens sparade val).
 * En header från klienten skrivs alltid över.
 */
function forward(request: NextRequest): NextResponse {
  const headers = new Headers(request.headers);
  // Sökvägen till servern (Enkel vy, src/server/data/core): alltid proxyns värde.
  headers.set(PATHNAME_HEADER, request.nextUrl.pathname);
  const sp = request.nextUrl.searchParams;
  if (parseVmbView(sp)) headers.set(VMB_HEADER, "1");
  else headers.delete(VMB_HEADER);
  if (storeShareViewOf(sp, request.cookies.get(STORE_SHARE_COOKIE)?.value)) {
    headers.set(STORE_SHARE_HEADER, "1");
  } else headers.delete(STORE_SHARE_HEADER);
  // Adressens eget val (?andel=1/0) för sig: utan det går personens sparade val före kakan.
  const fromUrl = readStoreShareParam(sp);
  if (fromUrl === null) headers.delete(STORE_SHARE_URL_HEADER);
  else headers.set(STORE_SHARE_URL_HEADER, fromUrl ? "1" : "0");
  return NextResponse.next({ request: { headers } });
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;
  if (isPublicPath(pathname)) {
    // Även öppna sidor får proxyns sökväg: en header från klienten skrivs alltid över.
    const headers = new Headers(request.headers);
    headers.set(PATHNAME_HEADER, pathname);
    return NextResponse.next({ request: { headers } });
  }

  let authenticated = false;
  let response = NextResponse.next();
  try {
    const result = await checkProxySession(request, getServerEnv(), forward);
    authenticated = result.authenticated;
    response = result.response;
  } catch (error) {
    // Felaktig miljö eller otillgänglig auth-tjänst: behandla som utloggad.
    if (!reportedEnvError) {
      reportedEnvError = true;
      console.error("[proxy] Sessionen kunde inte kontrolleras:", error);
    }
  }

  if (authenticated) {
    // Periodvalet: en periodsida utan ?period får det sparade valet (kakan som periodväljaren
    // skriver), och en periodsida med ett val i adressen sparar det, så att nästa sida visar
    // samma period. Bara vanliga sidvisningar (GET/HEAD). ?fran= på andra sidor (Fyll på:s
    // retur, Rapporters datum) rörs aldrig.
    if (request.method === "GET" || request.method === "HEAD") {
      let saved: string | undefined;
      try {
        saved = decodeURIComponent(request.cookies.get(PERIOD_COOKIE)?.value ?? "");
      } catch {
        saved = undefined;
      }
      const sp = request.nextUrl.searchParams;
      const to = periodRedirect(pathname, sp, saved);
      if (to) {
        const target = request.nextUrl.clone();
        const [path, query = ""] = to.split("?");
        target.pathname = path ?? pathname;
        target.search = query ? `?${query}` : "";
        const redirect = NextResponse.redirect(target);
        for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
        return redirect;
      }
      const fromUrl = periodCookieFromUrl(pathname, sp);
      if (fromUrl === null && saved) {
        response.cookies.set(PERIOD_COOKIE, "", { path: "/", maxAge: 0, sameSite: "lax" });
      } else if (typeof fromUrl === "string" && fromUrl !== saved) {
        response.cookies.set(PERIOD_COOKIE, fromUrl, {
          path: "/",
          maxAge: PERIOD_COOKIE_MAX_AGE,
          sameSite: "lax",
        });
      }
    }
    return response;
  }

  const target = request.nextUrl.clone();
  const [path, query = ""] = loginRedirectPath(pathname, search).split("?");
  target.pathname = path ?? LOGIN_PATH;
  target.search = query ? `?${query}` : "";
  const redirect = NextResponse.redirect(target);
  // Bär med eventuella cookies som Supabase rensade eller förnyade.
  for (const cookie of response.cookies.getAll()) {
    redirect.cookies.set(cookie);
  }
  return redirect;
}

export const config = {
  matcher: [
    // Allt utom Next:s interna filer och vanliga statiska filer.
    "/((?!_next/static|_next/image|favicon\\.ico|icon\\.svg|apple-icon\\.png|robots\\.txt|sitemap\\.xml).*)",
  ],
};
