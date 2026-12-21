/**
 * Köp som inte levererades (./undelivered.ts): butikens ersättning räknas på det
 * betalsystemet levererade. Allt är påhittat.
 */

import { describe, expect, it } from "vitest";

import type { StoreAgreement } from "@/domain";

import { buildStoreGroupReport, type GroupCompany } from "./store-group";
import { assertStoreReportSafe, buildStoreReport, type StoreReport } from "./store-report";
import { agreement, ord, placement, price, sources } from "./testing/fixtures";
import type { SourceDeliveryDay } from "./types";
import {
  undeliveredDays,
  undeliveredForLedger,
  undeliveredNote,
  undeliveredOreOf,
} from "./undelivered";

const plain = (s: string) => s.replace(/\u00a0|\u202f/g, " ");

function day(date: string, p: Partial<SourceDeliveryDay> = {}): SourceDeliveryDay {
  return {
    machineId: "m-1",
    date,
    deliveredOre: 0,
    owedOre: 0,
    needsRefundOre: 0,
    countedOre: 0,
    ...p,
  };
}

const split = (storeId = "s-1", extra: Partial<StoreAgreement> = {}): StoreAgreement => ({
  storeId,
  validFrom: "2026-01-01",
  validTo: null,
  commissionBp: 5_000,
  monthlyRentOre: null,
  commissionBase: "profit_after_costs",
  lossTreatment: "zero",
  ...extra,
});

describe("beloppet per automat och dag", () => {
  it("min(köp som kanske inte kom ut, max(0, räknat − levererat))", () => {
    // Det verkliga fallet (summerat): räknat 28 687 kr, varav 3 615 kr NEEDS_REFUND,
    // levererat 26 856 kr → 1 831 kr.
    expect(
      undeliveredOreOf(
        day("2026-12-11", {
          countedOre: 2_868_700,
          needsRefundOre: 361_500,
          deliveredOre: 2_685_600,
        }),
      ),
    ).toBe(183_100);
    // Aldrig mer än köpen där varan kanske inte kom ut.
    expect(
      undeliveredOreOf(day("x", { countedOre: 10_000, needsRefundOre: 2_000, deliveredOre: 0 })),
    ).toBe(2_000);
    // Levererat mer än vi räknat: inget avdrag.
    expect(
      undeliveredOreOf(
        day("x", { countedOre: 10_000, needsRefundOre: 2_000, deliveredOre: 12_000 }),
      ),
    ).toBe(0);
    // Inga sådana köp: inget avdrag, även om summorna skiljer.
    expect(
      undeliveredOreOf(day("x", { countedOre: 10_000, needsRefundOre: 0, deliveredOre: 5_000 })),
    ).toBe(0);
    // Dagssumman saknas: inget avdrag.
    expect(
      undeliveredOreOf(
        day("x", { countedOre: 10_000, needsRefundOre: 2_000, deliveredOre: null, owedOre: null }),
      ),
    ).toBe(0);
  });

  it("dagarna som spelar roll: avdrag, skuld eller saknad dagssumma", () => {
    const days = undeliveredDays([
      day("2026-12-01", { countedOre: 5_000, deliveredOre: 5_000 }),
      day("2026-12-02", { countedOre: 5_000, needsRefundOre: 2_000, deliveredOre: 4_000 }),
      day("2026-12-03", { countedOre: 5_000, needsRefundOre: 2_000, deliveredOre: null }),
    ]);
    expect(days).toEqual([
      { machineId: "m-1", date: "2026-12-02", amountOre: 1_000, owedOre: 0, missing: false },
      { machineId: "m-1", date: "2026-12-03", amountOre: 0, owedOre: 0, missing: true },
    ]);
    // Samma lista till liggaren för samma dagar (liggaren byggs inte om per butik).
    const src = [
      day("2026-12-02", { countedOre: 5_000, needsRefundOre: 2_000, deliveredOre: 4_000 }),
    ];
    expect(undeliveredForLedger(src)).toBe(undeliveredForLedger(src));
    expect(undeliveredForLedger(undefined)).toBeUndefined();
  });

  it("texten under raden", () => {
    expect(undeliveredNote(0)).toBe("Kunden fick inte varan. Beloppet räknas inte i ersättningen.");
    expect(plain(undeliveredNote(57_500))).toBe(
      "Kunden fick inte varan. Beloppet räknas inte i ersättningen. Varav 575 kr ska betalas tillbaka till kunder.",
    );
  });
});

