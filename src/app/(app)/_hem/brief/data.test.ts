/**
 * loadBrief: ett fel i en del (här Kräver åtgärd och Dagens rutt) ger bara att dess kort
 * saknas; resten av briefen visas ändå och felet loggas. Bara fakes.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ hemFails: true }));

vi.mock("server-only", () => ({}));

vi.mock("@/server/data/core", () => ({
  loadContext: async () => ({
    viewMode: "full",
    role: "owner",
    canSeeEconomy: true,
    today: "2026-11-26",
  }),
}));

vi.mock("@/server/data/todos", () => ({
  loadRankedTodoState: async () => ({ items: [], dismissed: [] }),
}));

vi.mock("@/server/data/v2/analytics/day-sales", () => ({
  loadDaySales: async ({ period }: { period: string }) => ({
    period: { start: "2026-10-28", end: "2026-11-24" },
    sales: period === "igar" ? { units: 12, revenueOre: 60_000 } : { units: 0, revenueOre: null },
  }),
}));

vi.mock("../v2/today-data", () => ({
  loadHemToday: async () => {
    if (state.hemFails) throw new Error("cookies() inne i unstable_cache");
    return {
      actions: { rows: [] },
      route: { stops: 0, done: 0, cities: [], totalPacks: 0, totalKm: null },
    };
  },
}));

import { loadBrief } from "./data";

describe("loadBrief", () => {
  beforeEach(() => {
    state.hemFails = true;
  });

  it("Kräver åtgärd faller: gårdagen visas ändå, felet loggas, inget 'allt är klart'", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const brief = await loadBrief();
    expect(brief?.cards.map((c) => c.key)).toEqual(["yesterday"]);
    expect(errors).toHaveBeenCalledWith(
      "[brief] Kräver åtgärd och Dagens rutt kunde inte läsas:",
      expect.any(Error),
    );
    errors.mockRestore();
  });

  it("allt läst och inget att göra: 'allt är klart' och gårdagen", async () => {
    state.hemFails = false;
    const brief = await loadBrief();
    expect(brief?.cards.map((c) => c.key)).toEqual(["done", "yesterday"]);
  });
});
