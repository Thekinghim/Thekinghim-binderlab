import { deflateSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  NayaxStatementError,
  nayaxReference,
  nayaxSourceHash,
  parseNayaxDate,
  parseNayaxMoney,
  parseNayaxStatement,
  readPayoutStatement,
  statementCardFeeBp,
  statementExtraOre,
  statementForReconciliation,
} from "./nayax-statement";
import { parsePayoutFile } from "./payout-csv";
import { extractPdfLines, PdfTextError } from "./pdf-text";
import { NAYAX_OCTOBER } from "./testing/nayax-fixture";
import { buildPdf, editLines, octoberPdf, type FixtureLine } from "./testing/nayax-pdf";

const parse = (lines: readonly FixtureLine[]) =>
  parseNayaxStatement(extractPdfLines(buildPdf(lines)));

describe("belopp och datum på Nayax vis", () => {
  it("engelskt format, parentes är minus", () => {
    expect(parseNayaxMoney("kr 76,245.00")).toBe(7_624_500);
    expect(parseNayaxMoney("(kr 3,089.80)")).toBe(-308_980);
    expect(parseNayaxMoney("kr 0.00")).toBe(0);
    expect(parseNayaxMoney("kr 1,234,567.89")).toBe(123_456_789);
    expect(parseNayaxMoney("kr -40.00")).toBe(-4_000);
  });

  it("annat än ett helt belopp tolkas inte", () => {
    for (const bad of ["76,245.00", "kr 76.245,00", "kr 12", "(kr 5.00", "kr 1,23.00", "", "kr"]) {
      expect(parseNayaxMoney(bad), bad).toBeNull();
    }
  });

  it("datum dd/mm/åååå", () => {
    expect(parseNayaxDate("31/10/2026")).toBe("2026-10-31");
    expect(parseNayaxDate("16/11/2026")).toBe("2026-11-16");
    expect(parseNayaxDate("31/02/2026")).toBeNull();
    expect(parseNayaxDate("2026-10-31")).toBeNull();
  });
});

describe("oktoberrapporten (riktiga siffror, påhittat företag)", () => {
  const { period, statement } = parseNayaxStatement(extractPdfLines(octoberPdf()));

  it("PDF-läsningen ger samma rader som rapporten", () => {
    const lines = extractPdfLines(octoberPdf());
    expect(lines.map((l) => l.cells.map((c) => c.text))).toEqual(
      NAYAX_OCTOBER.map((l) => l[2].map((c) => c[2])),
    );
  });

  it("period, belopp, avgifter och utbetalningsdag", () => {
    expect(period).toEqual({ start: "2026-10-01", end: "2026-10-31" });
    expect(statement.grossOre).toBe(7_624_500);
    expect(statement.reimbursedOre).toBe(7_624_500);
    expect(statement.feesOre).toBe(308_980);
    expect(statement.cardFeeOre).toBe(304_980);
    expect(statement.totalOre).toBe(7_233_048);
    expect(statement.payoutUntil).toBe("2026-11-16");
    expect(statement.transactions).toBe(441);
    expect(statementCardFeeBp(statement)).toBe(400);
  });

  it("bankavgiften och engångsavgiften är egna rader med orsak", () => {
    expect(statement.deductions).toEqual([
      { kind: "bank_fee", reason: "Processing Bank Wire Fee", amountOre: 4_000 },
      { kind: "adjustment", reason: "Onboarding fee", amountOre: 82_472 },
    ]);
    expect(statementExtraOre(statement)).toBe(82_472);
  });

  it("automaterna, störst först, summerar till försäljningen", () => {
    expect(statement.devices).toEqual([
      {
        name: "Sega Gubben",
        serial: "2222000022220002",
        transactions: 420,
        amountOre: 7_251_100,
        feeOre: 290_044,
      },
      {
        name: "Ny 3 20261016",
        serial: "1111000011110001",
        transactions: 21,
        amountOre: 373_400,
        feeOre: 14_936,
      },
    ]);
  });

  it("avstämningen får kortavgiften som avgift och resten som kända avdrag", () => {
    const r = statementForReconciliation(statement);
    expect(r).toEqual({ amountOre: 7_233_048, feesOre: 304_980, deductionsOre: 86_472 });
    // utbetalt + kortavgift + avdrag = försäljningen
    expect(r.amountOre + r.feesOre + r.deductionsOre).toBe(statement.reimbursedOre);
  });

  it("referens och fingeravtryck", () => {
    expect(nayaxReference(period)).toBe("Nayax 2026-10");
    expect(nayaxReference({ start: "2026-10-01", end: "2026-10-14" })).toBe(
      "Nayax 2026-10-01 till 2026-10-14",
    );
    const again = parseNayaxStatement(extractPdfLines(octoberPdf()));
    expect(nayaxSourceHash(again)).toBe(nayaxSourceHash({ period, statement }));
    expect(nayaxSourceHash({ period, statement: { ...statement, totalOre: 1 } })).not.toBe(
      nayaxSourceHash({ period, statement }),
    );
  });

  it("den sparade formen går att läsa tillbaka, och skräp gör det inte", () => {
    expect(readPayoutStatement(JSON.parse(JSON.stringify(statement)))).toEqual(statement);
    expect(readPayoutStatement(null)).toBeNull();
    expect(readPayoutStatement({ v: 2, provider: "nayax" })).toBeNull();
    expect(readPayoutStatement({ ...statement, totalOre: "1" })).toBeNull();
  });

  it("företagets uppgifter sparas inte", () => {
    const saved = JSON.stringify(statement);
    for (const secret of ["Exempel Automat AB", "1000000001", "C100001", "example.com"]) {
      expect(saved).not.toContain(secret);
    }
  });
});