describe("vinstdelning: avdraget dras som en återbetalning", () => {
  // Tre pack à 199 kr (inköp 100 kr), inga avgifter, ingen moms. Ett köp på två pack
  // (398 kr) väntade på återbetalning; betalsystemet levererade 199 kr + 199 kr av 597 kr.
  const orders = [
    ord("2026-12-11", { amountOre: 19_900 }),
    ord("2026-12-11", { amountOre: 19_900 }),
    ord("2026-12-11", { amountOre: 19_900 }),
  ];
  const base = {
    orders,
    prices: [price("t-a", 10_000, "2026-01-01")],
    agreements: [split()],
  };
  const days = [
    day("2026-12-11", {
      countedOre: 59_700,
      needsRefundOre: 39_800,
      deliveredOre: 39_800,
      owedOre: 9_900,
    }),
  ];

  it("butiken får sin andel av det som levererades", () => {
    const without = buildStoreReport(sources(base), "s-1", "2026-12");
    const r = buildStoreReport(sources({ ...base, deliveryDays: days }), "s-1", "2026-12");
    // Utan avdrag: vinst 597 − 300 = 297 kr, andel 148,50 kr.
    expect(without.compensation.totalOre).toBe(14_850);
    expect(without.compensation.undelivered).toBeUndefined();
    // Med: 199 kr levererades inte, och det packet (inköp 100 kr) blev kvar i automaten.
    // Vinst 597 − 199 − (300 − 100) = 198 kr, andel 99 kr.
    const s = r.compensation.splits[0]!;
    expect(s).toMatchObject({
      salesInclVatOre: 59_700,
      refundsOre: 0,
      undeliveredOre: 19_900,
      undeliveredOwedOre: 9_900,
      undeliveredPurchasesOre: 10_000,
      undeliveredCardFeesOre: 0,
      purchasesOre: 20_000,
      profitOre: 19_800,
      storeShareOre: 9_900,
    });
    expect(r.compensation.totalOre).toBe(9_900);
    expect(r.compensation.undelivered).toMatchObject({
      amountOre: 19_900,
      owedOre: 9_900,
      commissionOre: 0,
      missingDays: [],
    });
    // Försäljningen (det kunderna betalade) ändras inte.
    expect(r.sales).toEqual(without.sales);
    expect(() => assertStoreReportSafe(r)).not.toThrow();
    expect(JSON.stringify(r)).not.toMatch(/vndy/i);
  });

  it("en återbetalning från kundärenden står kvar för sig", () => {
    const r = buildStoreReport(
      sources({
        ...base,
        deliveryDays: days,
        refunds: [{ machineId: "m-1", refundedOn: "2026-12-12", amountOre: 1_000 }],
      }),
      "s-1",
      "2026-12",
    );
    expect(r.compensation.splits[0]).toMatchObject({ refundsOre: 1_000, undeliveredOre: 19_900 });
    expect(r.compensation.splits[0]!.profitOre).toBe(19_800 - 1_000);
  });

  it("saknad dagssumma: inget avdrag, dagen står i underlaget", () => {
    const r = buildStoreReport(
      sources({
        ...base,
        deliveryDays: [
          day("2026-12-11", {
            countedOre: 59_700,
            needsRefundOre: 39_800,
            deliveredOre: null,
            owedOre: null,
          }),
        ],
      }),
      "s-1",
      "2026-12",
    );
    expect(r.compensation.totalOre).toBe(14_850);
    expect(r.compensation.splits[0]!.undeliveredOre).toBeUndefined();
    expect(r.compensation.undelivered).toMatchObject({ amountOre: 0, missingDays: ["2026-12-11"] });
    expect(r.compensation.undelivered!.evidence.dates).toEqual(["2026-12-11"]);
    expect(r.compensation.undelivered!.evidence.rule).toMatch(/dagssumma saknas för en dag/);
    expect(r.compensation.undelivered!.evidence.rule).not.toMatch(/vndy/i);
  });

  it("en dag utanför perioden eller i en annan butik räknas inte", () => {
    const src = sources({
      ...base,
      placements: [
        placement("m-1", "s-1", "2025-01-01", "2026-12-14"),
        placement("m-1", "s-2", "2026-12-15", null),
      ],
      agreements: [split(), split("s-2")],
      deliveryDays: [
        ...days,
        day("2026-12-20", { countedOre: 10_000, needsRefundOre: 10_000, deliveredOre: 0 }),
        day("2026-11-30", { countedOre: 10_000, needsRefundOre: 10_000, deliveredOre: 0 }),
      ],
    });
    expect(buildStoreReport(src, "s-1", "2026-12").compensation.undelivered!.amountOre).toBe(
      19_900,
    );
    // s-2 har avdraget den 20 december, men inga order den dagen: förlust ger 0 kr.
    const other = buildStoreReport(src, "s-2", "2026-12");
    expect(other.compensation.undelivered!.amountOre).toBe(10_000);
    expect(other.compensation.totalOre).toBe(0);
  });

  it("eget datum: bara intervallets dagar", () => {
    const src = sources({ ...base, deliveryDays: days });
    const r = buildStoreReport(src, "s-1", { start: "2026-12-11", end: "2026-12-20" });
    expect(r.compensation.undelivered!.amountOre).toBe(19_900);
    expect(r.compensation.totalOre).toBe(9_900);
    const none = buildStoreReport(src, "s-1", { start: "2026-12-12", end: "2026-12-20" });
    expect(none.compensation.undelivered).toBeUndefined();
  });
});

