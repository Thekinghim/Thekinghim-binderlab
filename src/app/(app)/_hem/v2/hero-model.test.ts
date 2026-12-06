import { describe, expect, it } from "vitest";

import {
  aheadText,
  axisLabels,
  celebrateKey,
  goalPace,
  hemShareLabels,
  kpiNote,
  marginPercent,
  monthDay,
  resample,
  revenueBasisNote,
  sparkGeometry,
  splitKpis,
  storeShareFigures,
  storeShareLine,
  storeShareNote,
} from "./hero-model";

describe("splitKpis", () => {
  it("lägger första rutan i hjälten och resten i mockens ordning", () => {
    const ids = [
      "profit",
      "profit-today",
      "revenue",
      "orders",
      "aov",
      "margin",
      "per-machine",
      "stock-value",
    ];
    const { hero, rest } = splitKpis(ids.map((id) => ({ id })));
    expect(hero?.id).toBe("profit");
    expect(rest.map((t) => t.id)).toEqual([
      "revenue",
      "orders",
      "margin",
      "profit-today",
      "aov",
      "per-machine",
      "stock-value",
    ]);
  });

  it("med I dag: vinsten i dag i hjälten och 30 dagar bland resten", () => {
    const { hero, rest } = splitKpis(
      ["profit-today", "profit-30d", "revenue", "x"].map((id) => ({ id })),
    );
    expect(hero?.id).toBe("profit-today");
    expect(rest.map((t) => t.id)).toEqual(["revenue", "profit-30d", "x"]);
  });

  it("tomt band", () => {
    expect(splitKpis([])).toEqual({ hero: null, rest: [] });
  });
});

describe("målets takt", () => {
  it("dag i månaden och månadens längd", () => {
    expect(monthDay("2026-11-23")).toEqual({ day: 23, daysInMonth: 30 });
    expect(monthDay("2028-02-10")).toEqual({ day: 10, daysInMonth: 29 });
  });

  it("takten är målet jämnt fördelat; efter = takten minus utfallet", () => {
    // Mockens tal: 50 000 kr, 23 november, 36 920 kr hittills.
    expect(goalPace(3_692_000, 5_000_000, 23, 30)).toEqual({ pace: 3_833_333, behind: 141_333 });
  });

  it("före takten: inget efter", () => {
    expect(goalPace(4_000_000, 5_000_000, 23, 30).behind).toBe(0);
  });

  it("mål ≤ 0 ger ingen takt", () => {
    expect(goalPace(0, 0, 10, 30)).toEqual({ pace: null, behind: 0 });
  });
});

describe("sparklinjen", () => {
  it("kräver minst två punkter", () => {
    expect(sparkGeometry([5], null)).toBeNull();
  });

  it("yta stängs mot botten och förra perioden ritas i samma skala", () => {
    const g = sparkGeometry([0, 100, 50], [50, 50, 50], 300, 96)!;
    expect(g.line.startsWith("M1.0,92.0")).toBe(true);
    expect(g.area.endsWith("Z")).toBe(true);
    expect(g.previous).toMatch(/^M1\.0,/);
  });

  it("förlustdagar ritas på nollan", () => {
    const g = sparkGeometry([-500, 100], null, 300, 96)!;
    expect(g.line.startsWith("M1.0,92.0")).toBe(true);
  });

  it("omsamplar förra perioden till samma längd", () => {
    expect(resample([0, 10], 3)).toEqual([0, 5, 10]);
    expect(resample([1, 2, 3], 3)).toEqual([1, 2, 3]);
  });

  it("tre axeletiketter", () => {
    expect(axisLabels(["a", "b", "c", "d", "e"])).toEqual(["a", "c", "e"]);
    expect(axisLabels(["a", "b"])).toEqual(["a", "b"]);
    expect(axisLabels([])).toEqual([]);
  });
});

describe("firandet", () => {
  it("nyckeln är per organisation, person, månad och mål", () => {
    expect(celebrateKey("o", "u", "2026-11", "g")).toBe("binderlab:mal-firat:o:u:2026-11:g");
  });

  it("hur tidigt målet nåddes", () => {
    expect(aheadText(7)).toBe("7 dagar före månadens slut");
    expect(aheadText(1)).toBe("1 dag före månadens slut");
    expect(aheadText(0)).toBe("på månadens sista dag");
  });
});

