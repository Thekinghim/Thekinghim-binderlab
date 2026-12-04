/**
 * Köp från Nayax ur en exporterad fil (Nayax Core): Excel (.xlsx) eller CSV/text. Ren
 * tolkning utan databas, testas i parse.test.ts. Se docs/nayax.md.
 *
 * Nayax har flera exporter med olika rubriker (Dynamic Transaction Monitor, rapporten
 * Transactions/Sales, den schemalagda transaktionsfilen som CSV, Lynx-fälten). Exakt vilka
 * rubriker ägarens export har är inte känt i förväg, så tolkningen är tolerant:
 *
 * - Rubrikraden är den första av de 20 första raderna som har ett belopp och en tid eller
 *   ett transaktions-id (rubrikerna jämförs utan skiftläge, mellanslag, skiljetecken och
 *   accenter; alias på engelska och svenska, FIELD_ALIASES).
 * - Bara avräknade köp räknas: Transaction Status ID 12, Cancel Type 255 eller tom, en
 *   status som "Settled"/"Approved"/"Godkänd". Void, Settlment Failed, Revalue, nekade och
 *   avbrutna hoppas över. En återbetalning (Cancel Type 62/20, ifylld Refund Request Date,
 *   status "Refund"/"Återbetald" eller negativt belopp) blir en rad av slaget "refund".
 * - Beloppet: Settlement Value (SeValue), annars Payed Value, annars Authorization Value.
 *   Kronor med komma eller punkt ("79,00", "1 234,50", "79.00 SEK").
 * - Tiden: GMT-kolumnerna (Settlement Time, Authorization Time, …DateTimeGMT) i första hand,
 *   annars automatens lokala tid (Machine AuTime m.fl.) i `localTimeZone`. Datum och tid i
 *   separata kolumner ("(Date only)" och "(Time only)") slås ihop. Dag/månad avgörs för hela
 *   filen (ett värde över 12 visar ordningen; annars dag först, med en varning).
 * - Valuta: bara SEK (eller tom). Andra hoppas över.
 * - Varunamnet "Bounty(0,A1)" (Product(Product Name(MDB Code,PA Code))) blir "Bounty".
 * - Saknas transaktions-id byggs ett av automat, tid och belopp (samma fil ger samma id).
 */

import ExcelJS from "exceljs";
import Papa from "papaparse";

import { decodeFile } from "@/import/csv-table";
import { zonedToUtc, type LocalDateTime } from "@/import/zoned";
import { checkZipSize, isXlsx } from "@/server/payouts/xlsx";

/** Största fil som tas emot (en Nayax-export för några veckor är långt mindre). */
export const NAYAX_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Högst så många rader läses. */
export const NAYAX_MAX_ROWS = 20_000;
const MAX_COLUMNS = 150;
const MAX_PROBLEMS = 20;

export class NayaxFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NayaxFileError";
  }
}

export type NayaxField =
  | "transactionId"
  | "originalTransactionId"
  | "machineId"
  | "machineName"
  | "machineSerial"
  | "deviceNo"
  | "operatorId"
  | "settlementValue"
  | "payedValue"
  | "authorizationValue"
  | "amount"
  | "currency"
  | "timeUtc"
  | "authTimeUtc"
  | "timeLocal"
  | "authTimeLocal"
  | "dateUtcOnly"
  | "timeUtcOnly"
  | "dateLocalOnly"
  | "timeLocalOnly"
  | "date"
  | "time"
  | "product"
  | "productCode"
  | "status"
  | "statusId"
  | "cancelType"
  | "void"
  | "settlementFailed"
  | "revalue"
  | "refundDate"
  | "paymentMethod"
  | "quantity";

/**
 * Alias per fält, normaliserade (normalizeHeader). Ordningen inom ett fält spelar ingen roll;
 * mellan fälten avgörs en rubrik av första träffen i FIELD_ORDER.
 */