describe("vinstdelning: inköp och kortavgifter för det som inte levererades", () => {
  // Kortavgift 2 %. Fyra pack à 200 kr (inköp 100 kr, pris mot kund saknas). Ett köp på två
  // pack (o-nr-1, o-nr-2, 400 kr) väntade på återbetalning; betalsystemet levererade 600 kr
  // av 800 kr: 200 kr levererades inte, varav 50 kr ska betalas tillbaka (150 kr drogs aldrig).
  const orders = [
    ord("2026-12-11", { amountOre: 20_000, id: "o-ok-1" }),
    ord("2026-12-11", { amountOre: 20_000, id: "o-ok-2" }),
    ord("2026-12-11", { amountOre: 20_000, id: "o-nr-1" }),
    ord("2026-12-11", { amountOre: 20_000, id: "o-nr-2" }),
  ];
  const base = {
    orders,
    prices: [price("t-a", 10_000, "2026-01-01")],
    agreements: [split()],
    settings: { vatRateBp: 0, cardFeeBp: 200 },
  };
  const nr = (ids?: string[]) => [
    day("2026-12-11", {
      countedOre: 80_000,
      needsRefundOre: 40_000,
      deliveredOre: 60_000,
      owedOre: 5_000,
      ...(ids ? { needsRefundOrderIds: ids } : {}),
    }),
  ];

  it("inköpet för varorna som blev kvar och kortavgiften för det som aldrig drogs ingår inte", () => {
    const without = buildStoreReport(sources(base), "s-1", "2026-12");
    // Utan avdrag: vinst 800 − 400 − 16 = 384 kr, andel 192 kr.
    expect(without.compensation.totalOre).toBe(19_200);
    const r = buildStoreReport(
      sources({ ...base, deliveryDays: nr(["o-nr-1", "o-nr-2"]) }),
      "s-1",
      "2026-12",
    );
    // Inköp för det som inte levererades: 200 kr × 200 / 400 = 100 kr. Kortavgift för det som
    // aldrig drogs: 8 kr × 150 / 400 = 3 kr. Vinst 800 − 200 − 300 − 13 = 287 kr, andel 143,50 kr.
    expect(r.compensation.splits[0]).toMatchObject({
      undeliveredOre: 20_000,
      undeliveredOwedOre: 5_000,
      undeliveredPurchasesOre: 10_000,
      undeliveredCardFeesOre: 300,
      purchasesOre: 30_000,
      cardFeesOre: 1_300,
      profitOre: 28_700,
      storeShareOre: 14_350,
    });
    const figures = r.compensation.splits[0]!.evidence.figures.map((f) => f.label);
    expect(figures).toContain("Inköp för varor som inte levererades (ej med)");
    expect(figures).toContain("Kortavgifter för det som inte drogs (ej med)");
    expect(() => assertStoreReportSafe(r)).not.toThrow();
  });

  it("orderna bakom beloppet avgör (inte automatens alla order)", () => {
    // NEEDS_REFUND-orderna är dyrare än de andra: deras inköp räknas, inte dagens snitt.
    const priced = {
      ...base,
      orders: [
        ord("2026-12-11", { amountOre: 20_000, id: "o-ok-1", titleId: "t-a" }),
        ord("2026-12-11", { amountOre: 20_000, id: "o-ok-2", titleId: "t-a" }),
        ord("2026-12-11", { amountOre: 20_000, id: "o-nr-1", titleId: "t-b" }),
        ord("2026-12-11", { amountOre: 20_000, id: "o-nr-2", titleId: "t-b" }),
      ],
      prices: [price("t-a", 5_000, "2026-01-01"), price("t-b", 15_000, "2026-01-01")],
    };
    const byIds = buildStoreReport(
      sources({ ...priced, deliveryDays: nr(["o-nr-1", "o-nr-2"]) }),
      "s-1",
      "2026-12",
    );
    // 300 kr × 200 / 400 = 150 kr.
    expect(byIds.compensation.splits[0]!.undeliveredPurchasesOre).toBe(15_000);
    // Utan id (portalen): automatens order den dagen, 400 kr × 200 / 800 = 100 kr.
    const byDay = buildStoreReport(sources({ ...priced, deliveryDays: nr() }), "s-1", "2026-12");
    expect(byDay.compensation.splits[0]!.undeliveredPurchasesOre).toBe(10_000);
  });

  it("raden visar sin egen skuld när vinstdelningen har flera rader", () => {
    const src = sources({
      ...base,
      orders: [
        ...orders,
        ord("2026-12-20", { amountOre: 20_000, id: "o-b-1" }),
        ord("2026-12-20", { amountOre: 20_000, id: "o-b-2" }),
      ],
      agreements: [
        split("s-1", { validTo: "2026-12-15" }),
        split("s-1", { validFrom: "2026-12-16", commissionBp: 4_000 }),
      ],
      deliveryDays: [
        ...nr(["o-nr-1", "o-nr-2"]),
        day("2026-12-20", {
          countedOre: 40_000,
          needsRefundOre: 20_000,
          deliveredOre: 30_000,
          owedOre: 0,
          needsRefundOrderIds: ["o-b-2"],
        }),
      ],
    });
    const r = buildStoreReport(src, "s-1", "2026-12");
    const splits = r.compensation.splits;
    expect(splits.map((x) => [x.undeliveredOre, x.undeliveredOwedOre])).toEqual([
      [20_000, 5_000],
      [10_000, 0],
    ]);
    expect(r.compensation.undelivered!.owedOre).toBe(5_000);
  });
});

