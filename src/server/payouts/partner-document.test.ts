import { describe, expect, it } from "vitest";

import {
  documentMoney,
  documentSpan,
  documentTotals,
  partnerDocumentHtml,
  documentFileName,
} from "./partner-document";
import type { PartnerDays } from "./partner-period";

/** Påhittade tal: 1 000 kr sålt, 40 avgift, 100 butik, 500 inköp, 100 moms, 260 vinst. */
export const DAYS: PartnerDays = {
  partnerName: "Partner X",
  start: "2026-10-01",
  end: "2026-10-31",
  amountOre: 63_000,
  reimbOre: 50_000,
  profitShareOre: 13_000,
  profitBp: 5_000,
  profitOre: 26_000,
  soldOre: 100_000,
  feesOre: 4_000,
  refundsOre: 0,
  storesOre: 10_000,
  vatOre: 10_000,
  orders: 10,
  unpricedOrders: 0,
  unknownStores: 0,
  lossOre: 0,
  reimburses: true,
  paidPayouts: [],
  advancePaidOre: 0,
  machines: [],
  titles: [],
  document: {
    packs: [{ name: "Pack <A>", count: 10, sumOre: 50_000 }],
    machines: [{ name: "Butik As automat", store: "Butik A", count: 10 }],
    stores: [
      {
        name: "Bolag AB",
        amountOre: 10_000,
        stores: [
          { name: "Butik A", amountOre: 6_000 },
          { name: "Butik B", amountOre: 4_000 },
        ],
      },
    ],
    providers: ["nayax", "loomis"],
    vatMode: "vmb",
    testOrders: 2,
  },
};
const PARTIES = { from: "Partner AB (org.nr 000000-0000)", to: "Vi & Co AB, Gatan 1, Sverige" };
const plain = (s: string) => s.replace(/\u00a0/g, " ");

describe("underlaget till partnern", () => {
  it("belopp och perioder på båda språken", () => {
    expect(plain(documentMoney(6_336_000, "sv"))).toBe("63 360 kr");
    expect(plain(documentMoney(-758_485, "sv"))).toBe("−7 584,85 kr");
    expect(plain(documentMoney(6_336_000, "en"))).toBe("SEK 63,360.00");
    expect(documentSpan("2026-12-15", "2026-12-28", "en")).toBe("15–28 December 2026");
    expect(documentSpan("2026-12-15", "2027-01-03", "sv")).toBe(
      "15 december 2026 – 3 januari 2027",
    );
    expect(documentSpan("2026-11-15", "2026-12-03", "sv")).toBe("15 november – 3 december 2026");
  });

  it("filnamnet är rent", () => {
    expect(documentFileName(DAYS, "en")).toBe("Invoice-basis-October-2026.pdf");
    expect(documentFileName({ ...DAYS, start: "2026-10-15" }, "sv")).toBe(
      "Faktura-underlag-15-31-oktober-2026.pdf",
    );
  });

  it("engelska: som novemberunderlaget, med momsen på vinstandelen i summan", () => {
    const html = plain(partnerDocumentHtml(DAYS, PARTIES, "en"));
    expect(documentTotals(DAYS, "en")).toMatchObject({ totalOre: 66_250, shareVatOre: 3_250 });
    for (const s of [
      "Invoice basis – October 2026",
      "Total to invoice (incl. VAT)",
      "<td>Butik A</td>",
      "SEK 662.50",
      "How to write the invoice",
      "reg. no. 000000-0000",
      "Vi &amp; Co AB, Gatan 1, Sweden",
      "card payments via Nayax and Loomis Pay",
      "Pack &lt;A&gt;",
      '<tr><td>Pack &lt;A&gt;</td><td class="r">10</td></tr>',
      "Bolag AB SEK 100.00 (Butik A SEK 60.00, Butik B SEK 40.00)",
    ]) {
      expect(html).toContain(s);
    }
    expect(html).not.toContain("Pack <A>");
  });

  it("inga inköpspriser, på något av språken", () => {
    for (const lang of ["en", "sv"] as const) {
      // Avtalet ändrat under perioden: bara den del som betalas tillbaka står där.
      const html = plain(partnerDocumentHtml({ ...DAYS, reimbOre: 40_000 }, PARTIES, lang));
      expect(html).toMatch(/only part of the goods|bara en del av varorna/);
      expect(html).not.toMatch(/(SEK 500\.00|\b500 kr)/);
      expect(html).not.toMatch(/inköp|purchase cost|unit cost|purchase price/i);
    }
  });

  it("från oss till partnern, och vem som skriver fakturan", () => {
    const en = partnerDocumentHtml(DAYS, PARTIES, "en");
    expect(en).toMatch(/<b>From<\/b><span>Vi &amp; Co AB.*<b>To<\/b><span>Partner AB/);
    expect(en).toContain("The invoice is issued by Partner AB to Vi &amp; Co AB.");
    const sv = partnerDocumentHtml(DAYS, PARTIES, "sv");
    expect(sv).toMatch(/<b>Från<\/b><span>Vi &amp; Co AB.*<b>Till<\/b><span>Partner AB/);
    expect(sv).toContain("Fakturan skrivs av Partner AB till Vi &amp; Co AB.");
  });

  it("svenska: summan är partnerns del, utan moms", () => {
    const html = plain(partnerDocumentHtml(DAYS, PARTIES, "sv"));
    expect(documentTotals(DAYS, "sv").totalOre).toBe(63_000);
    expect(html).toContain("Att fakturera totalt");
    expect(html).toContain("Varor 500 kr + vinstandel 130 kr");
    expect(html).not.toContain("How to write");
  });

  it("utan inköp tillbaka: momsen på vinstandelen är ändå med, och bara en rad", () => {
    const p = { ...DAYS, reimbOre: 0, reimburses: false, amountOre: 13_000 };
    const html = plain(partnerDocumentHtml(p, PARTIES, "en"));
    expect(documentTotals(p, "en").totalOre).toBe(16_250);
    expect(html).not.toContain("Goods SEK");
    expect(html).not.toContain("margin scheme");
    expect(html).toContain("<b>Line 1 (profit share)</b>");
  });

  it("två automater i samma butik, och köp utan automat", () => {
    const one = DAYS.document.machines[0]!;
    const p = {
      ...DAYS,
      document: {
        ...DAYS.document,
        machines: [one, { ...one, name: "Stora automaten" }, { ...one, name: null, store: null }],
      },
    };
    const html = plain(partnerDocumentHtml(p, PARTIES, "en"));
    expect(html).toContain("<td>Butik As automat</td>");
    expect(html).toContain("<td>Stora automaten</td>");
    expect(html).toContain("<td>No machine linked</td>");
    expect(html).toContain("<span>Butik A (card payments");
  });

  it("förlust, saknade priser och redan betalt sägs", () => {
    const p = {
      ...DAYS,
      amountOre: 0,
      profitShareOre: -60_000,
      lossOre: -10_000,
      unpricedOrders: 3,
      paidPayouts: [{ start: "2026-10-01", end: "2026-10-10", amountOre: 20_000 }],
    };
    const html = plain(partnerDocumentHtml(p, PARTIES, "en"));
    expect(documentTotals(p, "en").totalOre).toBe(0);
    expect(html).toContain("share of loss not deducted here SEK 100.00");
    expect(html).toContain("cost of goods is missing for 3 purchases");
    expect(html).toContain("SEK 200.00 has already been paid for 1–10 October 2026");
  });
});
