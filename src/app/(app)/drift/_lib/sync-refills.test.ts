/**
 * Klar i Fyll på väntar aldrig på Awish: syncRefills svarar när påfyllningarna är sparade
 * (också när Awish hänger i 40 s), och sändningen görs i nästa anrop. En utgången inloggning
 * är ett svar ("auth"), inte ett kastat fel som telefonen tolkar som "Inget nät".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("@/db/client", () => ({ getServiceDb: vi.fn() }));
vi.mock("@/server/notify", () => ({ dispatchDelivery: vi.fn() }));
vi.mock("@/server/notify/record", () => ({ recordPushOutcome: vi.fn() }));
vi.mock("@/server/session", () => ({ withUserDb: vi.fn() }));
vi.mock("@/server/demo/guard", () => ({ DEMO_MESSAGES: {}, isDemoFor: vi.fn(async () => false) }));

class AuthorizationError extends Error {}
const requireContextRole = vi.fn();
vi.mock("@/server/access", () => ({ AuthorizationError }));
vi.mock("@/server/data/core", () => ({
  ALL_ROLES: [],
  OPERATOR_ROLES: [],
  requireContextRole: (...a: unknown[]) => requireContextRole(...a),
  revalidateAppData: vi.fn(async () => {}),
}));
const viewer = {
  user: { userId: "u1", email: "test@example.com" },
  organization: { id: "00000000-0000-4000-8000-000000000002" },
};
vi.mock("@/app/(app)/lager/_lib/session", () => ({ currentViewer: vi.fn(async () => viewer) }));
const syncRefillsFor = vi.fn();
vi.mock("@/server/data/field-refills", () => ({
  FIELD_REFILL_ROLES: ["owner", "admin", "refiller"],
  syncRefillsFor: (...a: unknown[]) => syncRefillsFor(...a),
  undoRefillsFor: vi.fn(),
}));
const markAwishMachinesPending = vi.fn(async () => {});
const pushSavedMachines = vi.fn();
vi.mock("@/server/awish/refill-followup", () => ({
  markAwishMachinesPending: (...a: unknown[]) => markAwishMachinesPending(...(a as [])),
  pushSavedMachines: (...a: unknown[]) => pushSavedMachines(...a),
  recordUndoForAwish: vi.fn(async () => []),
  undoableSubmissions: vi.fn(async () => []),
  undoAwishText: vi.fn(() => undefined),
}));

const { syncRefills, pushRefillsToAwish } = await import("../actions");

const M1 = "00000000-0000-4000-8000-0000000000a1";

beforeEach(() => {
  vi.useRealTimers();
  requireContextRole.mockReset();
  syncRefillsFor.mockReset();
  pushSavedMachines.mockReset();
  markAwishMachinesPending.mockClear();
});

describe("syncRefills", () => {
  it("svarar direkt när påfyllningen är sparad, fast Awish hänger i 40 s", async () => {
    syncRefillsFor.mockResolvedValue({
      ok: true,
      results: [{ clientId: "c1", status: "saved" }],
      savedMachineIds: [M1],
    });
    // Awish hänger: anropas sändningen här väntar Klar i 40 s.
    pushSavedMachines.mockImplementation(() => new Promise((r) => setTimeout(r, 40_000)));
    const started = Date.now();
    const res = await syncRefills([{}]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res).toEqual({
      ok: true,
      results: [{ clientId: "c1", status: "saved" }],
      awishMachineIds: [M1],
    });
    expect(pushSavedMachines).not.toHaveBeenCalled();
    // Automaten väntar tills sändningen gått fram (telefonen kan stängas emellan).
    expect(markAwishMachinesPending).toHaveBeenCalledWith(
      { organizationId: viewer.organization.id, user: viewer.user },
      [M1],
    );
  });

  it("utgången inloggning: svaret säger auth, inget kastas och inget sparas", async () => {
    requireContextRole.mockRejectedValue(new AuthorizationError("Logga in."));
    const res = await syncRefills([{}]);
    expect(res).toEqual({
      ok: false,
      reason: "auth",
      error: "Logga in igen.",
      results: [],
      awishMachineIds: [],
    });
    expect(syncRefillsFor).not.toHaveBeenCalled();
  });
});

describe("pushRefillsToAwish (andra steget)", () => {
  it("skickar bara de sparade automaterna och svarar beskedet", async () => {
    pushSavedMachines.mockResolvedValue({ state: "sent", kind: "sent", slots: 1, message: "ok" });
    const res = await pushRefillsToAwish([M1]);
    expect(res).toEqual({
      ok: true,
      awish: { state: "sent", kind: "sent", slots: 1, message: "ok" },
    });
    expect(pushSavedMachines).toHaveBeenCalledWith(
      { organizationId: viewer.organization.id, user: viewer.user },
      [M1],
    );
  });

  it("utgången inloggning: auth", async () => {
    requireContextRole.mockRejectedValue(new AuthorizationError("Logga in."));
    expect(await pushRefillsToAwish([M1])).toMatchObject({ ok: false, reason: "auth" });
  });
});