export const FIELD_ALIASES: Readonly<Record<NayaxField, readonly string[]>> = {
  transactionId: [
    "transactionid",
    "nayaxtransactionid",
    "txid",
    "transid",
    "transaktionsid",
    "transaktionid",
    "transaktionsnummer",
    "transaktion",
  ],
  originalTransactionId: [
    "originaltransactionid",
    "ursprungligttransaktionsid",
    "ursprungligtransaktionsid",
    "ursprungligtransaktion",
    "ursprungligttransaktionsnummer",
  ],
  machineId: ["machineid", "nayaxmachineid", "maskinid", "automatid"],
  machineName: [
    "machinename",
    "machinereference",
    "machine",
    "maskinnamn",
    "maskin",
    "automat",
    "automatnamn",
    "automatensnamn",
  ],
  machineSerial: ["machineserialnumber", "machineserial", "serialnumber", "serienummer"],
  deviceNo: [
    "devicenumber",
    "deviceserialnumber",
    "deviceserial",
    "deviceid",
    "vposserialnumber",
    "vposid",
    "enhetsnummer",
    "kortlasare",
  ],
  operatorId: ["operatoridentifier", "machinenumber", "maskinnummer", "automatnummer"],
  settlementValue: [
    "settlementvalue",
    "sevalue",
    "settledvalue",
    "settledamount",
    "settlementamount",
    "avraknatbelopp",
    "avrakningsbelopp",
  ],
  payedValue: ["payedvalue", "paidvalue", "paidamount", "betaltbelopp", "betalt"],
  authorizationValue: [
    "authorizationvalue",
    "authvalue",
    "auvalue",
    "authorizedamount",
    "auktoriseratbelopp",
  ],
  amount: ["amount", "value", "total", "belopp", "summa", "pris", "price", "salevalue"],
  currency: ["currency", "currencycode", "valuta"],
  timeUtc: [
    "settlementtime",
    "settlementtimegmt",
    "settlementdatetimegmt",
    "settlementdatetime",
    "settlementdate",
  ],
  authTimeUtc: [
    "authorizationtime",
    "authorizationtimegmt",
    "authorizationdatetimegmt",
    "authorizationdatetime",
    "authorizationdate",
  ],
  timeLocal: [
    "machinesetime",
    "machinesettlementtime",
    "machinesettlementdatetime",
    "localsettlementtime",
  ],
  authTimeLocal: [
    "machineautime",
    "machineauthorizationtime",
    "machineauthorizationdatetime",
    "machinetime",
    "localtime",
    "transactiondate",
    "transactiontime",
    "transactiondatetime",
    "datetime",
    "datumtid",
    "datumochtid",
    "transaktionsdatum",
    "transaktionstid",
    "tidpunkt",
    "kopdatum",
  ],
  dateUtcOnly: ["settlementtimedateonly"],
  timeUtcOnly: ["settlementtimetimeonly"],
  dateLocalOnly: ["machineautimedateonly", "machinesetimedateonly"],
  timeLocalOnly: ["machineautimetimeonly", "machinesetimetimeonly"],
  date: ["date", "datum", "day", "dag"],
  time: ["time", "tid", "klockslag"],
  product: [
    "productname",
    "product",
    "productselectioninfo",
    "productinfo",
    "produkt",
    "produktnamn",
    "vara",
    "varunamn",
    "artikel",
    "item",
    "itemname",
  ],
  productCode: [
    "productcodeinmap",
    "mdbcode",
    "selection",
    "productpacode",
    "pacode",
    "selectionnumber",
    "val",
    "fack",
  ],
  status: ["transactionstatusname", "status", "transactionstatus", "transaktionsstatus"],
  statusId: ["transactionstatusid", "statusid"],
  cancelType: ["canceltype", "canceltypeid"],
  void: ["void", "isvoid"],
  settlementFailed: ["settlmentfailed", "settlementfailed"],
  revalue: ["isrevaluetransaction", "revalue"],
  refundDate: ["refundrequestdate", "refunddate", "aterbetalningsdatum"],
  paymentMethod: [
    "paymentmethoddescription",
    "paymentmethod",
    "paymentmethodsource",
    "cardbrand",
    "brand",
    "credittype",
    "creditcardtype",
    "betalsatt",
    "betalningsmetod",
    "betalningssatt",
  ],
  quantity: ["productquantity", "quantity", "antal"],
};

const FIELD_ORDER = Object.keys(FIELD_ALIASES) as NayaxField[];

