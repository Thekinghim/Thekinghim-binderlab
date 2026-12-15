import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  getServiceDb: () => {
    throw new Error("Ingen databas i testet.");
  },
}));

import { syncAllocationAlarm } from "./alarm";

afterEach(() => vi.restoreAllMocks());

describe("syncAllocationAlarm", () => {
  it("kastar inte när databasen inte går att hämta (hämtas inne i safely)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      syncAllocationAlarm(
        "00000000-0000-4000-8000-000000000001",
        { failed: 1, wholeFailed: true, source: "page" },
        new Date("2026-11-15T10:00:00Z"),
      ),
    ).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(
      "[monitoring] larm för utbetalningarnas uträkning",
      expect.any(Error),
    );
  });
});