describe("andra rapporter", () => {
  it("två justeringar blir två rader", () => {
    // En rad till i tabellen Adjustments, och summorna ändrade så att de går ihop.
    const extra: FixtureLine = [
      1,
      -621.9,
      [
        [306.4, 352.0, "Chargeback"],
        [497.6, 527.0, "kr 200.00"],
      ],
    ];
    const lines = [
      ...editLines(NAYAX_OCTOBER, (text) =>
        text === "(kr 824.72)"
          ? "(kr 1,024.72)"
          : text === "kr 824.72"
            ? undefined
            : text === "kr 72,330.48"
              ? "kr 72,130.48"
              : undefined,
      ).map((l): FixtureLine =>
        // Summaraden i Adjustments (den andra "Total:" på raden).
        l[1] === -535.7
          ? [l[0], l[1], l[2].map((c) => (c[2] === "kr 824.72" ? [c[0], c[1], "kr 1,024.72"] : c))]
          : l,
      ),
      extra,
    ];
    const { statement } = parse(lines);
    expect(statement.totalOre).toBe(7_213_048);
    expect(statement.deductions.filter((d) => d.kind === "adjustment")).toEqual([
      { kind: "adjustment", reason: "Onboarding fee", amountOre: 82_472 },
      { kind: "adjustment", reason: "Chargeback", amountOre: 20_000 },
    ]);
  });

  it("ingen justering alls", () => {
    const lines = editLines(NAYAX_OCTOBER, (text, line) =>
      text === "(kr 824.72)"
        ? "kr 0.00"
        : text === "kr 72,330.48"
          ? "kr 73,155.20"
          : text === "Onboarding fee" || (text === "kr 824.72" && line[1] === -636.9)
            ? null
            : text === "kr 824.72"
              ? "kr 0.00"
              : undefined,
    );
    const { statement } = parse(lines);
    expect(statement.totalOre).toBe(7_315_520);
    expect(statement.deductions).toEqual([
      { kind: "bank_fee", reason: "Processing Bank Wire Fee", amountOre: 4_000 },
    ]);
  });

  it("en siffra som saknas: nekas, med vad som saknas", () => {
    const lines = editLines(NAYAX_OCTOBER, (text) => (text === "kr 72,330.48" ? null : undefined));
    expect(() => parse(lines)).toThrow(NayaxStatementError);
    expect(() => parse(lines)).toThrow(/Total To Transfer saknas\. Inget är sparat/);
    const noPeriod = editLines(NAYAX_OCTOBER, (text) =>
      text === "01/10/2026 - 31/10/2026" ? "oktober" : undefined,
    );
    expect(() => parse(noPeriod)).toThrow(/perioden \(Reimbursement Period\) saknas/);
    const noFee = editLines(NAYAX_OCTOBER, (text) =>
      text === "Processing Fee:" ? null : undefined,
    );
    expect(() => parse(noFee)).toThrow(/Processing Fee saknas/);
  });

  it("summor som inte går ihop: nekas", () => {
    const lines = editLines(NAYAX_OCTOBER, (text) =>
      text === "kr 72,330.48" ? "kr 72,430.48" : undefined,
    );
    expect(() => parse(lines)).toThrow(/summa går inte ihop/);
    // En krona fel är fortfarande fel åt det hållet: 1,01 kr nekas, 1,00 kr går.
    const off = (total: string) =>
      editLines(NAYAX_OCTOBER, (text) => (text === "kr 72,330.48" ? total : undefined));
    expect(() => parse(off("kr 72,331.49"))).toThrow(/summa går inte ihop/);
    expect(parse(off("kr 72,331.48")).statement.totalOre).toBe(7_233_148);
  });

  it("automater som inte summerar till försäljningen visas inte (men rapporten läses)", () => {
    const lines = editLines(NAYAX_OCTOBER, (text) =>
      text === "72,511.00" ? "72,000.00" : undefined,
    );
    const { statement } = parse(lines);
    expect(statement.devices).toEqual([]);
    expect(statement.totalOre).toBe(7_233_048);
  });

  it("avgiftstabell som inte summerar: hela avgiften räknas som kortavgift okänd", () => {
    const lines = editLines(NAYAX_OCTOBER, (text) =>
      text === "kr 40.00" ? "kr 41.00" : undefined,
    );
    const { statement } = parse(lines);
    expect(statement.cardFeeOre).toBeNull();
    expect(statementCardFeeBp(statement)).toBeNull();
    expect(statementForReconciliation(statement)).toEqual({
      amountOre: 7_233_048,
      feesOre: 308_980,
      deductionsOre: 82_472,
    });
  });

  it("en PDF som inte är från Nayax nekas", () => {
    const other: FixtureLine[] = [
      [1, -800, [[40, 120, "Faktura 1234"]]],
      [
        1,
        -780,
        [
          [40, 100, "Att betala:"],
          [200, 260, "kr 1,000.00"],
        ],
      ],
    ];
    expect(() => parse(other)).toThrow(/inte en utbetalningsrapport från Nayax/);
  });

  it("en fil som inte är en PDF, eller är trasig, ger PdfTextError", () => {
    expect(() => extractPdfLines(new TextEncoder().encode("Referens;Belopp\n1;2"))).toThrow(
      PdfTextError,
    );
    const broken = octoberPdf().slice(0, 600);
    expect(() => parseNayaxStatement(extractPdfLines(broken))).toThrow();
  });

  it("en CSV-fil läses som förut", () => {
    const csv =
      "Referens;Period från;Period till;Utbetald;Belopp;Avgifter\r\nAW-1;2026-10-01;2026-10-31;2026-11-03;72330,48;3089,80\r\n";
    const parsed = parsePayoutFile(csv);
    expect(parsed.format).toBe("payouts");
    expect(parsed.payouts[0]).toMatchObject({ amountOre: 7_233_048, feesOre: 308_980 });
  });
});