/** Rubrik → jämförbar nyckel: gemener, utan accenter, mellanslag och skiljetecken. */
export function normalizeHeader(header: string): string {
  return header
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Rubrikerna → kolumnindex per fält. En kolumn används för högst ett fält. */
export function mapHeaders(headers: readonly string[]): Partial<Record<NayaxField, number>> {
  const out: Partial<Record<NayaxField, number>> = {};
  const used = new Set<number>();
  // Varukolumnen "Product(Product Name(MDB Code,PA Code))" och varianterna med "=Price".
  headers.forEach((h, i) => {
    if (out.product === undefined && /^\s*product\s*\(/i.test(h)) {
      out.product = i;
      used.add(i);
    }
  });
  const keys = headers.map(normalizeHeader);
  for (const field of FIELD_ORDER) {
    if (out[field] !== undefined) continue;
    const aliases = FIELD_ALIASES[field];
    const index = keys.findIndex((k, i) => !used.has(i) && k !== "" && aliases.includes(k));
    if (index >= 0) {
      out[field] = index;
      used.add(index);
    }
  }
  return out;
}

function hasAmount(m: Partial<Record<NayaxField, number>>): boolean {
  return (
    m.settlementValue !== undefined ||
    m.payedValue !== undefined ||
    m.authorizationValue !== undefined ||
    m.amount !== undefined
  );
}

function hasTime(m: Partial<Record<NayaxField, number>>): boolean {
  return (
    m.timeUtc !== undefined ||
    m.authTimeUtc !== undefined ||
    m.timeLocal !== undefined ||
    m.authTimeLocal !== undefined ||
    m.dateUtcOnly !== undefined ||
    m.dateLocalOnly !== undefined ||
    m.date !== undefined
  );
}

function hasMachine(m: Partial<Record<NayaxField, number>>): boolean {
  return (
    m.machineId !== undefined ||
    m.machineName !== undefined ||
    m.machineSerial !== undefined ||
    m.deviceNo !== undefined ||
    m.operatorId !== undefined
  );
}

// ---------------------------------------------------------------------------
// Belopp, tid och status
// ---------------------------------------------------------------------------

/**
 * Kronor som text → öre. "79", "79,00", "79.00", "1 234,50", "1.234,50", "1,234.50",
 * "79,00 kr", "SEK 79.00", "-79,00", "(79.00)". null när texten inte är ett belopp.
 */
export function parseAmountOre(
  text: string,
  options: { readonly threeDecimals?: boolean } = {},
): number | null {
  let s = text.trim();
  if (s === "") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[A-Za-zÅÄÖåäö$€£:]/g, "").replace(/[\s  ']/g, "");
  if (s.startsWith("-") || s.startsWith("−")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  if (!/^[0-9.,]+$/.test(s) || !/[0-9]/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let intPart: string;
  let fracPart = "";
  if (lastComma >= 0 && lastDot >= 0) {
    const dec = Math.max(lastComma, lastDot);
    intPart = s.slice(0, dec).replace(/[.,]/g, "");
    fracPart = s.slice(dec + 1);
  } else {
    const sep = lastComma >= 0 ? "," : lastDot >= 0 ? "." : null;
    if (sep === null) {
      intPart = s;
    } else {
      const parts = s.split(sep);
      const tail = parts[parts.length - 1]!;
      // En avgränsare följd av exakt tre siffror (och fler grupper eller ingen decimal) är
      // tusental: "1.234", "1,234,567". Annars decimaler: "79,5", "79.00".
      // Filen visar alla belopp med tre decimaler (threeDecimals, se threeDecimalAmounts):
      // "79.000" är 79 kr, inte 79 000.
      if (
        parts.length > 2 ||
        (tail.length === 3 && parts[0] !== "0" && parts[0] !== "" && !options.threeDecimals)
      ) {
        if (parts.length > 2 && tail.length !== 3) return null;
        intPart = parts.join("");
      } else {
        intPart = parts[0]!;
        fracPart = tail;
      }
    }
  }
  if (intPart === "") intPart = "0";
  if (!/^\d+$/.test(intPart) || !/^\d*$/.test(fracPart)) return null;
  // Öre: två decimaler, avrundat (Nayax visar ibland tre).
  const frac = Number(`0.${fracPart || "0"}`);
  const ore = Number(intPart) * 100 + Math.round(frac * 100);
  if (!Number.isSafeInteger(ore)) return null;
  return negative ? -ore : ore;
}

/**
 * Visar filen beloppen med tre decimaler ("79.000", "129,500")? Ja när varje belopp med en
 * avgränsare har exakt tre siffror efter den sista. Ett tusental ("1,234") i en fil med
 * vanliga decimaler ("79.00") står kvar som tusental.
 */
export function threeDecimalAmounts(texts: readonly string[]): boolean {
  let any = false;
  for (const raw of texts) {
    const t = raw.trim().replace(/[^0-9.,]/g, "");
    if (!/[.,]/.test(t)) continue;
    any = true;
    if (!/[.,]\d{3}$/.test(t)) return false;
  }
  return any;
}

interface DateParts {
  /** null när ordningen dag/månad inte går att avgöra ur värdet ensamt. */
  y: number;
  a: number;
  b: number;
  /** a är dag (true), månad (false) eller okänt (null, bara när båda ≤ 12). */
  dayFirst: boolean | null;
  iso: boolean;
}

function parseDatePart(text: string): DateParts | null {
  const s = text.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  if (m) return { y: +m[1]!, a: +m[2]!, b: +m[3]!, dayFirst: false, iso: true };
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) {
    const a = +m[1]!;
    const b = +m[2]!;
    return { y: +m[3]!, a, b, dayFirst: a > 12 ? true : b > 12 ? false : null, iso: false };
  }
  return null;
}

function parseTimePart(
  text: string,
): { h: number; mi: number; s: number; ms: number; pm: boolean | null } | null {
  const m = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:[.,](\d{1,6}))?)?\s*([AaPp]\.?[Mm]\.?)?$/.exec(
    text.trim(),
  );
  if (!m) return null;
  const ms = m[4] ? Math.round(Number(`0.${m[4]}`) * 1000) : 0;
  const pm = m[5] ? /^p/i.test(m[5]) : null;
  return { h: +m[1]!, mi: +m[2]!, s: m[3] ? +m[3] : 0, ms, pm };
}

/** En tid ur filen: absolut (med tidszon) eller lokal utan tidszon. */
export type RawTime =
  | { kind: "absolute"; at: Date }
  | { kind: "local"; date: DateParts; time: ReturnType<typeof parseTimePart> & object };

/** Excel-serienummer (dagar sedan 1899-12-30) som text, t.ex. "46000.6458". */
function excelSerial(text: string): RawTime | null {
  if (!/^\d{5}(?:\.\d+)?$/.test(text.trim())) return null;
  const n = Number(text);
  if (n < 30000 || n > 80000) return null;
  const ms = Math.round((n - 25569) * 86_400_000);
  const d = new Date(ms);
  return {
    kind: "local",
    date: {
      y: d.getUTCFullYear(),
      a: d.getUTCMonth() + 1,
      b: d.getUTCDate(),
      dayFirst: false,
      iso: true,
    },
    time: {
      h: d.getUTCHours(),
      mi: d.getUTCMinutes(),
      s: d.getUTCSeconds(),
      ms: 0,
      pm: null,
    },
  };
}

/** Datum och tid i en text (eller i två). null när det inte är en tid. */
export function parseRawTime(dateText: string, timeText?: string): RawTime | null {
  const text = dateText.trim();
  if (text === "") return null;
  if (timeText === undefined) {
    // ISO med tidszon: Z eller +01:00.
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const at = new Date(text.replace(" ", "T").replace(/\s+/g, ""));
      return Number.isFinite(at.getTime()) ? { kind: "absolute", at } : null;
    }
    const serial = excelSerial(text);
    if (serial) return serial;
    const m = /^(\S+?)(?:[T\s]+|,\s*)(\d{1,2}[:.]\d{2}.*)$/.exec(text);
    if (!m) return null;
    return parseRawTime(m[1]!, m[2]!);
  }
  const date = parseDatePart(text);
  const time = parseTimePart(timeText);
  if (!date || !time) return null;
  return { kind: "local", date, time };
}

function toLocal(raw: Extract<RawTime, { kind: "local" }>, dayFirst: boolean): LocalDateTime {
  const d = raw.date;
  const day = d.iso ? d.b : dayFirst ? d.a : d.b;
  const month = d.iso ? d.a : dayFirst ? d.b : d.a;
  let hour = raw.time.h;
  if (raw.time.pm !== null) {
    if (hour === 12) hour = raw.time.pm ? 12 : 0;
    else if (raw.time.pm) hour += 12;
  }
  return {
    year: d.y,
    month,
    day,
    hour,
    minute: raw.time.mi,
    second: raw.time.s,
    millisecond: raw.time.ms,
  };
}

function validLocal(p: LocalDateTime): boolean {
  if (p.month < 1 || p.month > 12 || p.day < 1 || p.day > 31) return false;
  if (p.hour > 23 || p.minute > 59 || p.second > 59) return false;
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  return d.getUTCDate() === p.day && p.year >= 2000 && p.year <= 2100;
}

/** Lokal tid → UTC i `zone` ("UTC" för GMT-kolumnerna). */
function resolveTime(raw: RawTime, zone: string, dayFirst: boolean): Date | null {
  if (raw.kind === "absolute") return raw.at;
  const local = toLocal(raw, dayFirst);
  if (!validLocal(local)) return null;
  if (zone === "UTC") {
    return new Date(
      Date.UTC(
        local.year,
        local.month - 1,
        local.day,
        local.hour,
        local.minute,
        local.second,
        local.millisecond,
      ),
    );
  }
  return zonedToUtc(local, zone).utc;
}

const TRUE_TEXT = /^(true|yes|ja|1|y|x|sant)$/i;

type RowStatus = "ok" | "refund" | "declined" | "unknown";

/** Radens status ur de statuskolumner som finns (se filhuvudet). */
export function rowStatus(input: {
  status?: string;
  statusId?: string;
  cancelType?: string;
  void?: string;
  settlementFailed?: string;
  revalue?: string;
  refundDate?: string;
}): RowStatus | "skip" {
  if (input.void && TRUE_TEXT.test(input.void.trim())) return "declined";
  if (input.settlementFailed && TRUE_TEXT.test(input.settlementFailed.trim())) return "declined";
  if (input.revalue && TRUE_TEXT.test(input.revalue.trim())) return "skip";
  const cancel = input.cancelType?.trim() ?? "";
  if (cancel === "62" || cancel === "20") return "refund";
  if (input.refundDate && input.refundDate.trim() !== "") return "refund";
  const name = (input.status ?? "").trim().toLowerCase();
  if (/refund|återbet|aterbet|återköp|retur|chargeback/.test(name)) return "refund";
  if (cancel !== "" && cancel !== "255" && cancel !== "0") return "declined";
  if (
    /declin|cancel|avbr|nekad|neka|fail|misslyck|void|error|fel|timeout|reject|avvis|pending|väntar/.test(
      name,
    )
  ) {
    return "declined";
  }
  const id = input.statusId?.trim() ?? "";
  if (id !== "" && id !== "12") return "declined";
  if (/settl|approv|godk|genomf|complet|success|avräkn|avrakn|^ok$|^paid$|betald/.test(name)) {
    return "ok";
  }
  if (id === "12" || cancel === "255") return "ok";
  if (name === "") return "ok";
  return "unknown";
}

/** "Bounty(0,A1)" → { name: "Bounty", code: "A1" }; annars namnet som det är. */
export function cleanProduct(text: string): { name: string | null; code: string | null } {
  const s = text.trim();
  if (s === "") return { name: null, code: null };
  const m = /^(.*?)\s*\(\s*([^,()]*)\s*,\s*([^)=]*?)(?:\s*=\s*[^)]*)?\s*\)\s*$/.exec(s);
  if (m && m[1]!.trim() !== "") {
    const code = m[3]!.trim() || m[2]!.trim() || null;
    return { name: m[1]!.trim().slice(0, 200), code: code ? code.slice(0, 50) : null };
  }
  return { name: s.slice(0, 200), code: null };
}

