/**
 * Klient för Awish officiella gRPC-API (tjänsten provider.Provider, se
 * provider-proto.ts och docs/awish-api.md). Läsande anrop: Merchant, Machines,
 * Orders, Order, Products, Banners och PickupCodes. Skrivande anrop (CreateBanner,
 * UpdateBanner, CreatePickupCode) finns bara i AwishMarketingApi och görs bara efter en
 * bekräftelse i appen (Automater → Kampanjer och Gratis-pack). De provas aldrig igen
 * automatiskt: ett nytt försök efter ett avbrutet svar kunde skapa dubbletter.
 *
 * Inloggningen är metadata på varje anrop (leverantörens dokumentation, avsnitt
 * 8.1): `appid` = AppId, `token` = MD5 av `${AppSecret}.${AppKey}` som hex, och
 * `lang` = "en-US" (felmeddelandenas språk). Dokumentationens exempel (Rust,
 * `generate_md5`) ger gemener, och Awish har bekräftat det (3 nov. 2026). Det ligger i
 * konstanten TOKEN_HEX_CASE.
 *
 * Varje anrop har en tidsgräns (15 s). UNAVAILABLE och DEADLINE_EXCEEDED provas
 * igen (högst 3 försök, 0,5 s och 1,5 s väntan); andra fel aldrig. Fel blir
 * AwishApiError med ett svenskt meddelande. Inloggningsuppgifterna skrivs aldrig
 * ut, inte heller i felmeddelanden.
 */

import "server-only";

import { createHash } from "node:crypto";

import * as grpc from "@grpc/grpc-js";
import { fromJSON } from "@grpc/proto-loader";
import protobuf from "protobufjs";

import type { AwishGrpcOrder } from "@/import/adapters/awish-grpc";

import { AWISH_PROVIDER_PROTO } from "./provider-proto";
import { withDocSignFields } from "./proto-doc-fields";
import { signRequest, type AwishSignMode } from "./sign";

/** Leverantörens server enligt dokumentationen (ingen TLS i exemplet). */
export const DEFAULT_AWISH_GRPC_ADDRESS = "49.51.72.74:50051";
/** Gemener: bekräftat av Awish 3 nov. 2026. */
export const TOKEN_HEX_CASE: "lower" | "upper" = "lower";
export const AWISH_LANG = "en-US";
export const AWISH_DEADLINE_MS = 15_000;
export const AWISH_MAX_ATTEMPTS = 3;
/** Awish (3 nov. 2026): högst 50 per sida, standard 20. */
export const AWISH_PER_PAGE = 50;

export interface AwishCredentials {
  appId: string;
  appSecret: string;
  appKey: string;
}

export interface AwishClientOptions {
  address: string;
  tls: boolean;
  deadlineMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Absolut tidpunkt (ms) då körningen måste vara klar. Varje anrops tidsgräns
   * kortas till den tid som återstår, och inget nytt försök görs om det inte hinner.
   * Är tiden slut kastas AwishApiError med kind "budget" (inget anrop görs).
   */
  deadlineAt?: number;
  clock?: () => number;
  /** Signeringsläget för de signerade skrivningarna (standard present_sorted). */
  signMode?: AwishSignMode;
}

/** Ett anrop påbörjas inte med mindre tid kvar än så här. */
export const AWISH_MIN_CALL_MS = 1_000;

/** Adress och TLS ur miljön (AWISH_GRPC_ADDRESS, AWISH_GRPC_TLS). */
export function awishClientConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): Pick<AwishClientOptions, "address" | "tls"> {
  const address = env.AWISH_GRPC_ADDRESS?.trim() || DEFAULT_AWISH_GRPC_ADDRESS;
  const tls = (env.AWISH_GRPC_TLS ?? "false").trim().toLowerCase() === "true";
  return { address, tls };
}

/** Token enligt dokumentationen: MD5 av "AppSecret.AppKey" som hex. */
export function awishToken(appSecret: string, appKey: string): string {
  const hex = createHash("md5").update(`${appSecret}.${appKey}`, "utf8").digest("hex");
  return TOKEN_HEX_CASE === "upper" ? hex.toUpperCase() : hex.toLowerCase();
}

