/**
 * GET /dagens-brief. Felet som gjorde att briefen aldrig visades: React cache minns
 * ingenting i en route handler, så sessionen (kakorna) lästes en gång till inne i
 * unstable_cache (cachedViewState), där Next inte tillåter kakor. Här står fakes för
 * sessionen, kakorna och unstable_cache; cache() är den riktiga (@/server/request-cache).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  insideUnstableCache: false,
  cookieReads: 0,
  user: { userId: "u1" } as { userId: string } | null,
  brief: "ok" as "ok" | "throw" | "redirect" | "simple",
}));

vi.mock("server-only", () => ({}));
// Som React cache utanför en rendering (route handler): minns ingenting.
vi.mock("react", () => ({ cache: <F>(fn: F) => fn }));

/** Som Next: kakor inne i unstable_cache kastar. */
function cookies(): void {
  if (state.insideUnstableCache) {
    throw new Error("`cookies()` can't be read inside `unstable_cache()`");
  }
  state.cookieReads += 1;
}

async function unstableCache<T>(fn: () => Promise<T>): Promise<T> {
  state.insideUnstableCache = true;
  try {
    return await fn();
  } finally {
    state.insideUnstableCache = false;
  }
}

vi.mock("@/server/session", async () => {
  const { cache } = await import("@/server/request-cache");
  return {
    getSessionUser: cache(async () => {
      cookies();
      return state.user;
    }),
  };
});

vi.mock("../_hem/brief/data", async () => {
  const { getSessionUser } = await import("@/server/session");
  return {
    // Som loadBrief → cachedViewState: läser sessionen först, sedan igen inne i cachen.
    loadBrief: async () => {
      if (state.brief === "throw") throw new Error("databasen svarar inte");
      if (state.brief === "redirect") {
        throw Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/;307;" });
      }
      if (state.brief === "simple") return null;
      await getSessionUser();
      const user = await unstableCache(() => getSessionUser());
      return {
        day: "2026-11-26",
        cards: [{ key: "done", title: `Hej ${user?.userId}` }],
      };
    },
  };
});

import { GET } from "./route";

function request(accept = "application/json") {
  return {
    url: "http://localhost/dagens-brief",
    headers: new Headers({ accept }),
  } as unknown as Parameters<typeof GET>[0];
}

describe("GET /dagens-brief", () => {
  beforeEach(() => {
    state.insideUnstableCache = false;
    state.cookieReads = 0;
    state.user = { userId: "u1" };
    state.brief = "ok";
  });

  it("ger korten: sessionen läses en gång, aldrig inne i unstable_cache", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(request());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cards: unknown[] };
    expect(body.cards).toHaveLength(1);
    expect(state.cookieReads).toBe(1);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("varje förfrågan läser sessionen på nytt (inget delas mellan förfrågningar)", async () => {
    await GET(request());
    await GET(request());
    expect(state.cookieReads).toBe(2);
  });

  it("utan inloggning: 401", async () => {
    state.user = null;
    const res = await GET(request());
    expect(res.status).toBe(401);
  });

  it("enkel vy (inget att visa): 200 utan kort", async () => {
    state.brief = "simple";
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ day: null, cards: [] });
  });

  it("en omdirigering är inget fel: 200 utan kort", async () => {
    state.brief = "redirect";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("ett oväntat fel loggas och ger 500 (döljs inte som tomt svar)", async () => {
    state.brief = "throw";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(errors).toHaveBeenCalledWith(
      "[brief] Dagens brief kunde inte läsas:",
      expect.any(Error),
    );
    errors.mockRestore();
  });

  it("öppnad som sida: till Hem", async () => {
    const res = await GET(request("text/html"));
    expect(res.status).toBe(307);
  });
});
