import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import {
  cleanProduct,
  machineKey,
  mapHeaders,
  NayaxFileError,
  parseAmountOre,
  parseNayaxFile,
  parseRawTime,
  rowStatus,
} from "./parse";

const enc = (text: string) => new TextEncoder().encode(text);

/** Nayax schemalagda transaktionsfil (CSV, komma) med fältnamnen ur Transaction JSON Reference. */
const SCHEDULED_CSV = [
  "Transaction ID,Machine ID,Machine Name,Device Number,Product(Product Name(MDB Code,PA Code)),SeValue,Authorization Value,Currency,Machine AuTime,Authorization Time,Settlement Time,Cancel Type,Void,Settlment Failed,Is Revalue Transaction,Payment Method Description,Brand",
  '2250001001,942001,Automat BL-001,0000000000500902,"Surging Sparks(0,A1)",79.00,79.00,SEK,2026-12-04T15:34:05.063,2026-12-04T14:34:05.063,2026-12-04T14:34:09,,false,false,false,Credit Card,Visa',
  "2250001002,942001,Automat BL-001,0000000000500902,,89.00,89.00,SEK,2026-12-04T15:40:00,2026-12-04T14:40:00,2026-12-04T14:40:03,255,false,false,false,Credit Card,Mastercard",
  // Nekad (Cancel Type 1).
  "2250001003,942001,Automat BL-001,0000000000500902,,79.00,79.00,SEK,2026-12-04T15:41:00,2026-12-04T14:41:00,,1,false,false,false,Credit Card,Visa",
  // Void.
  "2250001004,942001,Automat BL-001,0000000000500902,,79.00,79.00,SEK,2026-12-04T15:42:00,2026-12-04T14:42:00,,,true,false,false,Credit Card,Visa",
  // Återbetald (Cancel Type 62).
  "2250001005,942002,Automat BL-002,0000000000500903,,99.00,99.00,SEK,2026-12-04T16:00:00,2026-12-04T15:00:00,2026-12-04T15:00:02,62,false,false,false,Credit Card,Visa",
  // Annan valuta.
  "2250001006,942002,Automat BL-002,0000000000500903,,10.00,10.00,EUR,2026-12-04T16:05:00,2026-12-04T15:05:00,2026-12-04T15:05:02,,false,false,false,Credit Card,Visa",
].join("\r\n");

/** En svensk export (semikolon, decimalkomma, dag/månad/år, svenska rubriker). */
const SWEDISH_CSV = [
  "Transaktions-ID;Maskinnamn;Produkt;Belopp;Valuta;Datum/tid;Status",
  "9001;BL-003 Galleria;Prismatic Evolutions;129,00;SEK;04.12.2026 15:05;Godkänd",
  "9002;BL-003 Galleria;;1 079,50;SEK;04.12.2026 15:06;Godkänd",
  "9003;BL-003 Galleria;;79,00;SEK;04.12.2026 15:07;Nekad",
  "9004;BL-003 Galleria;;79,00;SEK;13.12.2026 09:00;Återbetald",
  "Summa;;;1 466,50;;;",
].join("\n");

/** DTM-liknande export: Machine Reference, Settlement Value och status-id. */
const DTM_TAB = [
  "Site ID\tTransaction ID\tPayment Method ID\tCurrency\tMachine Reference\tAuthorization Value\tSettlement Value\tProduct Selection Info\tMachine Authorization Time\tTransaction Status ID\tRefund Request Date",
  "1\t77001\t1\tSEK\tBL-004\t79\t79\t\t12/04/2026 3:34:05 PM\t12\t",
  "1\t77002\t1\tSEK\tBL-004\t79\t\t\t12/04/2026 3:35:05 PM\t12\t",
  "1\t77003\t1\tSEK\tBL-004\t79\t79\t\t12/04/2026 3:36:05 PM\t7\t",
  "1\t77004\t1\tSEK\tBL-004\t79\t79\t\t12/04/2026 3:37:05 PM\t12\t12/05/2026",
].join("\n");