export function awishMetadata(creds: AwishCredentials): grpc.Metadata {
  const md = new grpc.Metadata();
  md.set("appid", creds.appId);
  md.set("token", awishToken(creds.appSecret, creds.appKey));
  md.set("lang", AWISH_LANG);
  return md;
}

// ---------------------------------------------------------------------------
// Proto
// ---------------------------------------------------------------------------

const LOADER_OPTIONS = {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
} as const;

let cachedDefinition: grpc.GrpcObject | null = null;

/** Paketdefinitionen ur den inbäddade proto-texten (ingen fil läses). */
export function awishPackage(): grpc.GrpcObject {
  if (cachedDefinition) return cachedDefinition;
  const root = new protobuf.Root();
  for (const file of [
    "google/protobuf/empty.proto",
    "google/protobuf/wrappers.proto",
    "google/protobuf/any.proto",
    "google/protobuf/struct.proto",
  ]) {
    const common = protobuf.common.get(file);
    if (!common) throw new Error(`protobufjs saknar ${file}.`);
    root.addJSON(common.nested ?? {});
  }
  // doc_timestamp/doc_sign (fält 10/11) i sju skrivningar: se proto-doc-fields.ts.
  protobuf.parse(withDocSignFields(AWISH_PROVIDER_PROTO), root, { keepCase: true });
  root.resolveAll();
  const definition = fromJSON(root.toJSON(), LOADER_OPTIONS);
  cachedDefinition = grpc.loadPackageDefinition(definition);
  return cachedDefinition;
}

/** Tjänstens konstruktor (används av klienten och av testernas låtsasserver). */
export function awishServiceConstructor(): grpc.ServiceClientConstructor {
  const pkg = awishPackage().provider as grpc.GrpcObject;
  return pkg.Provider as grpc.ServiceClientConstructor;
}

// ---------------------------------------------------------------------------
// Typer (efter tolkningen: uint64 som text, valfria fält kan saknas)
// ---------------------------------------------------------------------------

export interface AwishMerchant {
  id: string;
  title: string;
  status: string;
  expiredAt: string | null;
  /** Merchant.config.timezone finns inte i proto-filen; läses om servern ändå skickar den. */
  timezone: string | null;
}

export interface AwishMachine {
  id: string;
  name: string;
  machineNo: string;
  address: string | null;
  isOnline: boolean;
  status: string;
}

/** Samma form som adaptern tolkar (src/import/adapters/awish-grpc.ts). */
export type AwishOrder = AwishGrpcOrder;

/**
 * Ett fack i en automat (Products): kanalens namn ("A3"), varan och antalet.
 * currentInventory är antalet i facket nu, inventory facket kapacitet.
 */
export interface AwishProduct {
  id: string;
  machineId: string;
  /** Kanalens namn ("A3"), eller "" om Awish inte skickar någon kanal. */
  channel: string;
  /** Varans id och namn i Awish, eller null när facket inte har någon vara. */
  goodId: string | null;
  goodName: string | null;
  currentInventory: number;
  capacity: number;
  /** Varans pris i Awish (öre, med moms), när Awish skickar det. Underlag för målandelen. */
  goodPriceOre?: number | null;
}

export interface AwishPage<T> {
  items: T[];
  total: number | null;
  currentPage: number | null;
  perPage: number | null;
  lastPage: number | null;
  /** has_more (valfritt i proto-filen); null = skickades inte. */
  hasMore: boolean | null;
}

