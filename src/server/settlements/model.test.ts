import { describe, expect, it } from "vitest";

import { krText } from "@/reports";
import { CONTRACT_PAYOUT_DAY } from "@/reports/contract-pdf";
import { buildStoreReport } from "@/reports/store-report";
import { agreement, ord, sources } from "@/reports/testing/fixtures";

import {
  correctionStep,
  paidCompareLine,
  paidDifference,
  paidDifferenceLine,
  paidWhichQuestion,
  parseCorrections,
  parseStatement,
  payoutDueDate,
  refundsDueLine,
  settlementFileName,
  settlementHtml,
  settlementMonthFor,
  settlementState,
  statementFromReport,
  withCorrections,
} from "./model";

const plain = (s: string) => s.replace(/ /g, " ");

function report() {
  const src = sources({
    orders: [ord("2026-10-03"), ord("2026-10-04", { amountOre: 5900 })],
    agreements: [
      agreement("s-1", "2026-01-01", null, { commissionBp: 1000, monthlyRentOre: 6200 }),
    ],
  });
  return buildStoreReport(src, "s-1", "2026-10");
}

describe("statementFromReport", () => {
  it("beloppet är rapportens ersättning och stegen summerar till det", () => {
    const r = report();
    const st = statementFromReport(r);
    expect(st.totalOre).toBe(r.compensation.totalOre);
    expect(st.steps.reduce((n, s) => n + s.amountOre, 0)).toBe(r.compensation.totalOre);
    expect(st.steps.some((s) => s.label === "")).toBe(false);
    expect(st.month).toBe("2026-10");
    expect(st.orders).toBe(2);
    expect(st.salesInclVatOre).toBe(r.sales.grossOre);
  });

  it("sparar bara uträkningen: inga titlar, automater eller veckor", () => {
    const json = JSON.stringify(statementFromReport(report()));
    expect(json).not.toMatch(/topTitles|machines|weeks|titleId|machineId/);
  });

  it("läses tillbaka; fel form ger null", () => {
    const st = statementFromReport(report());
    expect(parseStatement(JSON.parse(JSON.stringify(st)))).toEqual(st);
    expect(parseStatement({ ...st, version: 2 })).toBeNull();
    expect(parseStatement({ ...st, totalOre: 1.5 })).toBeNull();
    expect(parseStatement(null)).toBeNull();
  });

  it("köp som ska betalas tillbaka till kunder: upplysning, inte en del av beloppet", () => {
    const src = sources({
      orders: [ord("2026-10-03"), ord("2026-10-04", { amountOre: 5900 })],
      agreements: [agreement("s-1", "2026-01-01", null, { commissionBp: 1000 })],
      customerRefundsDue: [
        {
          machineId: "m-1",
          businessDate: "2026-10-05",
          tradeNo: "quote_a",
          amountOre: 15_800,
          packs: 2,
          refunded: false,
        },
      ],
    });
    const plainSt = statementFromReport(report());
    // Utan sådana köp: inga nya fält (samma JSON som förut, så sameComputed inte ändras).
    expect("customerRefundsDueOre" in plainSt).toBe(false);
    expect(refundsDueLine(plainSt)).toBeNull();
    const st = statementFromReport(buildStoreReport(src, "s-1", "2026-10"));
    expect(st.customerRefundsDueOre).toBe(15_800);
    expect(st.customerRefundsDueCount).toBe(1);
    expect(st.totalOre).toBe(
      statementFromReport(buildStoreReport({ ...src, customerRefundsDue: [] }, "s-1", "2026-10"))
        .totalOre,
    );
    // Läses tillbaka med och utan fälten, i samma ordning (JSON-jämförelsen i sameComputed).
    const back = parseStatement(JSON.parse(JSON.stringify(st)));
    expect(back).toEqual(st);
    expect(JSON.stringify(back)).toBe(JSON.stringify(st));
    expect(JSON.stringify(parseStatement(JSON.parse(JSON.stringify(plainSt))))).toBe(
      JSON.stringify(plainSt),
    );
    expect(parseStatement({ ...st, customerRefundsDueOre: 1.5 })).toBeNull();
    const line = plain(refundsDueLine(st)!);
    expect(line).toBe(
      "Köp som ska betalas tillbaka till kunder: 158 kr · 1 köp. Ingår inte i försäljningen eller beloppet.",
    );
    const html = plain(
      settlementHtml({
        organizationName: "Org",
        statement: st,
        amountOre: st.totalOre,
        paidOn: null,
        reference: "abc",
      }),
    );
    expect(html).toContain("Köp som ska betalas tillbaka till kunder: 158 kr");
    expect(html).not.toMatch(/vndy/i);
    expect(
      plain(
        settlementHtml({
          organizationName: "Org",
          statement: plainSt,
          amountOre: plainSt.totalOre,
          paidOn: null,
          reference: "abc",
        }),
      ),
    ).not.toContain("tillbaka till kunder");
  });
});

