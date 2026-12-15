/**
 * Varningen före godkännande av en butiksrapport med titlar utan pris mot kund: bara för
 * ägaren, aldrig i ögonblicksbilden som butiken får, och beloppen ändras inte.
 */

import { describe, expect, it } from "vitest";

import type { ReportSources } from "@/reports";

import { snapshotShareFallbackWarning } from "./share-fallback-warning";
import { buildSnapshot, type SnapshotInput } from "./snapshot";

const ORG = { id: "org", name: "Exempelbolaget", orgNumber: null, timeZone: "Europe/Stockholm" };

function sources(): ReportSources {
  return {
    orders: [
      {
        id: "o1",
        externalId: "1",
        titleId: "t1",
        machineId: "m1",
        businessDate: "2026-11-03",
        amountOre: 10_000,
      },
      {
        id: "o2",
        externalId: "2",
        titleId: "t1",
        machineId: "m1",
        businessDate: "2026-11-09",
        amountOre: 10_000,
      },
      // Butik med provision: ingen varning.
      {
        id: "o4",
        externalId: "4",
        titleId: "t1",
        machineId: "m2",
        businessDate: "2026-11-10",
        amountOre: 10_000,
      },
    ],
    prices: [
      // Inget pris mot kund: andelen räknas på vårt inköpspris (reservregeln).
      { titleId: "t1", unitCostOre: 4_013, validFrom: "2026-01-01" },
    ],
    agreements: [
      {
        storeId: "s1",
        validFrom: "2026-01-01",
        validTo: null,
        commissionBp: 5_000,
        monthlyRentOre: null,
        commissionBase: "profit_after_costs",
      },
      {
        storeId: "s2",
        validFrom: "2026-01-01",
        validTo: null,
        commissionBp: 1_000,
        monthlyRentOre: null,
      },
    ],
    placements: [
      { machineId: "m1", storeId: "s1", from: "2026-01-01", to: null },
      { machineId: "m2", storeId: "s2", from: "2026-01-01", to: null },
    ],
    settings: { vatRateBp: 0, cardFeeBp: 0 },
    stores: [
      { id: "s1", name: "Exempelbutiken" },
      { id: "s2", name: "Andra butiken" },
    ],
    machines: [
      { id: "m1", name: "Automat 1", code: "BL-001" },
      { id: "m2", name: "Automat 2", code: "BL-002" },
    ],
    titles: [{ id: "t1", name: "Exempelpack" }],
  };
}

function storeInput(storeId = "s1"): SnapshotInput {
  return {
    type: "butik",
    month: "2026-11",
    organization: ORG,
    sources: sources(),
    generatedAt: "2026-12-02T05:00:00.000Z",
    storeId,
  };
}

describe("snapshotShareFallbackWarning", () => {
  it("butiksrapport med en titel utan pris mot kund: varning med titeln", () => {
    const w = snapshotShareFallbackWarning(storeInput());
    expect(w).toMatchObject({
      title: "1 såld titel saknar pris mot kund",
      list: "Exempelpack (2 order)",
      orders: 2,
      storeIds: ["s1"],
      period: { start: "2026-11-01", end: "2026-11-30" },
    });
  });

  it("ingen varning för en butik med provision eller för andra rapporter", () => {
    expect(snapshotShareFallbackWarning(storeInput("s2"))).toBeNull();
    expect(snapshotShareFallbackWarning({ ...storeInput(), type: "delagare" })).toBeNull();
    expect(snapshotShareFallbackWarning({ ...storeInput(), type: "bokforing" })).toBeNull();
  });

  it("samlad rapport: butikerna i rapporten", () => {
    const group: SnapshotInput = {
      ...storeInput(),
      type: "samlad",
      storeId: null,
      groupStores: [storeInput("s1"), storeInput("s2")],
    };
    expect(snapshotShareFallbackWarning(group)?.storeIds).toEqual(["s1"]);
  });

  it("eget datum: bara rapportens dagar", () => {
    const w = snapshotShareFallbackWarning({
      ...storeInput(),
      period: { start: "2026-11-05", end: "2026-11-20" },
    });
    expect(w?.orders).toBe(1);
  });

  it("ögonblicksbilden (det butiken får) innehåller ingen varning; beloppet följer reservregeln", () => {
    const snap = buildSnapshot(storeInput());
    expect(JSON.stringify(snap)).not.toMatch(/pris mot kund|saknar/i);
    if (snap.type !== "butik") throw new Error("fel typ");
    // Andelen på vårt inköpspris, som förut: (2 × 10 000 − 2 × 4 013) / 2 = 5 987.
    expect(snap.report.compensation.totalOre).toBe(5_987);
  });
});