export interface AwishApi {
  merchant(call?: AwishCallOptions): Promise<AwishMerchant>;
  /** `call`: steget får en egen tidsgräns (synken), se AwishCallOptions. */
  machines(
    page: { currentPage: number; perPage: number },
    call?: AwishCallOptions,
  ): Promise<AwishPage<AwishMachine>>;
  orders(
    page: {
      currentPage: number;
      perPage: number;
      machineIds?: string[];
    },
    call?: AwishCallOptions,
  ): Promise<AwishPage<AwishOrder>>;
  order(id: string): Promise<AwishOrder | null>;
  /**
   * Automatens fack med antal (Products, ingen sidindelning). `call` kortar anropet när det
   * finns en reservväg (högst `timeoutMs`, `attempts` försök, inget nytt försök på internt fel).
   */
  products(machineId: string, call?: AwishCallOptions): Promise<AwishProduct[]>;
  /**
   * Felsökning (tillfälligt): ett läsande anrop med rått svar. Bara AWISH_PROBE_METHODS;
   * allt annat (Merchant, som skickar app_secret, och alla skrivningar) avvisas innan något
   * skickas. Aldrig nya försök efter internt fel.
   */
  probeRaw?(
    method: AwishProbeMethod,
    request: Record<string, unknown>,
    call?: AwishCallOptions,
  ): Promise<unknown>;
  close(): void;
}

/**
 * Läsande anrop som felsökningen får göra. Merchant finns inte med (svaret innehåller
 * app_secret), inte heller någon skrivning (ExecuteShipment, ReplenishProductInventory,
 * UpdateMachineConfig ...).
 */
export const AWISH_PROBE_METHODS: ReadonlySet<string> = new Set([
  "Order",
  "Orders",
  "Machine",
  "Machines",
  "Products",
  "Banners",
  "PickupCodes",
  "Channels",
  "Version",
  "Currencies",
]);

export type AwishProbeMethod =
  | "Order"
  | "Orders"
  | "Machine"
  | "Machines"
  | "Products"
  | "Banners"
  | "PickupCodes"
  | "Channels"
  | "Version"
  | "Currencies";

/** Per anrop: kortare tidsgräns och färre försök (t.ex. när en reservväg finns). */
export interface AwishCallOptions {
  /** Högsta tidsgräns för ett försök (ms), utöver klientens och körningens. */
  readonly timeoutMs?: number;
  /** Högst så många försök (annars klientens maxAttempts). */
  readonly attempts?: number;
  /**
   * Prova igen en gång när Awish svarar med internt fel (gRPC 13). Standard för läsningar;
   * av när en reservväg finns (då går den direkt dit).
   */
  readonly retryServer?: boolean;
  /**
   * Egen tid för just det här steget, utöver körningens: hur många ms steget har kvar just nu
   * (räknat med anroparens klocka). Tar steget slut på sin tid blir felet "timeout" (Awish
   * svarade inte i tid), inte "budget": resten av körningen har tid kvar och ska veta att
   * Awish hänger.
   */
  readonly stepLeftMs?: () => number;
  /** Prova igen efter en tidsgräns (standard ja). Av när ett nytt försök inte hinns med. */
  readonly retryTimeout?: boolean;
}

/** En kampanjbild på automatens skärm (Banner). Tider i sekunder sedan 1970 (Unix). */
export interface AwishBanner {
  id: string;
  isVisible: boolean;
  /** Utgångstid (Unix-sekunder), eller null. */
  expiredAt: number | null;
  coverImage: string | null;
  title: string;
  hitCount: number;
  viewsCount: number;
  mediaType: number;
}

/** En hämtkod (PickupCode): ger varan i facket product_id gratis. */
export interface AwishPickupCode {
  id: string;
  machineId: string;
  productId: string;
  code: string;
  quantity: number;
  /** Utgångstid i millisekunder, eller null. */
  expiredAtMillis: number | null;
  /** Utgångsdag ("ÅÅÅÅ-MM-DD"), eller null. */
  expiredAt: string | null;
  active: boolean;
}

/** SuccessResponse från ett skrivande anrop. */
export interface AwishWriteResult {
  code: number;
  message: string;
}

/**
 * Banner.media_type för en bild. Proto-filen anger inte värdena ("image, video, text");
 * 1 = bild är leverantörens vanliga ordning och används tills Awish säger annat.
 */
export const AWISH_MEDIA_IMAGE = 1;