describe("automattabell med brutna platsnamn (syntetiska rader)", () => {
  // Uppställt som en riktig rapport där platsen bryts på tre rader och raden med löpnummer
  // och serienummer står i mitten. Namn och serienummer är påhittade.
  type Cell = readonly [number, number, string];
  const no = (n: string): Cell => [36.6, 40.1, n];
  const serial = (s: string): Cell[] => [
    [46.9, 88.4, "Varuautomat"],
    [156.2, 220.1, s],
    [226.9, 290.9, s],
  ];
  const card: Cell[] = [
    [339.1, 374.4, "Credit Card"],
    [386.8, 422.1, "Credit Card"],
  ];
  const place = (text: string): Cell => [297.7, 297.7 + text.length * 4.5, text];
  const devicesPage: FixtureLine[] = [
    [2, -756.0, [place("Exempel")]],
    [
      2,
      -752.0,
      [
        no("1"),
        ...serial("1111222233334444"),
        [336.2, 340.6, "--"],
        [383.9, 388.4, "--"],
        [431.7, 435.2, "0"],
        [457, 478.4, "kr 0.00"],
        [500.7, 522.1, "kr 0.00"],
        [529.4, 550.8, "kr 0.00"],
      ],
    ],
    [2, -747.4, [place("Norrby")]],
    [2, -732.4, [place("Exempel och")]],
    [
      2,
      -723.8,
      [
        no("2"),
        ...serial("2222333344445555"),
        place("butik"),
        ...card,
        [434.5, 438.1, "6"],
        [459.9, 489.3, "kr 3,000.00"],
        [500.7, 522.1, "kr 0.00"],
        [532.3, 557.7, "kr 120.00"],
      ],
    ],
    [2, -715.2, [place("Norrby")]],
    [2, -700.2, [place("Exempel och")]],
    [
      2,
      -691.6,
      [
        no("3"),
        ...serial("3333444455556666"),
        place("butik"),
        ...card,
        [434.5, 438.1, "1"],
        [459.9, 489.3, "kr 734.00"],
        [500.7, 522.1, "kr 0.00"],
        [532.3, 553.7, "kr 29.36"],
      ],
    ],
    [2, -682.9, [place("Söderby")]],
    [
      2,
      -665.1,
      [
        [297.7, 311.4, "Annan"],
        [459.9, 465.7, "kr"],
        [532.3, 538.2, "kr"],
      ],
    ],
    [
      2,
      -661.1,
      [
        no("4"),
        [46.9, 72.1, "Vending"],
        [156.2, 220.1, "4444555566667777"],
        [226.9, 290.9, "4444555566667777"],
        ...card,
        [434.5, 446.2, "420"],
        [500.7, 522.1, "kr 0.00"],
      ],
    ],
    [
      2,
      -656.5,
      [
        [297.7, 321.5, "plats"],
        [459.9, 491, "72,511.00"],
        [532.3, 559.5, "2,900.44"],
      ],
    ],
  ];
  // Oktoberrapporten med sidhuvudet till automattabellen kvar men raderna utbytta.
  const withRows = (rows: readonly FixtureLine[]) => [
    ...NAYAX_OCTOBER.filter((l) => l[0] !== 2 || l[1] < -760),
    ...rows,
  ];

  it("varje rad blir en egen automat med hela platsnamnet", () => {
    const { statement } = parse(withRows(devicesPage));
    expect(statement.devices).toEqual([
      {
        name: "Annan plats",
        serial: "4444555566667777",
        transactions: 420,
        amountOre: 7_251_100,
        feeOre: 290_044,
      },
      {
        name: "Exempel och butik Norrby",
        serial: "2222333344445555",
        transactions: 6,
        amountOre: 300_000,
        feeOre: 12_000,
      },
      {
        name: "Exempel och butik Söderby",
        serial: "3333444455556666",
        transactions: 1,
        amountOre: 73_400,
        feeOre: 2_936,
      },
      {
        name: "Exempel Norrby",
        serial: "1111222233334444",
        transactions: 0,
        amountOre: 0,
        feeOre: 0,
      },
    ]);
    expect(statement.grossOre).toBe(7_624_500);
  });

  it("två automater med samma platsnamn hålls isär (olika serienummer)", () => {
    const rows = editLines(devicesPage, (text) => (text === "Söderby" ? "Norrby" : undefined));
    const { statement } = parse(withRows(rows));
    expect(statement.devices.map((d) => [d.name, d.serial, d.transactions])).toEqual([
      ["Annan plats", "4444555566667777", 420],
      ["Exempel och butik Norrby", "2222333344445555", 6],
      ["Exempel och butik Norrby", "3333444455556666", 1],
      ["Exempel Norrby", "1111222233334444", 0],
    ]);
  });

  it("samma automat på två rader (två betalsätt) läggs ihop", () => {
    const rows = editLines(devicesPage, (text) =>
      text === "3333444455556666" ? "2222333344445555" : undefined,
    );
    const { statement } = parse(withRows(rows));
    const merged = statement.devices.find((d) => d.serial === "2222333344445555");
    expect(merged).toMatchObject({ transactions: 7, amountOre: 373_400, feeOre: 14_936 });
    expect(statement.devices).toHaveLength(3);
  });
});