// ---------------------------------------------------------------------------
// Filen
// ---------------------------------------------------------------------------

export interface NayaxMachineRef {
  /** Nayax interna automat-id (Machine ID). */
  readonly id: string | null;
  readonly name: string | null;
  readonly serial: string | null;
  /** Kortläsarens serienummer (Device Number / VPOS). */
  readonly device: string | null;
  /** Operator Identifier (Machine Number). */
  readonly operatorId: string | null;
}

export interface NayaxSale {
  readonly transactionId: string;
  readonly kind: "sale" | "refund";
  /** Återbetalning: köpets transaktions-id (Original Transaction ID, annars samma id). */
  readonly refundOf: string | null;
  readonly machine: NayaxMachineRef;
  /** Alltid positivt (öre). */
  readonly amountOre: number;
  readonly currency: string | null;
  readonly paidAt: Date;
  readonly product: string | null;
  readonly productCode: string | null;
  readonly paymentMethod: string | null;
  /** Radnummer i filen (rubriken = sin egen rad). */
  readonly line: number;
}

export interface NayaxParseResult {
  readonly format: "xlsx" | "csv";
  readonly sales: NayaxSale[];
  readonly rows: number;
  readonly skipped: {
    declined: number;
    zero: number;
    otherCurrency: number;
    unknownStatus: number;
    invalid: number;
    duplicate: number;
  };
  readonly problems: { line: number; message: string }[];
  readonly warnings: string[];
  /** Rubriken som användes per fält. */
  readonly columns: Partial<Record<NayaxField, string>>;
}

