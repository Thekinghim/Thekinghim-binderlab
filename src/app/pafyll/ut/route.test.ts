import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ getServiceDb: () => ({}) }));

const signOut = vi.fn(async () => {});
const sessionIsLive = vi.fn(async (_userId: string) => true);
vi.mock("@/server/auth", () => ({ getAuthProvider: async () => ({ signOut, sessionIsLive }) }));

const getSessionUser = vi.fn(async (): Promise<{ userId: string; email: string } | null> => ({
  userId: "u-1",
  email: "pafyllare@example.se",
}));
vi.mock("@/server/session", () => ({ getSessionUser }));

type State = { state: "none" } | { state: "expired" } | { state: "ok"; mustChangePin: boolean };
const staffSessionState = vi.fn(async (_db: unknown, _userId: string): Promise<State> => ({
  state: "ok",
  mustChangePin: false,
}));
vi.mock("@/server/auth/phone-login", () => ({ staffSessionState }));

const { GET } = await import("./route");

const req = () => new Request("https://app.example.se/pafyll/ut") as unknown as NextRequest;

async function location(): Promise<string> {
  const res = await GET(req());
  expect(res.status).toBe(303);
  return (
    new URL(res.headers.get("location")!).pathname + new URL(res.headers.get("location")!).search
  );
}

describe("/pafyll/ut", () => {
  beforeEach(() => {
    signOut.mockClear();
    sessionIsLive.mockResolvedValue(true);
    getSessionUser.mockResolvedValue({ userId: "u-1", email: "pafyllare@example.se" });
    staffSessionState.mockResolvedValue({ state: "ok", mustChangePin: false });
  });

  it("en påfyllare vars session gäller loggas inte ut (t.ex. av en länk utifrån)", async () => {
    expect(await location()).toBe("/pafyll");
    expect(signOut).not.toHaveBeenCalled();
  });

  it("en inloggad som inte är påfyllare loggas inte ut", async () => {
    staffSessionState.mockResolvedValue({ state: "none" });
    expect(await location()).toBe("/");
    expect(signOut).not.toHaveBeenCalled();
  });

  it("avstängd eller oanvänd i 90 dagar: utloggad, till inloggningen", async () => {
    staffSessionState.mockResolvedValue({ state: "expired" });
    expect(await location()).toBe("/logga-in/mobil?ute=1");
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("sessionen gäller inte längre (ny PIN-kod): utloggad", async () => {
    sessionIsLive.mockResolvedValue(false);
    expect(await location()).toBe("/logga-in/mobil?ute=1");
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("ingen inloggad: till inloggningen", async () => {
    getSessionUser.mockResolvedValue(null);
    expect(await location()).toBe("/logga-in/mobil?ute=1");
  });
});
