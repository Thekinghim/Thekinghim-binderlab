/**
 * Köp som ska betalas tillbaka till kunder (kunden har betalat men varan kom inte ut): orderna
 * är redan borttagna ur underlaget (src/server/reports/sources.ts), och butiksrapporten visar
 * köpen på en egen rad per butik, efter automatens placering köpdagen. Allt är påhittat.
 */

import { describe, expect, it } from "vitest";

import { buildStoreGroupReport, type GroupCompany } from "./store-group";
import {
  CUSTOMER_REFUNDS_DUE_RULE,
  assertStoreReportSafe,
  buildStoreReport,
  customerRefundStatus,
  type StoreReport,
} from "./store-report";
import { agreement, ord, placement, sources } from "./testing/fixtures";
import type { SourceCustomerRefundDue } from "./types";

function due(
  businessDate: string,
  p: Partial<SourceCustomerRefundDue> = {},
): SourceCustomerRefundDue {
  return {
    machineId: "m-1",
    businessDate,
    tradeNo: `quote_${businessDate}`,
    amountOre: 15_800,
    packs: 2,
    refunded: false,
    ...p,
  };
}

/** Två butiker med provision 10 %; m-1 flyttar från s-1 till s-2 den 20 november. */
function src(refunds: readonly SourceCustomerRefundDue[]) {
  return sources({
    placements: [
      placement("m-1", "s-1", "2025-01-01", "2026-11-19"),
      placement("m-1", "s-2", "2026-11-20", null),
      placement("m-2", "s-2", "2025-01-01", null),
    ],
    agreements: [
      agreement("s-1", "2026-01-01", null, { commissionBp: 1000 }),
      agreement("s-2", "2026-01-01", null, { commissionBp: 1000 }),
    ],
    orders: [ord("2026-11-03", { amountOre: 10_000 }), ord("2026-11-25", { amountOre: 10_000 })],
    customerRefundsDue: refunds,
  });
}

describe("köp som ska betalas tillbaka till kunder", () => {
  it("står på butiken där automaten stod köpdagen, ingår inte i försäljningen eller ersättningen", () => {
    const s = src([
      due("2026-11-05"),
      due("2026-11-10", { amountOre: 7900, packs: 1, refunded: true }),
      // Automaten stod i s-2 den dagen.
      due("2026-11-22", { amountOre: 12_900, packs: 1 }),
      // Utanför månaden.
      due("2026-10-30"),
      // Ingen automat.
      due("2026-11-06", { machineId: null }),
    ]);
    const without = buildStoreReport({ ...s, customerRefundsDue: [] }, "s-1", "2026-11");
    const r = buildStoreReport(s, "s-1", "2026-11");
    expect(r.sales).toEqual(without.sales);
    expect(r.compensation).toEqual(without.compensation);
    expect(without.customerRefundsDue).toBeUndefined();
    expect(r.customerRefundsDue).toMatchObject({ count: 2, packs: 3, amountOre: 23_700 });
    expect(r.customerRefundsDue!.items).toEqual([
      {
        date: "2026-11-05",
        machine: { id: "m-1", name: "Nordstan entré (BL-001)" },
        tradeNo: "quote_2026-11-05",
        amountOre: 15_800,
        packs: 2,
        refunded: false,
      },
      {
        date: "2026-11-10",
        machine: { id: "m-1", name: "Nordstan entré (BL-001)" },
        tradeNo: "quote_2026-11-10",
        amountOre: 7900,
        packs: 1,
        refunded: true,
      },
    ]);
    expect(r.customerRefundsDue!.evidence.rule).toBe(CUSTOMER_REFUNDS_DUE_RULE);
    expect(r.customerRefundsDue!.evidence.scope).toEqual({
      period: { start: "2026-11-01", end: "2026-11-30" },
      storeId: "s-1",
    });
    expect(() => assertStoreReportSafe(r)).not.toThrow();

    const other = buildStoreReport(s, "s-2", "2026-11");
    expect(other.customerRefundsDue).toMatchObject({ count: 1, amountOre: 12_900 });
    expect(other.customerRefundsDue!.items[0]!.date).toBe("2026-11-22");
  });

  it("eget datum: bara köpen i intervallet", () => {
    const s = src([due("2026-11-05"), due("2026-11-12", { amountOre: 4900, packs: 1 })]);
    const r = buildStoreReport(s, "s-1", { start: "2026-11-10", end: "2026-11-19" });
    expect(r.customerRefundsDue).toMatchObject({ count: 1, amountOre: 4900 });
    const none = buildStoreReport(s, "s-1", { start: "2026-11-13", end: "2026-11-19" });
    expect(none.customerRefundsDue).toBeUndefined();
  });

  it("status: väntar eller återbetalt (beror inte på när rapporten räknas)", () => {
    const item = {
      date: "2026-11-05",
      machine: { id: "m-1", name: "x" },
      tradeNo: "q",
      amountOre: 1,
      packs: 1,
      refunded: false,
    };
    expect(customerRefundStatus(item)).toBe("Väntar på återbetalning");
    expect(customerRefundStatus({ ...item, refunded: true })).toBe("Återbetalt till kund");
  });

  it("den samlade rapporten summerar butikerna", () => {
    const s = src([
      due("2026-11-05"),
      due("2026-11-22", { amountOre: 12_900, packs: 1 }),
      due("2026-11-23", { machineId: "m-2", amountOre: 4900, packs: 1 }),
    ]);
    const company: GroupCompany = {
      id: "c-1",
      name: "Exempelkiosker AB",
      orgNumber: "559900-0001",
      vatNumber: null,
      address: null,
      contactName: null,
      email: null,
      invoiceEmail: null,
    };
    const period = { start: "2026-11-01", end: "2026-11-30" };
    const parts = ["s-1", "s-2"].map((id) => ({
      name: id,
      report: buildStoreReport(s, id, "2026-11"),
    }));
    const g = buildStoreGroupReport({ month: "2026-11", period, company, parts });
    expect(g.customerRefundsDue).toEqual({ count: 3, packs: 4, amountOre: 33_600 });
    expect(g.totals.compensationOre).toBe(
      parts.reduce((n, p) => n + p.report.compensation.totalOre, 0),
    );
    const none = buildStoreGroupReport({
      month: "2026-11",
      period,
      company,
      parts: ["s-1", "s-2"].map((id) => ({
        name: id,
        report: buildStoreReport({ ...s, customerRefundsDue: undefined }, id, "2026-11"),
      })),
    });
    expect(none.customerRefundsDue).toBeUndefined();
  });

  it("en sparad rapport från före fältet läses som förut", () => {
    const r = buildStoreReport(src([]), "s-1", "2026-11");
    const old = JSON.parse(JSON.stringify(r)) as StoreReport;
    expect("customerRefundsDue" in old).toBe(false);
    expect(() => assertStoreReportSafe(old)).not.toThrow();
  });
});