export interface AwishBannerInput {
  machineId: string;
  coverImage: string;
  title: string;
  /** Utgångstid, Unix-sekunder. */
  expiredAt: number;
}

/** Läsande och skrivande anrop för kampanjer och hämtkoder. */
export interface AwishMarketingApi {
  /** Automatens fack (samma som AwishApi.products), för att välja facket för en kod. */
  products(machineId: string, call?: AwishCallOptions): Promise<AwishProduct[]>;
  banners(machineId: string): Promise<AwishBanner[]>;
  createBanner(input: AwishBannerInput): Promise<AwishWriteResult>;
  updateBanner(input: AwishBannerInput & { id: string }): Promise<AwishWriteResult>;
  pickupCodes(machineId: string): Promise<AwishPickupCode[]>;
  createPickupCodes(input: {
    machineId: string;
    productId: string;
    /** Antal koder. */
    quantity: number;
    /** Utgångstid, Unix-sekunder. */
    expiredAt: number;
  }): Promise<AwishWriteResult>;
  close(): void;
}

type Obj = Record<string, unknown>;

function str(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value);
}

function optStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return s === "" ? null : s;
}

function optInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function obj(value: unknown): Obj {
  return value && typeof value === "object" ? (value as Obj) : {};
}

export function toMerchant(raw: unknown): AwishMerchant {
  const m = obj(raw);
  const config = obj(m.config);
  return {
    id: str(m.id),
    title: str(m.title),
    status: str(m.status),
    expiredAt: optStr(m.expired_at),
    timezone: optStr(config.timezone),
  };
}

export function toMachine(raw: unknown): AwishMachine {
  const m = obj(raw);
  return {
    id: str(m.id),
    name: str(m.name),
    machineNo: str(m.machine_no),
    address: optStr(m.address),
    isOnline: m.is_online === true,
    status: str(m.status),
  };
}

export function toOrder(raw: unknown): AwishOrder {
  const o = obj(raw);
  const records = Array.isArray(o.order_records) ? o.order_records : [];
  return {
    id: str(o.id),
    date: str(o.date),
    tradeId: optStr(o.trade_id),
    title: optStr(o.title),
    amount: str(o.amount),
    payTime: optStr(o.pay_time),
    status: str(o.status),
    isFree: o.is_free === true,
    taxTotal: optStr(o.tax_total),
    pickupCodeId: optStr(o.pickup_code_id),
    paymentId: str(o.payment_id),
    machineId: str(o.machine_id),
    records: records.map((r) => {
      const rec = obj(r);
      return {
        productId: str(rec.product_id),
        quantity: str(rec.quantity),
        price: str(rec.price),
      };
    }),
    totalCashAmount: optStr(o.total_cash_amount),
    changeCashAmount: optStr(o.change_cash_amount),
  };
}

/** Heltal ≥ 0 ur ett uint64-fält (text eller tal); annat blir 0. */
function count(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** Awishs pris ("179.00") → öre, eller null när det saknas eller inte är ett pris över 0. */
function priceOre(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).trim());
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  return Math.round(n * 100);
}

export function toProduct(raw: unknown): AwishProduct {
  const p = obj(raw);
  const channel = obj(p.channel);
  const good = p.good && typeof p.good === "object" ? obj(p.good) : null;
  const goodName = good ? optStr(good.name)?.trim() || null : null;
  return {
    id: str(p.id),
    machineId: str(p.machine_id),
    channel: str(channel.name).trim(),
    goodId: good ? optStr(good.id) : null,
    goodName,
    currentInventory: count(p.current_inventory),
    capacity: count(p.inventory),
    // Bara när Awish skickar ett pris (äldre svar och tester har inget).
    ...(good && priceOre(good.price) !== null ? { goodPriceOre: priceOre(good.price) } : {}),
  };
}

export function toBanner(raw: unknown): AwishBanner {
  const b = obj(raw);
  return {
    id: str(b.id),
    isVisible: b.is_visible === true,
    expiredAt: optInt(b.expired_at),
    coverImage: optStr(b.cover_image),
    title: str(b.title),
    hitCount: count(b.hit_count),
    viewsCount: count(b.views_count),
    mediaType: count(b.media_type),
  };
}

