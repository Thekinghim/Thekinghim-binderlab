/**
 * Kopplingen av en Vndy-vara räknar alltid om sidorna: Att göra och Hem räknar varorna utan
 * titel i facken, så raden "Välj titel …" ska försvinna direkt också när inga köp fick titeln.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));

class AuthorizationError extends Error {}
vi.mock("@/server/access", () => ({ AuthorizationError }));
const revalidateSettlementData = vi.fn(async () => {});
vi.mock("@/server/data/core", () => ({
  OPERATOR_ROLES: ["owner", "admin"],
  requireContextRole: vi.fn(async () => {}),
  revalidateSettlementData: () => revalidateSettlementData(),
}));
vi.mock("@/server/errors", () => ({
  dbErrorMessage: () => "Fel i databasen.",
  safeErrorForLog: (e: unknown) => e,
}));
vi.mock("@/server/vndy/client", () => ({ VndyError: class VndyError extends Error {} }));
const viewer = {
  user: { userId: "u1", email: "test@example.com" },
  organization: { id: "00000000-0000-4000-8000-000000000002" },
};
vi.mock("./_lib/session", () => ({ currentViewer: vi.fn(async () => viewer) }));
const mapVndyProductFor = vi.fn();
vi.mock("@/server/vndy/manage", async () => {
  const { z } = await import("zod");
  return {
    VndySetupError: class VndySetupError extends Error {},
    mapVndyProductFor: (...a: unknown[]) => mapVndyProductFor(...a),
    mapVndyProductSchema: z.object({
      productId: z.string(),
      titleId: z.union([z.string(), z.null()]),
    }),
    pollVndyNowFor: vi.fn(),
    saveVndyTokenFor: vi.fn(),
    saveVndyTokenSchema: z.object({}),
    testVndyConnectionFor: vi.fn(),
  };
});

const { mapVndyProduct } = await import("./vndy-actions");

const T1 = "00000000-0000-4000-8000-0000000000a1";

beforeEach(() => {
  revalidateSettlementData.mockClear();
  mapVndyProductFor.mockReset();
});

describe("mapVndyProduct", () => {
  it("räknar om sidorna när en titel väljs utan köp (retitled = 0)", async () => {
    mapVndyProductFor.mockResolvedValue({ titleId: T1, retitled: 0, ignored: false });
    const r = await mapVndyProduct({ productId: "p1", titleId: T1 });
    expect(r).toEqual({ ok: true, data: { titleId: T1, retitled: 0, ignored: false } });
    expect(revalidateSettlementData).toHaveBeenCalledTimes(1);
  });

  it("räknar om sidorna när kopplingen tas bort eller varan inte ska kopplas", async () => {
    mapVndyProductFor.mockResolvedValue({ titleId: null, retitled: 0, ignored: true });
    const r = await mapVndyProduct({ productId: "p1", titleId: "none" });
    expect(r.ok).toBe(true);
    mapVndyProductFor.mockResolvedValue({ titleId: null, retitled: 0, ignored: false });
    await mapVndyProduct({ productId: "p1", titleId: null });
    expect(revalidateSettlementData).toHaveBeenCalledTimes(2);
  });

  it("räknar inte om något när kopplingen misslyckas", async () => {
    mapVndyProductFor.mockRejectedValue(new Error("boom"));
    const r = await mapVndyProduct({ productId: "p1", titleId: T1 });
    expect(r.ok).toBe(false);
    expect(revalidateSettlementData).not.toHaveBeenCalled();
  });
});