describe("rubrikerna", () => {
  it("engelska, svenska och Nayax egna stavningar", () => {
    const m = mapHeaders([
      "Transaction ID",
      "Machine Name",
      "SeValue",
      "Machine AuTime",
      "Settlment Failed",
      "Product(Product Name(MDB Code, PA Code=Price))",
    ]);
    expect(m).toMatchObject({
      transactionId: 0,
      machineName: 1,
      settlementValue: 2,
      authTimeLocal: 3,
      settlementFailed: 4,
      product: 5,
    });
    expect(mapHeaders(["Transaktions-ID", "Maskinnamn", "Belopp", "Datum/tid"])).toMatchObject({
      transactionId: 0,
      machineName: 1,
      amount: 2,
      authTimeLocal: 3,
    });
    // Machine Settlement Time är automatens lokala tid, Settlement Time är GMT.
    expect(mapHeaders(["Machine Settlement Time", "Settlement Time"])).toMatchObject({
      timeLocal: 0,
      timeUtc: 1,
    });
  });
});

describe("belopp", () => {
  it.each([
    ["79", 7900],
    ["79,00", 7900],
    ["79.00", 7900],
    ["79,5", 7950],
    ["1 234,50", 123450],
    ["1.234,50", 123450],
    ["1,234.50", 123450],
    ["1.234", 123400],
    ["79,00 kr", 7900],
    ["SEK 79.00", 7900],
    ["-79,00", -7900],
    ["(79.00)", -7900],
    ["0.5", 50],
  ])("%s → %i öre", (text, ore) => {
    expect(parseAmountOre(text)).toBe(ore);
  });
  it("inget belopp", () => {
    expect(parseAmountOre("")).toBeNull();
    expect(parseAmountOre("abc")).toBeNull();
  });
});

describe("tider och status", () => {
  it("ISO med tidszon är absolut", () => {
    expect(parseRawTime("2026-12-04T14:34:05Z")).toEqual({
      kind: "absolute",
      at: new Date("2026-12-04T14:34:05Z"),
    });
  });
  it("status", () => {
    expect(rowStatus({ statusId: "12" })).toBe("ok");
    expect(rowStatus({ statusId: "7" })).toBe("declined");
    expect(rowStatus({ cancelType: "255" })).toBe("ok");
    expect(rowStatus({ cancelType: "62" })).toBe("refund");
    expect(rowStatus({ cancelType: "20" })).toBe("refund");
    expect(rowStatus({ cancelType: "3" })).toBe("declined");
    expect(rowStatus({ status: "Settled" })).toBe("ok");
    expect(rowStatus({ status: "Godkänd" })).toBe("ok");
    expect(rowStatus({ status: "Declined" })).toBe("declined");
    expect(rowStatus({ status: "Återbetald" })).toBe("refund");
    expect(rowStatus({ void: "true" })).toBe("declined");
    expect(rowStatus({ revalue: "TRUE" })).toBe("skip");
    expect(rowStatus({ status: "Mystisk" })).toBe("unknown");
    expect(rowStatus({})).toBe("ok");
  });
  it("varunamnet", () => {
    expect(cleanProduct("Bounty(0,A1)")).toEqual({ name: "Bounty", code: "A1" });
    expect(cleanProduct("Surging Sparks (12, B3=79.00)")).toEqual({
      name: "Surging Sparks",
      code: "B3",
    });
    expect(cleanProduct("Prismatic Evolutions")).toEqual({
      name: "Prismatic Evolutions",
      code: null,
    });
  });
});

