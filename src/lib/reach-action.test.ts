import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

const { NO_ANSWER, NO_CONTACT, actionFailureText, reach, reachOr } = await import("./reach-action");

describe("reach (åtgärden nådde inte servern)", () => {
  it("ger svaret vidare när servern svarar", async () => {
    await expect(reach(async () => ({ ok: true as const, data: 1 }))).resolves.toEqual({
      ok: true,
      data: 1,
    });
  });

  it("inget nät (TypeError från fetch): Ingen kontakt, inget har ändrats", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await reach<{ id: string }>(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(r).toEqual({ ok: false, error: NO_CONTACT });
    spy.mockRestore();
  });

  it("servern svarade fel (504, utgången inloggning): kanske sparat, kontrollera", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await reach(() =>
      Promise.reject(new Error("An unexpected response was received from the server.")),
    );
    expect(r).toEqual({ ok: false, error: NO_ANSWER });
    spy.mockRestore();
  });

  it("reachOr: eget svar för andra åtgärdsformer", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await reachOr(
      () => Promise.reject(new TypeError("Load failed")),
      (error) => ({ ok: false as const, error }),
    );
    expect(r).toEqual({ ok: false, error: NO_CONTACT });
    expect(actionFailureText(new Error("boom"))).toBe(NO_ANSWER);
    spy.mockRestore();
  });
});