describe("provision: provisionen räknas inte på det som inte levererades", () => {
  // Moms 25 %, provision 10 %: tre order à 100 kr, 50 kr levererades inte.
  const src = (deliveryDays?: SourceDeliveryDay[]) =>
    sources({
      settings: { vatRateBp: 2500, cardFeeBp: 0 },
      orders: [
        ord("2026-12-05", { amountOre: 10_000 }),
        ord("2026-12-05", { amountOre: 10_000 }),
        ord("2026-12-05", { amountOre: 10_000 }),
      ],
      agreements: [
        agreement("s-1", "2026-01-01", null, { commissionBp: 1000, monthlyRentOre: 50_000 }),
      ],
      ...(deliveryDays ? { deliveryDays } : {}),
    });

  it("ett steg med minus efter provisionen, hyran påverkas inte", () => {
    const without = buildStoreReport(src(), "s-1", "2026-12");
    // Provision 3 × round(8 000 × 10 %) = 2 400; hyra 500 kr.
    expect(without.compensation.commissionOre).toBe(2_400);
    expect(without.compensation.totalOre).toBe(52_400);
    const r = buildStoreReport(
      src([
        day("2026-12-05", {
          countedOre: 30_000,
          needsRefundOre: 10_000,
          deliveredOre: 25_000,
          owedOre: 2_000,
        }),
      ]),
      "s-1",
      "2026-12",
    );
    const c = r.compensation;
    // 50 kr inkl. moms = 40 kr exkl. moms; 10 % = 4 kr.
    expect(c.steps.map((s) => s.kind)).toEqual(["commission", "undelivered", "rent", "total"]);
    const step = c.steps[1]!;
    expect(step.label).toBe("Köp som inte levererades");
    expect(plain(step.calculation)).toBe(
      "10 % av 40,00 kr exkl. moms (50,00 kr inkl. moms) = −4,00 kr",
    );
    expect(step.amountOre).toBe(-400);
    expect(c.commissionOre).toBe(2_000);
    expect(c.rentOre).toBe(50_000);
    expect(c.totalOre).toBe(52_000);
    expect(c.undelivered).toMatchObject({ amountOre: 5_000, owedOre: 2_000, commissionOre: 400 });
    expect(() => assertStoreReportSafe(r)).not.toThrow();
  });

  it("bara hyra: inget avdrag och ingen rad", () => {
    const r = buildStoreReport(
      sources({
        orders: [ord("2026-12-05", { amountOre: 10_000 })],
        agreements: [agreement("s-1", "2026-01-01", null, { monthlyRentOre: 50_000 })],
        deliveryDays: [
          day("2026-12-05", { countedOre: 10_000, needsRefundOre: 10_000, deliveredOre: 0 }),
        ],
      }),
      "s-1",
      "2026-12",
    );
    expect(r.compensation.totalOre).toBe(50_000);
    expect(r.compensation.undelivered).toBeUndefined();
    expect(r.compensation.steps.some((s) => s.kind === "undelivered")).toBe(false);
  });
});

