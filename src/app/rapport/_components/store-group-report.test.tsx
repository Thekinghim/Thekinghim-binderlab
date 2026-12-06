/**
 * Den samlade butiksrapporten är ETT dokument (ägarens klagomål 2026-12-06: "Varför får jag
 * så många olika rapporter??"): ett sidhuvud, en sidfot med löpande sidnummer, sammanställningen
 * först och sedan ett avsnitt per butik ("Butik 1 av 3 · …") utan eget sidhuvud, egen
 * rubrik "Er ersättning för …", egna betalare/mottagare eller egen sidfot.
 *
 * Tre påhittade butiker 14 nov.–6 dec. 2026: Nordstan (provision, sålde också perioden före),
 * Mobilia (vinstdelning, ingen försäljning perioden före) och Väla (vinstdelning från 19 nov.,
 * avtalsformen inte vald). Allt är påhittat.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { StoreBasis } from "@/reports";
import { agreement, ord, placement, price, sources } from "@/reports/testing/fixtures";
import { buildSnapshot, type GroupSnapshot, type SnapshotInput } from "@/server/reports/snapshot";

import { ReportView } from "./report-view";
import { StoreGroupReportDocument } from "./store-group-report";

const ORG = {
  id: "org",
  name: "Exempeloperatören AB",
  orgNumber: null,
  timeZone: "Europe/Stockholm",
};

const BASIS: StoreBasis = {
  rev: 2,
  payer: {
    name: "Exempeloperatören AB",
    legal: true,
    orgNumber: "559900-0000",
    address: "Påhittad gata 1, 111 11 Stad",
    vatNumber: null,
    ownsMachines: true,
  },
  contract: null,
  agreementForm: "oral",
  vatMode: "added",
  vatRateBp: 2500,
  vmb: true,
};

const PERIOD = { start: "2026-11-14", end: "2026-12-06" };

function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`);) {
    out.push(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() + 86_400_000);
  }
  return out;
}

const split = (storeId: string, validFrom: string) => ({
  ...agreement(storeId, validFrom, null, { commissionBp: 5_000 }),
  commissionBase: "profit_after_costs" as const,
  lossTreatment: "zero" as const,
});

function group(): GroupSnapshot {
  const src = sources({
    placements: [
      placement("m-1", "s-1", "2025-01-01", null),
      placement("m-2", "s-2", "2026-11-14", null),
      placement("m-3", "s-3", "2026-11-19", null),
    ],
    orders: [
      // Nordstan sålde också perioden före.
      ...days("2026-10-20", "2026-11-10").map((d) => ord(d, { amountOre: 4_900 })),
      ...days("2026-11-14", "2026-12-06").map((d) => ord(d, { amountOre: 4_900 })),
      ...days("2026-11-14", "2026-12-06").map((d) =>
        ord(d, { amountOre: 9_900, machineId: "m-2" }),
      ),
      ...days("2026-11-19", "2026-12-06").map((d) =>
        ord(d, { amountOre: 12_900, machineId: "m-3" }),
      ),
    ],
    prices: [price("t-a", 3_000, "2026-01-01")],
    agreements: [
      agreement("s-1", "2026-01-01", null, { commissionBp: 1_500 }),
      split("s-2", "2026-10-01"),
      split("s-3", "2026-11-19"),
    ],
  });
  const store = (storeId: string, basis: StoreBasis): SnapshotInput => ({
    type: "butik",
    month: "2026-11",
    period: PERIOD,
    organization: ORG,
    sources: src,
    generatedAt: "2026-12-06T12:00:00.000Z",
    storeId,
    storeBasis: basis,
  });
  const snap = buildSnapshot({
    type: "samlad",
    month: "2026-11",
    period: PERIOD,
    organization: ORG,
    sources: src,
    generatedAt: "2026-12-06T12:00:00.000Z",
    company: {
      id: "c-1",
      name: "Påhittade Butiker AB",
      orgNumber: "559900-1236",
      vatNumber: null,
      address: "Låtsasvägen 3, 222 22 Byn",
      contactName: null,
      email: "kontakt@example.se",
      invoiceEmail: null,
    },
    greeting: "Hej! Här är rapporten.",
    groupStores: [
      store("s-1", BASIS),
      store("s-2", BASIS),
      // Väla: avtalsformen är inte vald och inget kontrakt finns.
      store("s-3", { ...BASIS, agreementForm: null, contract: null }),
    ],
  });
  if (snap.type !== "samlad") throw new Error("fel typ");
  return snap;
}

function visibleText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#xA0;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/ | /g, " ")
    .replace(/\s+/g, " ");
}

const count = (text: string, what: string | RegExp) =>
  typeof what === "string"
    ? text.split(what).length - 1
    : (text.match(new RegExp(what.source, `${what.flags.replace("g", "")}g`)) ?? []).length;

describe("den samlade butiksrapporten är ett dokument", () => {
  const snap = group();
  const html = renderToStaticMarkup(<StoreGroupReportDocument snapshot={snap} />);
  const text = visibleText(html);

  it("har tre butiker och ett ark per butik efter sammanställningen", () => {
    expect(snap.stores.map((s) => s.store.name)).toEqual(["Nordstan", "Mobilia", "Väla"]);
    expect(count(html, /class="bl-sheet"/)).toBe(4);
  });

  it("ett sidhuvud, med den samlade rapportens titel", () => {
    expect(count(html, /data-report-header/)).toBe(1);
    expect(count(html, />Rapport<\/dt>/)).toBe(1);
    expect(text).toContain("Samlad butiksrapport 14 nov.–6 dec. 2026");
    // Ingen butiksrapport i rapporten.
    expect(text).not.toContain("Butiksrapport 14 nov.–6 dec. 2026");
    expect(text).not.toMatch(/Butiksrapport · /);
  });

  it("en sidfot per ark med löpande sidnummer", () => {
    for (let i = 1; i <= 4; i++) expect(count(text, `Sida ${i} av 4`)).toBe(1);
    expect(text).not.toContain("Sida 1 av 1");
  });

  it("ett avsnitt per butik med rubriken Butik n av 3 (h2) och ersättningen", () => {
    snap.stores.forEach((s, i) => {
      expect(html).toMatch(
        new RegExp(`<h2[^>]*>(?:<[^>]+>)*Butik ${i + 1} av 3 · ${s.store.name}<`),
      );
    });
    // Rapportens rubrik är den enda h1:an.
    expect(count(html, /<h1[\s>]/)).toBe(1);
    // "Er ersättning för …" bara som rapportens rubrik, inte en gång per butik.
    expect(count(text, "Er ersättning för")).toBe(1);
    expect(text).toContain("Butik 3 av 3 · Väla Ersättning exkl. moms för 14 nov.–6 dec. 2026:");
  });

  it("betalare, mottagare och fakturan står en gång (på första sidan)", () => {
    expect(count(text, "Ersättningen betalas av")).toBe(1);
    expect(count(text, "Att fakturera")).toBe(1);
    expect(count(text, "Beräkningsversion")).toBe(1);
  });

  it("ingen förändring mot perioden före när perioden före var tom", () => {
    const sections = text.split(/Butik \d av 3 · /).slice(1);
    expect(sections).toHaveLength(3);
    // Nordstan sålde perioden före: jämförelsen står kvar.
    expect(sections[0]).toMatch(/mot perioden före/);
    // Mobilia och Väla sålde inget perioden före: inget "+71 mot perioden före".
    expect(sections[1]).not.toMatch(/mot perioden före/);
    expect(sections[2]).not.toMatch(/mot perioden före/);
    expect(sections[1]).not.toMatch(/Perioden före \([^)]*\): 0 kr/);
  });

  it("vinstdelningens kolumner har samma rubriker för alla butiker", () => {
    const sections = text.split(/Butik \d av 3 · /).slice(1);
    for (const s of [sections[1]!, sections[2]!]) {
      expect(s).toMatch(/Post 14–30 nov\. 1–6 dec\./);
    }
    expect(text).not.toMatch(/Post 19–30 nov\./);
    // Väla: att avtalet gäller från 19 nov. står under tabellen.
    expect(sections[2]).toContain("Avtalet gäller från 19 nov. 2026");
  });

  it("avtal som saknas i underlaget står inte i dokumentet till ägaren", () => {
    expect(text).not.toContain("Avtal saknas i underlaget");
  });

  it("inga interna siffror", () => {
    expect(text).not.toMatch(/33 %|uppgjort|styckkostnad|inköpspris|mål /i);
  });

  it("en butik med detaljer: avsnittet fortsätter på nästa ark med butikens namn, utan ny rubrik", () => {
    const g = group();
    const withDetails: GroupSnapshot = {
      ...g,
      stores: g.stores.map((x, i) =>
        i === 1 ? { ...x, report: { ...x.report, details: true } } : x,
      ),
    };
    const out = renderToStaticMarkup(<StoreGroupReportDocument snapshot={withDetails} />);
    const t = visibleText(out);
    expect(count(out, /class="bl-sheet"/)).toBe(5);
    expect(count(out, /data-report-header/)).toBe(1);
    // "Er ersättning för …" bara som rapportens rubrik, också i en butik med detaljer.
    expect(count(t, "Er ersättning för")).toBe(1);
    // Arket där Mobilias avsnitt fortsätter säger vilken butik det gäller, utan ny h2.
    const sheets = t.split(/Sida \d av 5/);
    expect(sheets[3]).toContain("Butik 2 av 3 · Mobilia, fortsättning");
    expect(count(out, /<h2[^>]*>(?:<[^>]+>)*Butik 2 av 3/)).toBe(1);
  });

  it("ReportView väljer samma dokument", () => {
    const view = renderToStaticMarkup(<ReportView snapshot={snap} />);
    expect(count(view, /data-report-header/)).toBe(1);
  });
});