describe("revenueBasisNote (en grund för intäkten, eller en fotnot)", () => {
  const plain = (s: string | null) => s?.replace(/ | /g, " ") ?? null;
  it("fotnot med beloppet utan inköpspris", () => {
    expect(plain(revenueBasisNote(387_000))).toBe(
      "Intäkt och marginal räknas på order med inköpspris. 3 870 kr sålt utan pris räknas inte in.",
    );
  });
  it("alla order har inköpspris: ingen fotnot", () => {
    expect(revenueBasisNote(0)).toBeNull();
  });
});

describe("marginalen på Hem: samma etikett och format i alla kort (telefon och dator)", () => {
  const plain = (s: string | null) => s?.replace(/[\u00a0\u202f]/g, " ") ?? null;
  it("före andelen: Vinst och Vår marginal; efter: Vår del och Marginal efter andel", () => {
    expect(hemShareLabels(false)).toEqual({ profit: "Vinst", margin: "Vår marginal" });
    expect(hemShareLabels(true)).toEqual({ profit: "Vår del", margin: "Marginal efter andel" });
  });
  it("ett format: en decimal i både nyckeltalen och Resultat (förut 38,0 % mot 38 %)", () => {
    expect(plain(marginPercent(3800))).toBe("38,0 %");
    expect(plain(marginPercent(2790))).toBe("27,9 %");
    expect(plain(marginPercent(4184))).toBe("41,8 %");
    expect(plain(marginPercent(-125))).toBe("−1,3 %");
    expect(marginPercent(null)).toBe("–");
  });
  it("fotnoten säger när vinst och marginal är efter butikernas andel", () => {
    expect(storeShareNote(false)).toBeNull();
    expect(storeShareNote(true)).toMatch(/^Vinst och marginal är efter butikernas andel/);
    // Valet följer personen (sparat på profilen), inte webbläsaren.
    expect(storeShareNote(true)).not.toMatch(/webbläsare/);
    expect(storeShareNote(true)).toMatch(/Efter andel/);
  });
  it("med vald butik eller ägare säger fotnoten inte att Efter andel är valt", () => {
    // Andelen dras alltid med en vald butik (knappen syns inte då), oavsett personens val.
    const note = storeShareNote(true, true);
    expect(note).toMatch(/^Vinst och marginal är efter /);
    expect(note).not.toMatch(/Efter andel är valt/);
    expect(note).toMatch(/vald/);
    expect(kpiNote(true, 0, true)).toBe(note);
    expect(storeShareNote(false, true)).toBeNull();
  });
  it("fotnoterna står efter varandra (andelen först), eller null", () => {
    expect(kpiNote(false, 0)).toBeNull();
    expect(kpiNote(true, 0)).toBe(storeShareNote(true));
    expect(plain(kpiNote(true, 387_000))).toBe(
      `${storeShareNote(true)} ${plain(revenueBasisNote(387_000))}`,
    );
    expect(kpiNote(false, 387_000)).toBe(revenueBasisNote(387_000));
  });
});

describe("Före andel / Efter andel på Hem (samma läge på alla enheter)", () => {
  const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
  it("knappen bara när det finns en andel; kronorna bara för ägare och admin", () => {
    expect(storeShareFigures(1_234_00, true)).toEqual({
      hasStoreShare: true,
      storeShareOre: 1_234_00,
    });
    // Läsaren, påfyllaren och demon: knappen men inga kronor.
    expect(storeShareFigures(1_234_00, false)).toEqual({
      hasStoreShare: true,
      storeShareOre: null,
    });
    expect(storeShareFigures(0, true)).toEqual({ hasStoreShare: false, storeShareOre: null });
    expect(storeShareFigures(null, true)).toEqual({ hasStoreShare: false, storeShareOre: null });
  });
  it("raden med andelen i kronor och perioden", () => {
    expect(plain(storeShareLine(1_234_56, "30 dagar"))).toBe(
      "Butikernas andel 1 235 kr · 30 dagar",
    );
    expect(plain(storeShareLine(98_700, "i går"))).toBe("Butikernas andel 987 kr · i går");
  });
});