describe("status och datum", () => {
  it("betald, obetald eller inget att betala", () => {
    expect(settlementState(100, null)).toBe("unpaid");
    expect(settlementState(100, "2026-11-05")).toBe("paid");
    expect(settlementState(0, null)).toBe("nothing");
    expect(settlementState(-500, null)).toBe("owed");
  });

  it("sista dag = avtalets utbetalningsdag månaden efter", () => {
    expect(payoutDueDate("2026-10")).toBe(`2026-11-${CONTRACT_PAYOUT_DAY}`);
    expect(payoutDueDate("2026-12")).toBe(`2027-01-${CONTRACT_PAYOUT_DAY}`);
  });

  it("avräkningsmånaden är förra månaden, även över årsskiftet", () => {
    expect(settlementMonthFor("2026-11-01")).toBe("2026-10");
    expect(settlementMonthFor("2027-01-31")).toBe("2026-12");
  });

  it("filnamnet är ASCII", () => {
    expect(settlementFileName("Kafé Åkersberga & Co", "2026-10")).toBe(
      "avrakning-kafe-akersberga-co-2026-10.pdf",
    );
    expect(settlementFileName("???", "2026-10")).toBe("avrakning-butik-2026-10.pdf");
  });
});

describe("settlementHtml", () => {
  const st = statementFromReport(report());

  it("visar beloppet och status", () => {
    const html = plain(
      settlementHtml({
        organizationName: "Binderlab AB",
        statement: st,
        amountOre: st.totalOre,
        paidOn: null,
        reference: "abcd1234",
      }),
    );
    expect(html).toContain("Betalas senast 15 november 2026");
    expect(html).toContain("Att betala ut");
    const paid = plain(
      settlementHtml({
        organizationName: "Binderlab AB",
        statement: st,
        amountOre: st.totalOre,
        paidOn: "2026-11-05",
        reference: "abcd1234",
      }),
    );
    expect(paid).toContain("Betald 5 november 2026");
  });

  it("drar av förskott på en obetald: Redan betalt i förskott och Kvar att betala", () => {
    const adv = {
      paymentId: "p-1",
      storeId: "s-1",
      paidOn: "2026-10-16",
      month: "2026-10",
      start: "2026-10-01",
      end: "2026-10-14",
      amountOre: 1_000,
    } as const;
    const base = {
      organizationName: "Binderlab AB",
      statement: st,
      paidOn: null,
      reference: "abcd1234",
      advances: [adv],
    };
    const html = plain(settlementHtml({ ...base, amountOre: st.totalOre }));
    expect(html).toContain("Redan betalt i förskott");
    expect(html).toContain("1–14 oktober 2026, betalt 16 oktober 2026");
    expect(html).toContain(
      `Kvar att betala</td><td class="n">${plain(krText(st.totalOre - 1_000))}`,
    );
    expect(html).toContain(`<p class="amount">${plain(krText(st.totalOre - 1_000))}</p>`);
    const over = plain(settlementHtml({ ...base, amountOre: 600 }));
    expect(over).toContain(`<p class="amount">${plain(krText(0))}</p>`);
    expect(over).toContain("För mycket betalt");
    expect(over).toContain(`Butiken har fått ${plain(krText(400))} för mycket.`);
    // Betald: förskottet ingår i det betalda, inget dras av.
    const paid = plain(settlementHtml({ ...base, amountOre: st.totalOre, paidOn: "2026-11-05" }));
    expect(paid).not.toContain("Kvar att betala");
    expect(paid).toContain("Det ingår i det som betalades.");
    expect(paid).toContain(`<p class="amount">${plain(krText(st.totalOre))}</p>`);
  });

  it("escapar namn och har inga skript eller externa resurser", () => {
    const html = settlementHtml({
      organizationName: "<script>x</script>",
      statement: { ...st, storeName: '"><img src=x>' },
      amountOre: 0,
      paidOn: null,
      reference: "abcd1234",
    });
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/https?:\/\//);
    expect(plain(html)).toContain("Inget att betala ut");
  });
});

