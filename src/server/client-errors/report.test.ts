/**
 * Klientfel (./report.ts) utan databas: ett misslyckat organisationsuppslag får aldrig
 * tappa rapporten, den sparas då utan organisation. Databasen ersätts av en inspelare.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  resolve: (async () => null) as () => Promise<{ id: string } | null>,
  calls: 0,
  failDb: false,
  /** Värdena (parametrarna) i det senaste anropet till databasen. */
  params: [] as unknown[],
}));

vi.mock("@/server/access", () => ({
  isUuid: (v: unknown) =>
    typeof v === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  resolveActiveOrganization: () => state.resolve(),
  withUserDbFor: async (
    _user: unknown,
    fn: (tx: { execute: (q: { queryChunks: unknown[] }) => Promise<void> }) => unknown,
  ) => {
    state.calls += 1;
    if (state.failDb) throw new Error("databasen svarar inte");
    return fn({
      execute: async (q) => {
        // Strängdelarna i sql`` är objekt; parametrarna är de råa värdena.
        state.params = q.queryChunks.filter((c) => typeof c !== "object" || c === null);
      },
    });
  },
}));

import { saveClientErrorFor } from "./report";

const user = { userId: "00000000-0000-4000-8000-000000000001", email: "test@example.se" };
const input = { path: "/", message: "Error: x" };

describe("saveClientErrorFor", () => {
  beforeEach(() => {
    state.resolve = async () => null;
    state.calls = 0;
    state.failDb = false;
    state.params = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("sparar med den aktiva organisationen", async () => {
    state.resolve = async () => ({ id: "00000000-0000-4000-8000-0000000000aa" });
    expect(await saveClientErrorFor(user, undefined, input)).toBe(true);
    expect(state.calls).toBe(1);
    expect(state.params.at(-1)).toBe("00000000-0000-4000-8000-0000000000aa");
  });

  it("sparar ändå (utan organisation) när organisationsuppslaget kastar", async () => {
    state.resolve = async () => {
      throw new Error("uppslaget misslyckades");
    };
    expect(await saveClientErrorFor(user, undefined, input)).toBe(true);
    expect(state.calls).toBe(1);
    expect(state.params.at(-1)).toBeNull();
    expect(state.params).toContain("Error: x");
  });

  it("false när databasen kastar; ogiltigt skickas inte", async () => {
    state.failDb = true;
    expect(await saveClientErrorFor(user, undefined, input)).toBe(false);
    state.failDb = false;
    state.calls = 0;
    expect(await saveClientErrorFor(user, undefined, { path: "/" })).toBe(false);
    expect(state.calls).toBe(0);
  });
});