describe("parseNayaxFile", () => {
  it("schemalagda transaktionsfilen: GMT-tiden, bara avräknade köp, återbetalning", async () => {
    const r = await parseNayaxFile(enc(SCHEDULED_CSV));
    expect(r.format).toBe("csv");
    expect(r.rows).toBe(6);
    expect(r.sales.map((s) => [s.transactionId, s.kind, s.amountOre])).toEqual([
      ["2250001001", "sale", 7900],
      ["2250001002", "sale", 8900],
      ["2250001005", "refund", 9900],
    ]);
    const first = r.sales[0]!;
    // Settlement Time (GMT) i första hand.
    expect(first.paidAt.toISOString()).toBe("2026-12-04T14:34:09.000Z");
    expect(first.product).toBe("Surging Sparks");
    expect(first.productCode).toBe("A1");
    expect(first.machine).toMatchObject({ id: "942001", name: "Automat BL-001" });
    expect(machineKey(first.machine)).toBe("942001");
    expect(r.sales[2]!.refundOf).toBe("2250001005");
    expect(r.skipped).toMatchObject({ declined: 2, otherCurrency: 1 });
  });

  it("svensk export: semikolon, decimalkomma, lokal tid i Stockholm, summeringsrad", async () => {
    const r = await parseNayaxFile(enc(SWEDISH_CSV));
    expect(r.sales.map((s) => [s.transactionId, s.kind, s.amountOre])).toEqual([
      ["9001", "sale", 12900],
      ["9002", "sale", 107950],
      ["9004", "refund", 7900],
    ]);
    // 15:05 svensk vintertid = 14:05 UTC; dag först (13.12 avgör).
    expect(r.sales[0]!.paidAt.toISOString()).toBe("2026-12-04T14:05:00.000Z");
    expect(r.sales[0]!.product).toBe("Prismatic Evolutions");
    expect(r.sales[1]!.product).toBeNull();
    expect(r.skipped.declined).toBe(1);
    expect(r.warnings).toEqual([]);
  });

  it("svensk rubrik för ursprungligt id: återbetalningen gäller köpet den pekar på", async () => {
    for (const header of [
      "Ursprungligt transaktions-ID",
      "Ursprungligt transaktionsid",
      "Ursprunglig transaktion",
      "Original Transaction ID",
    ]) {
      const r = await parseNayaxFile(
        enc(
          `Transaktions-ID;${header};Automat;Avräknat belopp;Transaktionsdatum;Status\n` +
            "1;;BL-001;79,00;2026-12-04 10:00:00;Settled\n" +
            "2;1;BL-001;-79,00;2026-12-04 10:05:00;Refunded\n",
        ),
      );
      expect(
        r.sales.map((s) => [s.transactionId, s.kind, s.refundOf]),
        header,
      ).toEqual([
        ["1", "sale", null],
        ["2", "refund", "1"],
      ]);
    }
  });

  it("DTM med tab, AM/PM och statuskolumn: inte avräknade och återbetalade räknas inte som köp", async () => {
    const r = await parseNayaxFile(enc(DTM_TAB));
    expect(r.sales.map((s) => [s.transactionId, s.kind])).toEqual([
      ["77001", "sale"],
      ["77004", "refund"],
    ]);
    // 12/04/2026 3:34:05 PM (månad först, AM/PM) i Stockholm = 14:34:05 UTC.
    expect(r.sales[0]!.paidAt.toISOString()).toBe("2026-12-04T14:34:05.000Z");
    expect(r.sales[0]!.machine.name).toBe("BL-004");
    expect(r.warnings[0]).toMatch(/månad\/dag\/år/);
  });

  it("Excel (.xlsx) med datumceller och tal", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Transactions");
    ws.addRow(["Nayax Core - Transactions report"]);
    ws.addRow([]);
    ws.addRow([
      "Transaction ID",
      "Machine Name",
      "Product Name",
      "Settlement Value",
      "Currency",
      "Machine AuTime",
      "Status",
    ]);
    // Excel saknar tidszon: cellen är automatens väggklocka.
    ws.addRow([
      3300101,
      "BL-002",
      "Stellar Crown",
      89,
      "SEK",
      new Date(Date.UTC(2026, 11, 4, 16, 10, 0)),
      "Settled",
    ]);
    ws.addRow([
      3300102,
      "BL-002",
      null,
      79.5,
      "SEK",
      new Date(Date.UTC(2026, 11, 4, 16, 11, 0)),
      "Declined",
    ]);
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
    const r = await parseNayaxFile(bytes);
    expect(r.format).toBe("xlsx");
    expect(r.sales).toHaveLength(1);
    expect(r.sales[0]).toMatchObject({
      transactionId: "3300101",
      amountOre: 8900,
      product: "Stellar Crown",
    });
    expect(r.sales[0]!.paidAt.toISOString()).toBe("2026-12-04T15:10:00.000Z");
  });

  it("belopp med tre decimaler (79.000, 129,500) är kronor, inte tusental", async () => {
    const file = [
      "Transaction ID,Machine Name,Settlement Value,Settlement Time",
      "1,BL-001,79.000,2026-12-04 14:00:00",
      "2,BL-001,129.500,2026-12-04 14:01:00",
      "3,BL-001,59,2026-12-04 14:02:00",
    ].join("\n");
    const r = await parseNayaxFile(enc(file));
    expect(r.sales.map((s) => s.amountOre)).toEqual([7900, 12950, 5900]);
    const sv = [
      "Transaktions-ID;Maskinnamn;Belopp;Datum/tid",
      "1;BL-001;79,000;04.12.2026 15:00",
      "2;BL-001;1 079,000;04.12.2026 15:01",
    ].join("\n");
    const r2 = await parseNayaxFile(enc(sv));
    expect(r2.sales.map((s) => s.amountOre)).toEqual([7900, 107900]);
  });

  it("tusental utan decimaler står kvar när filen har vanliga decimaler", async () => {
    const file = [
      "Transaction ID,Machine Name,Settlement Value,Settlement Time",
      "1,BL-001,79.00,2026-12-04 14:00:00",
      '2,BL-001,"1,234",2026-12-04 14:01:00',
    ].join("\n");
    const r = await parseNayaxFile(enc(file));
    expect(r.sales.map((s) => s.amountOre)).toEqual([7900, 123400]);
  });

  it("utan Transaction ID: ett id ur automat, tid och belopp (samma fil ger samma id)", async () => {
    const csv =
      "Machine Name,Amount,Date,Time\nBL-001,79,2026-12-04,15:00\nBL-001,79,2026-12-04,15:00\n";
    const a = await parseNayaxFile(enc(csv));
    const b = await parseNayaxFile(enc(csv));
    expect(a.sales).toHaveLength(2);
    expect(a.sales.map((s) => s.transactionId)).toEqual(b.sales.map((s) => s.transactionId));
    expect(new Set(a.sales.map((s) => s.transactionId)).size).toBe(2);
    expect(a.warnings.join(" ")).toMatch(/Transaction ID/);
  });

  it("dubbletter i samma fil räknas en gång", async () => {
    const csv =
      "Transaction ID,Machine Name,Settlement Value,Settlement Time\n1,BL-001,79,2026-12-04 14:00:00\n1,BL-001,79,2026-12-04 14:00:00\n";
    const r = await parseNayaxFile(enc(csv));
    expect(r.sales).toHaveLength(1);
    expect(r.skipped.duplicate).toBe(1);
  });

  it("tydliga fel för filer som inte går att läsa", async () => {
    await expect(parseNayaxFile(enc(""))).rejects.toThrow(NayaxFileError);
    await expect(parseNayaxFile(enc("a,b,c\n1,2,3\n"))).rejects.toThrow(/belopp och tid/);
    await expect(
      parseNayaxFile(enc("Transaction ID,Amount,Date\n1,79,2026-12-04\n")),
    ).rejects.toThrow(/automaten/);
    await expect(parseNayaxFile(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).rejects.toThrow(
      /PDF/,
    );
    await expect(
      parseNayaxFile(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
    ).rejects.toThrow(/xls/);
  });
});
