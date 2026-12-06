/**
 * Samlad butiksrapport: en rapport till butiksägaren för alla dess butiker. Beloppen per
 * butik är butiksrapportens; fakturablocket räknar momsen på summan och drar av det som
 * redan är betalt per butik, bara för rapportens dagar. Allt är påhittat.
 */

import { describe, expect, it } from "vitest";

import {
  BASIS_REV,
  invoiceRows,
  paymentsFromSettlements,
  withPaymentShares,
  type StoreBasis,
} from "./store-basis";
import {
  assertStoreGroupSafe,
  buildStoreGroupReport,
  groupInvoice,
  type GroupCompany,
  type GroupPart,
} from "./store-group";
import { buildStoreReport } from "./store-report";
import { agreement, ord, placement, sources } from "./testing/fixtures";

const COMPANY: GroupCompany = {
  id: "c-1",
  name: "Exempelkiosker AB",
  orgNumber: "559900-0001",
  vatNumber: null,
  address: "Påhittad väg 1, 111 11 Stad",
  contactName: "Kim Exempel",
  email: "kim@example.se",
  invoiceEmail: "faktura@example.se",
};

const BASIS: StoreBasis = {
  rev: BASIS_REV,
  payer: {
    name: "Automatbolaget AB",
    legal: true,
    orgNumber: "559000-0002",
    address: null,
    vatNumber: null,
  },
  contract: null,
  vatMode: "added",
  vatRateBp: 2500,
};

const PERIOD = { start: "2026-11-14", end: "2026-12-06" };

/** Två butiker: provision 10 % i s-1 och 20 % i s-2, order båda månaderna. */
function src() {
  return sources({
    placements: [
      placement("m-1", "s-1", "2025-01-01", null),
      placement("m-2", "s-2", "2025-01-01", null),
    ],
    agreements: [
      agreement("s-1", "2026-01-01", null, { commissionBp: 1000 }),
      agreement("s-2", "2026-01-01", null, { commissionBp: 2000 }),
    ],
    orders: [
      ord("2026-11-10", { amountOre: 10_000 }),
      ord("2026-11-14", { amountOre: 10_000 }),
      ord("2026-11-20", { amountOre: 20_000 }),
      ord("2026-12-02", { amountOre: 30_000 }),
      ord("2026-11-14", { amountOre: 50_000, machineId: "m-2" }),
      ord("2026-12-05", { amountOre: 50_000, machineId: "m-2" }),
    ],
  });
}

function part(storeId: string, name: string, basis: StoreBasis = BASIS): GroupPart {
  const report = buildStoreReport(src(), storeId, PERIOD);
  return { name, report: { ...report, basis } };
}