export function toPickupCode(raw: unknown): AwishPickupCode {
  const c = obj(raw);
  return {
    id: str(c.id),
    machineId: str(c.machine_id),
    productId: str(c.product_id),
    code: str(c.code).trim(),
    quantity: count(c.quantity),
    expiredAtMillis: optInt(c.expired_at_millis),
    expiredAt: optStr(c.expired_at),
    active: c.status === true,
  };
}

/**
 * SuccessResponse: code 0 eller 200–299 är lyckat (proto-filen: "HTTP status code or
 * internal success code"). Annat blir AwishApiError med Awish meddelande (kortat).
 */
export function toWriteResult(raw: unknown): AwishWriteResult {
  const r = obj(raw);
  const code = Number(r.code ?? 0);
  const message = str(r.message).replace(/\s+/g, " ").trim().slice(0, 200);
  const ok = Number.isFinite(code) && (code === 0 || (code >= 200 && code < 300));
  if (!ok) {
    throw new AwishApiError(
      "server",
      `Awish sa nej${Number.isFinite(code) ? ` (kod ${code})` : ""}${message ? `: ${message}` : ""}.`,
    );
  }
  return { code, message };
}

function pageOf<T>(raw: unknown, map: (item: unknown) => T): AwishPage<T> {
  const r = obj(raw);
  const data = Array.isArray(r.data) ? r.data : [];
  return {
    items: data.map(map),
    total: optInt(r.total),
    currentPage: optInt(r.current_page),
    perPage: optInt(r.per_page),
    lastPage: optInt(r.last_page),
    hasMore: typeof r.has_more === "boolean" ? r.has_more : null,
  };
}

// ---------------------------------------------------------------------------
// Fel
// ---------------------------------------------------------------------------

export type AwishErrorKind =
  | "auth"
  | "not_found"
  | "unavailable"
  | "timeout"
  | "invalid_response"
  | "server"
  /** Körningens tidsgräns (deadlineAt) nåddes; fortsätter nästa körning. */
  | "budget"
  /** Awish har ändrat sitt API (fält, typer eller signering) så att anropet inte längre passar. */
  | "changed"
  /**
   * Webbpanelen tar inte emot fler anrop just nu (HTTP 429). Provas inte igen i samma körning:
   * fler anrop gör det värre och upprepade inloggningar kan spärra kontot.
   */
  | "rate_limited";

export class AwishApiError extends Error {
  readonly kind: AwishErrorKind;
  readonly grpcCode: number | null;
  /** Awishs egen feltext, för loggen. Visas aldrig för användaren. */
  readonly technical: string | null;

  constructor(
    kind: AwishErrorKind,
    message: string,
    grpcCode: number | null = null,
    technical: string | null = null,
  ) {
    super(message);
    this.name = "AwishApiError";
    this.kind = kind;
    this.grpcCode = grpcCode;
    this.technical = technical;
  }

  get retryable(): boolean {
    return this.kind === "unavailable" || this.kind === "timeout";
  }
}