export interface ParseOptions {
  /** Automatens lokala tidszon (Machine AuTime m.fl.). Standard Europe/Stockholm. */
  readonly localTimeZone?: string;
}

/** En tabell (rubrik + rader) ur filen: Excel eller CSV/text. */
export async function readTable(
  bytes: Uint8Array,
): Promise<{ format: "xlsx" | "csv"; rows: { line: number; cells: string[] }[] }> {
  if (bytes.length === 0) throw new NayaxFileError("Filen är tom.");
  if (bytes.length > NAYAX_MAX_FILE_BYTES) {
    throw new NayaxFileError("Filen är för stor (högst 4 MB). Exportera en kortare period.");
  }
  if (isXlsx(bytes)) return { format: "xlsx", rows: await readXlsx(bytes) };
  // Gamla Excel (.xls, OLE2) går inte att läsa.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new NayaxFileError(
      "Filen är en gammal Excel-fil (.xls). Exportera som Excel (.xlsx) eller CSV i Nayax.",
    );
  }
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    throw new NayaxFileError(
      "Filen är en PDF. Exportera transaktionerna som Excel (.xlsx) eller CSV i Nayax.",
    );
  }
  return { format: "csv", rows: readCsv(bytes) };
}

function xlsxCell(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    // Excel saknar tidszon: ExcelJS ger väggklockan som UTC. Avrundat till hela sekunder.
    const d = new Date(Math.round(value.getTime() / 1000) * 1000);
    const p = (n: number) => String(n).padStart(2, "0");
    const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
    // Bara ett datum (ett datumfält) eller bara en tid (1899-12-30 hh:mm).
    if (d.getUTCFullYear() < 1901) {
      return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
    }
    return `${date} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 10000) / 10000);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if ("result" in value && value.result !== undefined) {
      return xlsxCell(value.result as ExcelJS.CellValue);
    }
    if ("richText" in value && Array.isArray(value.richText)) {
      return value.richText.map((r) => r.text).join("");
    }
    if ("text" in value && typeof value.text === "string") return value.text;
    if ("error" in value) return "";
  }
  return String(value);
}

async function readXlsx(bytes: Uint8Array): Promise<{ line: number; cells: string[] }[]> {
  try {
    checkZipSize(bytes);
  } catch {
    throw new NayaxFileError("Excel-filen går inte att läsa (för stor uppackad eller trasig).");
  }
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch {
    throw new NayaxFileError("Excel-filen går inte att läsa. Exportera igen eller välj CSV.");
  }
  let best: { line: number; cells: string[] }[] = [];
  for (const ws of wb.worksheets) {
    const rows: { line: number; cells: string[] }[] = [];
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rows.length > NAYAX_MAX_ROWS) return;
      const values = row.values as ExcelJS.CellValue[];
      const cells: string[] = [];
      const last = Math.min(values.length, MAX_COLUMNS + 1);
      for (let i = 1; i < last; i++) cells.push(xlsxCell(values[i]).trim());
      rows.push({ line: rowNumber, cells });
    });
    // Bladet med en igenkänd rubrikrad vinner; annars det största.
    if (findHeader(rows) !== null) return rows;
    if (rows.length > best.length) best = rows;
  }
  return best;
}

function readCsv(bytes: Uint8Array): { line: number; cells: string[] }[] {
  let text: string;
  try {
    text = decodeFile(bytes).text;
  } catch {
    throw new NayaxFileError("Filen går inte att läsa som text. Exportera som CSV eller Excel.");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n?/g, "\n");
  // Avgränsaren: den som ger flest kolumner på de första raderna (Nayax tillåter , ; tab |).
  const sample = text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(0, 10);
  let delimiter = ",";
  let bestScore = -1;
  for (const d of [",", ";", "\t", "|"]) {
    const score = Math.min(...sample.map((l) => l.split(d).length - 1));
    const total = sample.reduce((n, l) => n + l.split(d).length - 1, 0);
    const s = score * 1000 + total;
    if (score > 0 && s > bestScore) {
      bestScore = s;
      delimiter = d;
    }
  }
  if (bestScore < 0) {
    // En rad per köp utan avgränsare: den rad med flest avgränsare får avgöra.
    let most = 0;
    for (const d of [",", ";", "\t", "|"]) {
      const n = sample.reduce((acc, l) => Math.max(acc, l.split(d).length - 1), 0);
      if (n > most) {
        most = n;
        delimiter = d;
      }
    }
  }
  const parsed = Papa.parse<string[]>(text, {
    delimiter,
    newline: "\n",
    skipEmptyLines: "greedy",
  });
  const rows: { line: number; cells: string[] }[] = [];
  let line = 0;
  for (const r of parsed.data) {
    line += 1;
    if (rows.length > NAYAX_MAX_ROWS) break;
    rows.push({ line, cells: r.slice(0, MAX_COLUMNS).map((c) => String(c ?? "").trim()) });
  }
  return rows;
}

/**
 * Rubriken "Product(Product Name(MDB Code,PA Code))" innehåller ett kommatecken. Står den utan
 * citattecken i en kommaseparerad fil delas den i två celler: cellerna slås ihop tills
 * parenteserna går jämnt ut. Returnerar grupperna (start, antal celler) för att slå ihop
 * dataraderna på samma sätt.
 */
export function mergeParenCells(cells: readonly string[]): {
  cells: string[];
  groups: { start: number; count: number }[];
} {
  const out: string[] = [];
  const groups: { start: number; count: number }[] = [];
  for (let i = 0; i < cells.length; i++) {
    let cell = cells[i]!;
    let depth = (cell.match(/\(/g) ?? []).length - (cell.match(/\)/g) ?? []).length;
    const start = i;
    while (depth > 0 && i + 1 < cells.length && i - start < 4) {
      i += 1;
      cell = `${cell},${cells[i]!}`;
      depth = (cell.match(/\(/g) ?? []).length - (cell.match(/\)/g) ?? []).length;
    }
    if (i > start) groups.push({ start, count: i - start + 1 });
    out.push(cell);
  }
  return { cells: out, groups };
}

function applyGroups(
  cells: readonly string[],
  groups: readonly { start: number; count: number }[],
) {
  if (groups.length === 0) return [...cells];
  const out: string[] = [];
  let g = 0;
  for (let i = 0; i < cells.length; i++) {
    const group = groups[g];
    if (group && group.start === i) {
      out.push(cells.slice(i, i + group.count).join(","));
      i += group.count - 1;
      g += 1;
    } else {
      out.push(cells[i]!);
    }
  }
  return out;
}

function findHeader(rows: readonly { cells: string[] }[]): {
  index: number;
  map: Partial<Record<NayaxField, number>>;
  headers: string[];
  rawLength: number;
  groups: { start: number; count: number }[];
} | null {
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const merged = mergeParenCells(rows[i]!.cells);
    const map = mapHeaders(merged.cells);
    if (hasAmount(map) && (hasTime(map) || map.transactionId !== undefined)) {
      return {
        index: i,
        map,
        headers: merged.cells,
        rawLength: rows[i]!.cells.length,
        groups: merged.groups,
      };
    }
  }
  return null;
}

const FIELD_LABEL: Partial<Record<NayaxField, string>> = {
  transactionId: "Transaction ID",
  machineName: "Machine Name",
  settlementValue: "Settlement Value",
  timeUtc: "Settlement Time",
};

/** Tolkar en exporterad fil. Kastar NayaxFileError med ett svenskt meddelande. */
export async function parseNayaxFile(
  bytes: Uint8Array,
  options: ParseOptions = {},
): Promise<NayaxParseResult> {
  const zone = options.localTimeZone ?? "Europe/Stockholm";
  const { format, rows } = await readTable(bytes);
  if (rows.length > NAYAX_MAX_ROWS) {
    throw new NayaxFileError(
      `Filen har fler än ${NAYAX_MAX_ROWS} rader. Exportera en kortare period.`,
    );
  }
  const header = findHeader(rows);
  if (!header) {
    throw new NayaxFileError(
      "Hittar inga kolumner för belopp och tid. Exportera transaktionerna från Nayax Core " +
        "med rubrikrad (t.ex. Transaction ID, Machine Name, Settlement Value, Settlement Time).",
    );
  }
  const map = header.map;
  if (!hasTime(map)) {
    throw new NayaxFileError("Filen saknar en kolumn med tid (t.ex. Machine AuTime).");
  }
  if (!hasMachine(map)) {
    throw new NayaxFileError(
      "Filen saknar en kolumn med automaten (Machine Name, Machine ID eller Device Number).",
    );
  }
  const headers = header.headers;
  const columns: Partial<Record<NayaxField, string>> = {};
  for (const f of FIELD_ORDER) {
    const i = map[f];
    if (i !== undefined) columns[f] = headers[i] ?? FIELD_LABEL[f] ?? f;
  }

  const get = (cells: readonly string[], f: NayaxField): string => {
    const i = map[f];
    return i === undefined ? "" : (cells[i] ?? "").trim();
  };

  // Dataraderna slås ihop som rubriken när de har lika många celler som den odelade rubriken.
  const body = rows.slice(header.index + 1).map((r) => ({
    line: r.line,
    cells:
      header.groups.length > 0 && r.cells.length === header.rawLength
        ? applyGroups(r.cells, header.groups)
        : r.cells,
  }));

  // Dag/månad för hela filen: ett värde över 12 avgör.
  let dayFirst: boolean | null = null;
  let ambiguous = false;
  const timeOf = (cells: readonly string[]): { raw: RawTime; zone: string } | null => {
    const pick: [NayaxField, NayaxField | null, string][] = [
      ["timeUtc", null, "UTC"],
      ["authTimeUtc", null, "UTC"],
      ["dateUtcOnly", "timeUtcOnly", "UTC"],
      ["timeLocal", null, zone],
      ["authTimeLocal", null, zone],
      ["dateLocalOnly", "timeLocalOnly", zone],
      ["date", "time", zone],
    ];
    for (const [d, t, z] of pick) {
      const dt = get(cells, d);
      if (dt === "") continue;
      const tt = t ? get(cells, t) : undefined;
      const raw = tt === undefined ? parseRawTime(dt) : parseRawTime(dt, tt === "" ? "00:00" : tt);
      if (raw) return { raw, zone: z };
    }
    return null;
  };
  for (const r of body) {
    const t = timeOf(r.cells);
    if (t?.raw.kind === "local" && !t.raw.date.iso) {
      if (t.raw.date.dayFirst !== null) {
        dayFirst ??= t.raw.date.dayFirst;
      } else {
        ambiguous = true;
      }
    }
  }
  const warnings: string[] = [];
  if (dayFirst === null && ambiguous) {
    // Svenska och europeiska exporter: dag först. Amerikanska har AM/PM.
    const anyPm = body.some((r) => {
      const t = timeOf(r.cells);
      return t?.raw.kind === "local" && t.raw.time.pm !== null;
    });
    dayFirst = !anyPm;
    warnings.push(
      dayFirst
        ? "Datumen i filen kan läsas på två sätt; de lästes som dag/månad/år."
        : "Datumen i filen kan läsas på två sätt; de lästes som månad/dag/år (AM/PM).",
    );
  }
  const useDayFirst = dayFirst ?? true;

  const skipped = {
    declined: 0,
    zero: 0,
    otherCurrency: 0,
    unknownStatus: 0,
    invalid: 0,
    duplicate: 0,
  };
  const problems: { line: number; message: string }[] = [];
  const problem = (line: number, message: string) => {
    skipped.invalid += 1;
    if (problems.length < MAX_PROBLEMS) problems.push({ line, message });
  };
  const sales: NayaxSale[] = [];
  const seen = new Set<string>();
  const synthetic = new Map<string, number>();
  const hasSettlement = map.settlementValue !== undefined;
  const amountFields: NayaxField[] = [
    "settlementValue",
    "payedValue",
    "amount",
    "authorizationValue",
  ];
  const threeDecimals = threeDecimalAmounts(
    body.flatMap((r) => amountFields.map((f) => get(r.cells, f)).filter((t) => t !== "")),
  );
  let syntheticIds = 0;

  for (const r of body) {
    const cells = r.cells;
    if (cells.every((c) => c === "")) continue;
    // Summeringsrader ("Total", "Summa") i slutet av en rapport.
    if (/^(total|totals|summa|sum|grand total)\b/i.test(cells.find((c) => c !== "") ?? "")) {
      continue;
    }
    const status = rowStatus({
      status: get(cells, "status"),
      statusId: get(cells, "statusId"),
      cancelType: get(cells, "cancelType"),
      void: get(cells, "void"),
      settlementFailed: get(cells, "settlementFailed"),
      revalue: get(cells, "revalue"),
      refundDate: get(cells, "refundDate"),
    });
    if (status === "skip") {
      skipped.declined += 1;
      continue;
    }
    if (status === "declined") {
      skipped.declined += 1;
      continue;
    }
    if (status === "unknown") {
      skipped.unknownStatus += 1;
      if (problems.length < MAX_PROBLEMS) {
        problems.push({ line: r.line, message: `Okänd status "${get(cells, "status")}".` });
      }
      continue;
    }

    // Beloppet: det avräknade i första hand. Har filen en kolumn för avräknat belopp och den
    // är tom (bara auktoriserat) är köpet inte avräknat.
    const settlementText = get(cells, "settlementValue");
    const amountText = settlementText || get(cells, "payedValue") || get(cells, "amount") || "";
    const fallbackText = get(cells, "authorizationValue");
    if (amountText === "" && hasSettlement && fallbackText !== "") {
      skipped.declined += 1;
      continue;
    }
    const chosen = amountText || fallbackText;
    const amount = parseAmountOre(chosen, { threeDecimals });
    if (amount === null) {
      problem(r.line, chosen === "" ? "Belopp saknas." : `Okänt belopp "${chosen}".`);
      continue;
    }
    if (amount === 0) {
      skipped.zero += 1;
      continue;
    }
    const kind: "sale" | "refund" = status === "refund" || amount < 0 ? "refund" : "sale";
    const currency = get(cells, "currency").toUpperCase() || null;
    if (currency !== null && currency !== "SEK" && currency !== "KR" && currency !== "752") {
      skipped.otherCurrency += 1;
      continue;
    }
    const t = timeOf(cells);
    const paidAt = t ? resolveTime(t.raw, t.zone, useDayFirst) : null;
    if (!paidAt || !Number.isFinite(paidAt.getTime())) {
      problem(r.line, "Tiden saknas eller går inte att läsa.");
      continue;
    }
    const machine: NayaxMachineRef = {
      id: get(cells, "machineId").replace(/\.0+$/, "") || null,
      name: get(cells, "machineName").slice(0, 200) || null,
      serial: get(cells, "machineSerial").slice(0, 100) || null,
      device: get(cells, "deviceNo").slice(0, 100) || null,
      operatorId: get(cells, "operatorId").slice(0, 100) || null,
    };
    if (!machine.id && !machine.name && !machine.serial && !machine.device && !machine.operatorId) {
      problem(r.line, "Automaten saknas.");
      continue;
    }
    const productCell = get(cells, "product");
    const product = cleanProduct(productCell);
    let transactionId = get(cells, "transactionId").replace(/\.0+$/, "");
    if (transactionId === "") {
      // Ett id ur automat, tid och belopp; samma köp två gånger i samma sekund får ett löpnummer.
      const key = `${machineKey(machine)}|${paidAt.toISOString()}|${amount}`;
      const n = (synthetic.get(key) ?? 0) + 1;
      synthetic.set(key, n);
      transactionId = `fil:${key}|${n}`.slice(0, 100);
      syntheticIds += 1;
    }
    const original = get(cells, "originalTransactionId").replace(/\.0+$/, "");
    const dedupe = `${kind}:${transactionId}`;
    if (seen.has(dedupe)) {
      skipped.duplicate += 1;
      continue;
    }
    seen.add(dedupe);
    sales.push({
      transactionId: transactionId.slice(0, 100),
      kind,
      refundOf: kind === "refund" ? (original || transactionId).slice(0, 100) : null,
      machine,
      amountOre: Math.abs(amount),
      currency,
      paidAt,
      product: product.name,
      productCode: get(cells, "productCode").slice(0, 50) || product.code,
      paymentMethod: get(cells, "paymentMethod").slice(0, 60) || null,
      line: r.line,
    });
  }
  if (syntheticIds > 0) {
    warnings.push(
      "Filen saknar Transaction ID. Köpen känns igen på automat, tid och belopp; ladda helst upp en export med Transaction ID.",
    );
  }
  return {
    format,
    sales,
    rows: body.length,
    skipped,
    problems,
    warnings,
    columns,
  };
}

/** Automatens nyckel i datakällan (source_machines.external_id): Nayax id i första hand. */
export function machineKey(m: NayaxMachineRef): string {
  if (m.id) return m.id;
  if (m.name) return `namn:${m.name}`;
  if (m.serial) return `serie:${m.serial}`;
  if (m.device) return `enhet:${m.device}`;
  return `nr:${m.operatorId ?? ""}`;
}