describe("samlad butiksrapport", () => {
  it("en sektion per butik med butiksrapportens belopp, och summan", () => {
    const r = buildStoreGroupReport({
      month: "2026-11",
      period: PERIOD,
      company: COMPANY,
      parts: [part("s-1", "Nordstan"), part("s-2", "Mobilia")],
    });
    // 10 % av 600 kr och 20 % av 1 000 kr.
    expect(r.stores.map((s) => [s.name, s.revenueOre, s.compensationOre])).toEqual([
      ["Nordstan", 60_000, 6_000],
      ["Mobilia", 100_000, 20_000],
    ]);
    expect(r.totals).toEqual({ revenueOre: 160_000, orders: 5, compensationOre: 26_000 });
    expect(r.period).toEqual(PERIOD);
    expect(r.conclusion.text.replace(/[\u00a0\u202f]/g, " ")).toBe(
      "Er ersättning för 14 nov.–6 dec. 2026 är 260,00 kr exklusive moms, för 2 butiker.",
    );
    expect(r.invoice.rows.map((x) => [x.label, x.amountOre])).toEqual([
      ["Ersättning exkl. moms", 26_000],
      ["Moms 25 %", 6_500],
      ["Att fakturera", 32_500],
    ]);
    expect(() => assertStoreGroupSafe(r)).not.toThrow();
  });

  it("det som redan är betalt dras av per butik, bara för rapportens dagar", () => {
    // s-1: 30 kr betalt för 1–14 nov. Gemensamt med rapporten: 14 nov. (andel 10 kr).
    // s-2: 40 kr betalt för 14–30 nov., helt inom rapporten.
    const pay = (storeId: string, start: string, end: string, amountOre: number) =>
      withPaymentShares(
        {
          ...BASIS,
          payments: paymentsFromSettlements([], "2026-11", "2026-12", [
            { paidOn: "2026-12-01", month: "2026-11", start, end, amountOre },
          ]),
        },
        PERIOD,
        (days) => buildStoreReport(src(), storeId, days).compensation.totalOre,
      );
    const parts = [
      part("s-1", "Nordstan", pay("s-1", "2026-11-01", "2026-11-14", 3_000)),
      part("s-2", "Mobilia", pay("s-2", "2026-11-14", "2026-11-30", 4_000)),
    ];
    const invoice = groupInvoice(parts, PERIOD);
    expect(invoice.rows.map((x) => [x.label, x.amountOre])).toEqual([
      ["Ersättning exkl. moms", 26_000],
      ["Moms 25 %", 6_500],
      ["Att fakturera", 32_500],
      ["Redan betalt 1 dec. 2026 (för 1–14 nov. 2026), Nordstan", 1_000],
      ["Redan betalt 1 dec. 2026 (för 14–30 nov. 2026), Mobilia", 4_000],
      ["Kvar att betala", 27_500],
    ]);
    // Samma avdrag som i butikens egen rapport.
    expect(invoiceRows(parts[0]!.report.basis!, parts[0]!.report).at(-2)?.amountOre).toBe(1_000);
    expect(invoice.notes[0]).toMatch(/^Nordstan: Betalningen 1 dec\. 2026 för 1–14 nov\. 2026/);
  });

  it("en butik som fått mer än sin egen faktura: det betalda räknas av på den samlade fakturan", () => {
    // s-1: 90 kr betalt för 14–30 nov. (helt inom rapporten), mer än butikens 75 kr att
    // fakturera. Bolaget har fått pengarna: den samlade fakturan drar av dem (kvar 235 kr),
    // annars fakturerar bolaget 90 kr för mycket.
    const paid: StoreBasis = {
      ...BASIS,
      payments: paymentsFromSettlements([], "2026-11", "2026-12", [
        {
          paidOn: "2026-12-01",
          month: "2026-11",
          start: "2026-11-14",
          end: "2026-11-30",
          amountOre: 9_000,
        },
      ]),
    };
    const parts = [part("s-1", "Nordstan", paid), part("s-2", "Mobilia")];
    // Butikens egen rapport visar inte det betalda (det blir mer än fakturan).
    expect(invoiceRows(paid, parts[0]!.report).map((x) => x.key)).toEqual([
      "amount",
      "vat",
      "total",
    ]);
    const invoice = groupInvoice(parts, PERIOD);
    expect(invoice.rows.map((x) => [x.label, x.amountOre])).toEqual([
      ["Ersättning exkl. moms", 26_000],
      ["Moms 25 %", 6_500],
      ["Att fakturera", 32_500],
      ["Redan betalt 1 dec. 2026 (för 14–30 nov. 2026), Nordstan", 9_000],
      ["Kvar att betala", 23_500],
    ]);
    expect(invoice.notes.join(" ")).not.toMatch(/mer än beloppet att betala/);
  });

  it("en butik utan ersättning som ändå fått en betalning: den räknas av på den samlade fakturan", () => {
    const empty = sources({ placements: [placement("m-3", "s-3", "2025-01-01", null)] });
    const paid: StoreBasis = {
      ...BASIS,
      payments: paymentsFromSettlements([], "2026-11", "2026-12", [
        {
          paidOn: "2026-12-01",
          month: "2026-11",
          start: "2026-11-14",
          end: "2026-11-30",
          amountOre: 1_500,
        },
      ]),
    };
    const zero = { ...buildStoreReport(empty, "s-3", PERIOD), basis: paid };
    const invoice = groupInvoice([part("s-1", "Nordstan"), { name: "Väla", report: zero }], PERIOD);
    expect(invoice.rows.map((x) => [x.label, x.amountOre])).toEqual([
      ["Ersättning exkl. moms", 6_000],
      ["Moms 25 %", 1_500],
      ["Att fakturera", 7_500],
      ["Redan betalt 1 dec. 2026 (för 14–30 nov. 2026), Väla", 1_500],
      ["Kvar att betala", 6_000],
    ]);
  });

  it("ingen ersättning: inget att fakturera för perioden", () => {
    const empty = sources({ placements: [placement("m-3", "s-3", "2025-01-01", null)] });
    const report = { ...buildStoreReport(empty, "s-3", PERIOD), basis: BASIS };
    const invoice = groupInvoice([{ name: "Väla", report }], PERIOD);
    expect(invoice.rows).toEqual([]);
    expect(invoice.empty).toBe("Inget att fakturera för 14 nov.–6 dec. 2026.");
  });

  it("butikerna måste gälla samma period", () => {
    const other = buildStoreReport(src(), "s-2", { start: "2026-11-15", end: "2026-12-06" });
    expect(() =>
      buildStoreGroupReport({
        month: "2026-11",
        period: PERIOD,
        company: COMPANY,
        parts: [part("s-1", "Nordstan"), { name: "Mobilia", report: other }],
      }),
    ).toThrow("olika perioder");
  });

  it("aldrig 33 %, styckkostnader, mål eller uppgjort; kontrollen stoppar förbjudna ord", () => {
    const r = buildStoreGroupReport({
      month: "2026-11",
      period: PERIOD,
      company: COMPANY,
      parts: [part("s-1", "Nordstan"), part("s-2", "Mobilia")],
    });
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/33 %|uppgjort|unitCost|styck|target|mål/i);
    expect(() =>
      assertStoreGroupSafe({ ...r, invoice: { ...r.invoice, notes: ["Inköp 300 kr"] } }),
    ).toThrow("otillåten text");
    expect(() =>
      assertStoreGroupSafe({ ...r, totals: { ...r.totals, profitOre: 1 } as never }),
    ).toThrow("otillåtet fält");
  });
});