/** Awish mellanprogram svarar med korta engelska meddelanden; de blir svenska här. */
const KNOWN_MESSAGES: Array<{ match: RegExp; kind: AwishErrorKind; text: string }> = [
  {
    match: /appid is missing|missing appid/i,
    kind: "auth",
    text: "Awish fick inget AppId. Spara AppId under Datakällor igen.",
  },
  {
    match: /merchant (is )?not found|merchant does not exist/i,
    kind: "auth",
    text: "Awish hittar inget konto med det AppId. Kontrollera AppId under Datakällor.",
  },
  {
    match: /token is missing|missing token/i,
    kind: "auth",
    text: "Awish fick ingen token. Spara AppSecret och AppKey under Datakällor igen.",
  },
  {
    // Bara mellanprogrammets text om kontot, inte t.ex. "certificate has expired".
    match: /merchant (has |is )?expired|account (has |is )?expired/i,
    kind: "auth",
    text: "Awish-kontot har gått ut. Förläng det hos Awish (Merchant → Merchant Detail).",
  },
  {
    // Signerade skrivningar (v1.2.40+): tidsfönstret och signaturfelen före inloggningsfelen.
    // "invalid signature" (utan "verify failed") är Awishs inloggningsfel för fel
    // AppSecret/AppKey och räknas därför inte som signaturfel.
    match: /time window/i,
    kind: "server",
    text: "Awish tyckte att klockan var fel. Försök igen om en minut.",
  },
  {
    match: /sign(ature)?( verify)? failed|\binvalid sign\b|expected hexadecimal|hmac/i,
    kind: "changed",
    text: "Awish godkände inte signaturen. Testa under Datakällor → Awish API.",
  },
  {
    match: /permission denied|invalid token|token (is )?invalid|invalid signature|unauthori[sz]ed/i,
    kind: "auth",
    text: "Awish nekade anropet. AppSecret eller AppKey stämmer inte. Kontrollera dem under Merchant → Developer Center.",
  },
];