describe("samlad rapport och äldre ögonblicksbilder", () => {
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

  it("den samlade rapporten summerar butikernas avdrag och ersättning", () => {
    const src = sources({
      placements: [
        placement("m-1", "s-1", "2025-01-01", null),
        placement("m-2", "s-2", "2025-01-01", null),
      ],
      prices: [price("t-a", 10_000, "2026-01-01")],
      agreements: [split(), agreement("s-2", "2026-01-01", null, { commissionBp: 1000 })],
      orders: [
        ord("2026-12-11", { amountOre: 19_900 }),
        ord("2026-12-11", { amountOre: 19_900 }),
        ord("2026-12-11", { amountOre: 10_000, machineId: "m-2" }),
      ],
      deliveryDays: [
        day("2026-12-11", {
          countedOre: 39_800,
          needsRefundOre: 19_900,
          deliveredOre: 19_900,
          owedOre: 5_000,
        }),
        day("2026-12-11", {
          machineId: "m-2",
          countedOre: 10_000,
          needsRefundOre: 10_000,
          deliveredOre: 4_000,
          owedOre: 6_000,
        }),
      ],
    });
    const period = { start: "2026-12-01", end: "2026-12-31" };
    const parts = ["s-1", "s-2"].map((id) => ({
      name: id,
      report: buildStoreReport(src, id, "2026-12"),
    }));
    const g = buildStoreGroupReport({ month: "2026-12", period, company, parts });
    expect(g.undelivered).toEqual({ amountOre: 19_900 + 6_000, owedOre: 5_000 + 6_000 });
    expect(g.totals.compensationOre).toBe(
      parts.reduce((n, p) => n + p.report.compensation.totalOre, 0),
    );
    // Utan avdrag: ingen rad.
    const none = buildStoreGroupReport({
      month: "2026-12",
      period,
      company,
      parts: ["s-1", "s-2"].map((id) => ({
        name: id,
        report: buildStoreReport({ ...src, deliveryDays: undefined }, id, "2026-12"),
      })),
    });
    expect(none.undelivered).toBeUndefined();
  });

  it("en sparad rapport från före 1.6.0 läses som förut", () => {
    const r = buildStoreReport(
      sources({
        orders: [ord("2026-12-05")],
        agreements: [split()],
        prices: [price("t-a", 1, "2026-01-01")],
      }),
      "s-1",
      "2026-12",
    );
    const old = JSON.parse(JSON.stringify(r)) as StoreReport;
    expect("undelivered" in old.compensation).toBe(false);
    expect("undeliveredOre" in old.compensation.splits[0]!).toBe(false);
    expect(() => assertStoreReportSafe(old)).not.toThrow();
  });
});
