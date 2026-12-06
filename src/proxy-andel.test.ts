/**
 * Proxyn och vyknappen "Visa butikernas andel": adressens val (?andel=1/0) skickas i en egen
 * header, så att servern vet när länken själv väljer läget. Annars gäller personens sparade
 * val före kakan (requestStoreShareState). En header från klienten skrivs alltid över.
 */
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  STORE_SHARE_COOKIE,
  STORE_SHARE_HEADER,
  STORE_SHARE_URL_HEADER,
} from "@/components/shell/period-state";
import { resetServerEnvCache } from "@/lib/env";
import { proxy } from "@/proxy";
import { DEV_SESSION_COOKIE, signDevSession } from "@/server/auth/session-token";

const SECRET = "q".repeat(48);
const BASE = "http://localhost:3000";

let session = "";

beforeEach(async () => {
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("AUTH_PROVIDER", "dev");
  vi.stubEnv("DATABASE_URL", "postgres://postgres@127.0.0.1:54322/binderlab_dev");
  vi.stubEnv("DEV_AUTH_SECRET", SECRET);
  vi.stubEnv("APP_URL", BASE);
  resetServerEnvCache();
  session = await signDevSession(
    { userId: "0f0e0d0c-0b0a-4908-8706-050403020100", email: "agare@example.se" },
    SECRET,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
});

/** Headern som proxyn skickar vidare till servern (NextResponse.next({ request })). */
function forwarded(res: Response, name: string): string | null {
  return res.headers.get(`x-middleware-request-${name}`);
}

function get(path: string, cookie: string | null, headers: Record<string, string> = {}) {
  const jar = [
    `${DEV_SESSION_COOKIE}=${session}`,
    cookie ? `${STORE_SHARE_COOKIE}=${cookie}` : null,
  ]
    .filter(Boolean)
    .join("; ");
  return proxy(new NextRequest(`${BASE}${path}`, { headers: { cookie: jar, ...headers } }));
}

describe("proxyn och vyknappen Visa butikernas andel", () => {
  it("?andel=1 och ?andel=0 skickas som adressens val", async () => {
    const on = await get("/hem?andel=1", null);
    expect(forwarded(on, STORE_SHARE_URL_HEADER)).toBe("1");
    expect(forwarded(on, STORE_SHARE_HEADER)).toBe("1");
    const off = await get("/hem?andel=0", "1");
    expect(forwarded(off, STORE_SHARE_URL_HEADER)).toBe("0");
  });

  it("utan ?andel finns inget adressval, och klientens egen header skrivs över", async () => {
    const res = await get("/hem", "1", { [STORE_SHARE_URL_HEADER]: "1" });
    expect(forwarded(res, STORE_SHARE_URL_HEADER)).toBeNull();
    // Kakan går fortfarande vidare (används bara när personen inte har sparat något val).
    expect(forwarded(res, STORE_SHARE_HEADER)).toBe("1");
  });
});