/** Gör ett gRPC-fel till AwishApiError. Meddelandet innehåller aldrig hemligheter. */
export function mapGrpcError(error: unknown, address: string): AwishApiError {
  if (error instanceof AwishApiError) return error;
  const e = obj(error);
  const code = typeof e.code === "number" ? e.code : null;
  const details = typeof e.details === "string" ? e.details : String(e.message ?? "");
  // Transportfel avgörs av koden, inte av texten (t.ex. "certificate has expired" vid
  // TLS är UNAVAILABLE och ska provas igen, inte bli ett inloggningsfel).
  if (code === grpc.status.UNAVAILABLE) {
    return new AwishApiError(
      "unavailable",
      `Awish svarar inte (${address}). Synken försöker igen om fem minuter.`,
      code,
    );
  }
  // Awish begränsar anropen (hur Awish signalerar det är inte känt; RESOURCE_EXHAUSTED är
  // gRPC:s kod för det). Provas igen som när Awish inte svarar.
  if (code === grpc.status.RESOURCE_EXHAUSTED) {
    return new AwishApiError(
      "unavailable",
      "Awish tar inte emot fler anrop just nu. Synken försöker igen om en stund.",
      code,
    );
  }
  if (code === grpc.status.DEADLINE_EXCEEDED) {
    return new AwishApiError(
      "timeout",
      `Awish svarade inte inom ${AWISH_DEADLINE_MS / 1000} sekunder.`,
      code,
    );
  }
  for (const known of KNOWN_MESSAGES) {
    if (known.match.test(details)) return new AwishApiError(known.kind, known.text, code);
  }
  switch (code) {
    case grpc.status.UNAUTHENTICATED:
    case grpc.status.PERMISSION_DENIED:
      return new AwishApiError(
        "auth",
        "Awish nekade anropet. Kontrollera AppId, AppSecret och AppKey under Datakällor.",
        code,
      );
    case grpc.status.NOT_FOUND:
      return new AwishApiError("not_found", "Awish hittade inte det som efterfrågades.", code);
    case grpc.status.UNIMPLEMENTED:
      return new AwishApiError(
        "server",
        "Awish-servern känner inte till anropet. Proto-filen kan vara inaktuell.",
        code,
      );
    default: {
      const clean = details.replace(/\s+/g, " ").trim().slice(0, 200);
      return new AwishApiError(
        "server",
        `Awish svarade med ett fel${code === null ? "" : ` (gRPC-kod ${code})`}${clean ? `: ${clean}` : ""}.`,
        code,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Klienten
// ---------------------------------------------------------------------------

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const BACKOFF_MS = [500, 1500];

/** Fel när körningens tidsgräns nås: inget mer hämtas, nästa körning fortsätter. */
/** Stegets egen tid tog slut (AwishCallOptions.stepLeftMs): Awish svarade inte i tid. */
export function sliceTimeoutError(): AwishApiError {
  return new AwishApiError(
    "timeout",
    "Awish svarade inte i tid. Synken försöker igen nästa gång.",
    grpc.status.DEADLINE_EXCEEDED,
  );
}

export function budgetError(): AwishApiError {
  return new AwishApiError(
    "budget",
    "Körningens tidsgräns nåddes innan Awish hann svara. Synken fortsätter nästa gång.",
  );
}

function isLoopback(address: string): boolean {
  const host = address
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

let warnedPlaintext = false;

/** En varning per process: utan TLS går token (MD5 av AppSecret.AppKey) i klartext. */
function warnPlaintextOnce(address: string): void {
  if (warnedPlaintext || isLoopback(address)) return;
  warnedPlaintext = true;
  console.warn(
    `[awish] gRPC till ${address} utan TLS: appid och token skickas okrypterat (AWISH_GRPC_TLS=false). Se docs/awish-api.md, Säkerhet.`,
  );
}

type Unary = (
  request: Obj,
  metadata: grpc.Metadata,
  options: grpc.CallOptions,
  callback: (error: grpc.ServiceError | null, response: unknown) => void,
) => void;

export function createAwishClient(
  creds: AwishCredentials,
  options: AwishClientOptions,
): AwishApi & AwishMarketingApi {
  const Ctor = awishServiceConstructor();
  if (!options.tls) warnPlaintextOnce(options.address);
  const credentials = options.tls
    ? grpc.credentials.createSsl()
    : grpc.credentials.createInsecure();
  const client = new Ctor(options.address, credentials, {
    "grpc.max_receive_message_length": 16 * 1024 * 1024,
  });
  const deadlineMs = options.deadlineMs ?? AWISH_DEADLINE_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? AWISH_MAX_ATTEMPTS);
  const sleep = options.sleep ?? defaultSleep;
  const clock = options.clock ?? Date.now;
  const remaining = (): number =>
    options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - clock();

  const once = (method: string, request: Obj, timeoutMs: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const fn = (client as unknown as Record<string, Unary>)[method];
      if (typeof fn !== "function") {
        reject(new AwishApiError("server", `Okänt anrop ${method}.`));
        return;
      }
      fn.call(
        client,
        request,
        awishMetadata(creds),
        { deadline: new Date(Date.now() + timeoutMs) },
        (error, response) => (error ? reject(error) : resolve(response)),
      );
    });

  /**
   * Ett anrop med nya försök. `retry` false: skrivning, aldrig igen. Läsningar provas igen vid
   * UNAVAILABLE/DEADLINE_EXCEEDED/RESOURCE_EXHAUSTED (högst maxAttempts) och en gång vid
   * internt fel (gRPC 13), som Awish ibland svarar med en kort stund.
   */
  const call = async (
    method: string,
    request: Obj,
    retry: boolean = true,
    per: AwishCallOptions = {},
  ): Promise<unknown> => {
    const attemptsMax = Math.max(1, Math.min(maxAttempts, per.attempts ?? maxAttempts));
    const ownLimit = Math.min(deadlineMs, per.timeoutMs ?? deadlineMs);
    const retryServer = retry && per.retryServer !== false;
    // Stegets egen tid (synken: automaterna, orderna). Tar den slut är det Awish som hänger.
    const sliceLeft = () => (per.stepLeftMs ? per.stepLeftMs() : Number.POSITIVE_INFINITY);
    let serverRetried = false;
    for (let attempt = 1; ; attempt += 1) {
      const runLeft = remaining();
      const stepLeft = sliceLeft();
      const bySlice = stepLeft < runLeft;
      const left = Math.min(runLeft, stepLeft);
      if (left < AWISH_MIN_CALL_MS) throw bySlice ? sliceTimeoutError() : budgetError();
      const timeoutMs = Math.min(ownLimit, Math.floor(left));
      try {
        return await once(method, request, timeoutMs);
      } catch (error) {
        const mapped = mapGrpcError(error, options.address);
        // Tidsgränsen kortades av körningens budget: det är budgeten som tog slut. Kortades
        // den av stegets egen tid svarade Awish inte i tid (timeout).
        if (mapped.kind === "timeout" && timeoutMs < ownLimit) {
          throw bySlice ? sliceTimeoutError() : budgetError();
        }
        const internal =
          retryServer && mapped.kind === "server" && mapped.grpcCode === grpc.status.INTERNAL;
        const retryable =
          mapped.retryable && !(mapped.kind === "timeout" && per.retryTimeout === false);
        const again = retry && attempt < attemptsMax && (retryable || (internal && !serverRetried));
        if (!again) throw mapped;
        if (internal) serverRetried = true;
        const backoff = BACKOFF_MS[attempt - 1] ?? 1500;
        // Hinner nästa försök inte med, ges felet direkt.
        if (Math.min(remaining(), sliceLeft()) - backoff < AWISH_MIN_CALL_MS) throw mapped;
        await sleep(backoff);
      }
    }
  };

  return {
    async merchant(per) {
      const res = obj(await call("Merchant", {}, true, per));
      return toMerchant(res.data);
    },
    async machines(page, per) {
      return pageOf(
        await call(
          "Machines",
          { current_page: page.currentPage, per_page: page.perPage },
          true,
          per,
        ),
        toMachine,
      );
    },
    async orders(page, per) {
      const request: Obj = { current_page: page.currentPage, per_page: page.perPage };
      if (page.machineIds && page.machineIds.length > 0) request.machine_ids = page.machineIds;
      return pageOf(await call("Orders", request, true, per), toOrder);
    },
    async order(id) {
      const res = obj(await call("Order", { id }));
      return res.data ? toOrder(res.data) : null;
    },
    async products(machineId, per) {
      const res = obj(await call("Products", { machine_id: machineId }, true, per));
      return (Array.isArray(res.data) ? res.data : []).map(toProduct);
    },
    async probeRaw(method, request, per) {
      if (!AWISH_PROBE_METHODS.has(method)) {
        throw new AwishApiError("server", `Anropet ${String(method)} är inte tillåtet.`);
      }
      return call(method, request, true, { ...per, retryServer: false });
    },
    async banners(machineId) {
      const res = obj(await call("Banners", { machine_id: machineId }));
      return (Array.isArray(res.data) ? res.data : []).map(toBanner);
    },
    async createBanner(input) {
      return toWriteResult(
        await call(
          "CreateBanner",
          signRequest(
            "CreateBannerRequest",
            {
              machine_id: input.machineId,
              cover_image: input.coverImage,
              title: input.title,
              expired_at: input.expiredAt,
              media_type: AWISH_MEDIA_IMAGE,
              is_link: false,
            },
            creds.appId,
            { mode: options.signMode, nowSeconds: Math.floor(clock() / 1000) },
          ),
          false,
        ),
      );
    },
    async updateBanner(input) {
      return toWriteResult(
        await call(
          "UpdateBanner",
          signRequest(
            "UpdateBannerRequest",
            {
              id: input.id,
              machine_id: input.machineId,
              cover_image: input.coverImage,
              title: input.title,
              expired_at: input.expiredAt,
              media_type: AWISH_MEDIA_IMAGE,
            },
            creds.appId,
            { mode: options.signMode, nowSeconds: Math.floor(clock() / 1000) },
          ),
          false,
        ),
      );
    },
    async pickupCodes(machineId) {
      const res = obj(await call("PickupCodes", { machine_id: machineId }));
      return (Array.isArray(res.data) ? res.data : []).map(toPickupCode);
    },
    async createPickupCodes(input) {
      return toWriteResult(
        await call(
          "CreatePickupCode",
          signRequest(
            "CreatePickupCodesRequest",
            {
              machine_id: input.machineId,
              product_id: input.productId,
              quantity: input.quantity,
              expired_at: input.expiredAt,
              status: true,
            },
            creds.appId,
            { mode: options.signMode, nowSeconds: Math.floor(clock() / 1000) },
          ),
          false,
        ),
      );
    },
    close() {
      client.close();
    },
  };
}