describe("betalt mot rapporten mot dagens uträkning", () => {
  // Sega gubben, oktober: betalt 8 388,08 kr, rapporten 8 072,18 kr, i dag 9 178,28 kr.
  const sega = { paidOre: 838_808, reportOre: 807_218, liveOre: 917_828, correctedOre: 0 };

  it("skillnaden är dagens uträkning minus betalt minus redan rättat", () => {
    expect(paidDifference(sega)).toBe(79_020);
    expect(paidDifference({ ...sega, correctedOre: 79_020 })).toBe(0);
  });

  it("raden säger alla tre beloppen, betalt först", () => {
    expect(plain(paidCompareLine(sega)!)).toBe(
      "Betalt 8 388,08 kr. Rapporten butiken fick: 8 072,18 kr. Dagens uträkning: 9 178,28 kr.",
    );
    expect(plain(paidDifferenceLine(79_020))).toBe("Butiken ska ha 790,20 kr till.");
    expect(plain(paidDifferenceLine(-1_200))).toBe("Butiken har fått 12 kr för mycket.");
  });

  it("ingen rad när betalt, rapport och dagens uträkning är samma", () => {
    expect(
      paidCompareLine({ paidOre: 5_000, reportOre: 5_000, liveOre: 5_000, correctedOre: 0 }),
    ).toBeNull();
    expect(
      paidCompareLine({ paidOre: 5_000, reportOre: null, liveOre: 5_000, correctedOre: 0 }),
    ).toBeNull();
    // En skillnad som redan ligger som rättelse räknas inte en gång till.
    expect(
      paidCompareLine({ paidOre: 5_000, reportOre: null, liveOre: 6_000, correctedOre: 1_000 }),
    ).toBeNull();
  });

  it("frågan när rapporten säger ett annat belopp", () => {
    expect(plain(paidWhichQuestion(807_218, 838_808))).toBe(
      "Rapporten butiken fick säger 8 072,18 kr. Dagens uträkning säger 8 388,08 kr. Vilket belopp har du betalat?",
    );
  });

  it("en rättelse blir en egen rad och ingår i summan", () => {
    const c = {
      sourceId: "11111111-1111-4111-8111-111111111111",
      month: "2026-10" as const,
      amountOre: 79_020,
      paidOre: 838_808,
      liveOre: 917_828,
      at: "2026-11-19T10:00:00.000Z",
      by: null,
    };
    const step = correctionStep(c);
    expect(step.label).toBe("Rättelse för oktober 2026");
    expect(plain(step.calculation)).toBe("Betalt 8 388,08 kr, rätt belopp 9 178,28 kr");
    const statement = statementFromReport(report());
    const corrected = withCorrections(statement, [c]);
    expect(corrected.totalOre).toBe(statement.totalOre + 79_020);
    expect(corrected.steps).toHaveLength(statement.steps.length + 1);
    expect(parseStatement(corrected)).not.toBeNull();
    expect(parseCorrections([c, { sourceId: "x" }, null])).toEqual([c]);
    expect(withCorrections(statement, [])).toBe(statement);
  });
});
