import { describe, expect, it } from "vitest";

import { awishSyncChangedData } from "./sync-changes";

describe("awishSyncChangedData", () => {
  it("en körning utan något nytt ändrar inget (sparade lägen markeras bara som gamla)", () => {
    expect(awishSyncChangedData({})).toBe(false);
    expect(
      awishSyncChangedData({
        summary: { new: 0, conflict: 0 },
        stock: { counts: 0, warehouseOut: 0, missingSales: 0, titlesCreated: 0 },
        stockDropped: [],
        alertCheckDue: false,
      }),
    ).toBe(false);
  });

  it.each([
    [{ summary: { new: 3 } }],
    [{ summary: { conflict: 1 } }],
    [{ stock: { counts: 2 } }],
    [{ stock: { warehouseOut: 1 } }],
    [{ stock: { missingSales: 1 } }],
    [{ stock: { titlesCreated: 1 } }],
    [{ stockDropped: ["m1"] }],
    [{ alertCheckDue: true }],
  ])("nya order, lager eller tomma fack rensar (%j)", (input) => {
    expect(awishSyncChangedData(input)).toBe(true);
  });
});