describe("en PDF gjord för att ta tid eller minne nekas snabbt", () => {
  const pdf = (objects: readonly string[]) =>
    new Uint8Array(
      Buffer.concat([
        Buffer.from("%PDF-1.4\n", "latin1"),
        ...objects.map((o) => Buffer.from(o, "latin1")),
        Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1"),
      ]),
    );
  const stream = (id: number, body: Buffer) =>
    Buffer.concat([
      Buffer.from(`${id} 0 obj\n<< /Length ${body.length} /Filter /FlateDecode >>\nstream\n`),
      body,
      Buffer.from("\nendstream\nendobj\n"),
    ]).toString("latin1");
  const quick = (bytes: Uint8Array) => {
    const started = Date.now();
    expect(() => extractPdfLines(bytes)).toThrow(PdfTextError);
    expect(Date.now() - started).toBeLessThan(5_000);
  };

  it("ett sidträd som pekar på sig självt", () => {
    const kids = Array(40).fill("2 0 R").join(" ");
    quick(
      pdf([
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        `2 0 obj\n<< /Type /Pages /Kids [ ${kids} ] >>\nendobj\n`,
      ]),
    );
  });

  it("en liten ström som packas upp till hundratals MB, använd på många sidor", () => {
    const bomb = deflateSync(Buffer.alloc(300 * 1024 * 1024, 0x20));
    const pages = Array.from({ length: 40 }, (_, i) => i + 10);
    quick(
      pdf([
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        `2 0 obj\n<< /Type /Pages /Kids [ ${pages.map((p) => `${p} 0 R`).join(" ")} ] >>\nendobj\n`,
        stream(3, bomb),
        ...pages.map(
          (p) => `${p} 0 obj\n<< /Type /Page /Contents [ 3 0 R 3 0 R 3 0 R ] >>\nendobj\n`,
        ),
      ]),
    );
  });

  it("ett typsnitt med en teckentabell av överlappande jätteintervall", () => {
    const cmap = `1 beginbfrange\n${"<0000> <FFFF> <0020>\n".repeat(20_000)}endbfrange`;
    quick(
      pdf([
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [ 4 0 R ] >>\nendobj\n",
        "3 0 obj\n<< /Type /Font /Subtype /Type0 /DescendantFonts [9 0 R] /ToUnicode 5 0 R >>\nendobj\n",
        "4 0 obj\n<< /Type /Page /Contents 6 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n",
        stream(5, deflateSync(Buffer.from(cmap, "latin1"))),
        stream(6, deflateSync(Buffer.from("BT /F1 10 Tf <0001> Tj ET", "latin1"))),
      ]),
    );
  });

  it("en sida med miljontals tecken", () => {
    const text = `BT /F1 10 Tf ${"(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) Tj\n".repeat(20_000)} ET`;
    quick(
      pdf([
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [ 4 0 R ] >>\nendobj\n",
        "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        "4 0 obj\n<< /Type /Page /Contents 6 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n",
        stream(6, deflateSync(Buffer.from(text, "latin1"))),
      ]),
    );
  });

  it("den riktiga uppställningen ryms med god marginal", () => {
    expect(extractPdfLines(octoberPdf()).length).toBe(NAYAX_OCTOBER.length);
  });
});
