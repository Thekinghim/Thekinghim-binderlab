/**
 * Klient för Vndys integrations-API (v1, https://api.vndy.se/api/v1), docs/vndy-api.md.
 *
 * Läsningar (GET, bekräftade mot riktiga svar 2026-12-06): token (/me), automaterna, facken,
 * automatens hälsa (/diagnostics) och köpen (/transactions, sida för sida bakåt i tiden).
 *
 * En skrivning (bekräftad mot riktiga Vndy 2026-12-06): ett facks antal (setSlotStock),
 * `PUT /machines/{id}/slots/{slotNo}/stock` med `{quantity, expectedQuantity}` och en
 * Idempotency-Key. Alltid med det gamla antalet (jämför-och-sätt): Vndy nekar med 409
 * `quantity_changed` (och `currentQuantity`) om facket har ändrats sedan vi läste det. Samma
 * nyckel igen ger samma svar utan en andra skrivning. Högst 30 skrivningar per 60 s (egen
 * gräns, skild från läsningarnas 120): klienten håller räkningen och slutar innan gränsen.
 *
 * Inloggning: `Authorization: Bearer <token>`. Token loggas aldrig och står aldrig i ett
 * felmeddelande (Vndys egna feltexter rensas också). Testas mot en låtsasserver
 * (./testing/fake-vndy.ts); testerna anropar aldrig Vndy.
 */

export const VNDY_PRODUCTION_URL = "https://api.vndy.se/api/v1";
/** Varje anrop får högst så här lång tid. */
export const VNDY_TIMEOUT_MS = 8_000;
/** Köp per sida (Vndys största). */
export const VNDY_PAGE_SIZE = 200;

export type VndyErrorKind =
  | "auth"
  | "forbidden"
  | "not_found"
  | "not_supported"
  | "conflict"
  | "bad_request"
  /** Vndy nekade skrivningen som felaktig (400 invalid_quantity, idempotency_key_required). */
  | "rejected"
  | "rate_limit"
  | "network"
  | "server"
  | "format";

export class VndyError extends Error {
  constructor(
    readonly kind: VndyErrorKind,
    message: string,
    readonly status: number | null = null,
    /** 409 vid skrivning: Vndys antal i facket nu, om svaret har det. */
    readonly current: number | null = null,
    /** Vndys felkod (t.ex. "quantity_changed", "invalid_quantity"), om svaret har den. */
    readonly code: string | null = null,
    /** 429 eller egen skrivgräns: tidigast nästa försök (ms), om känt. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "VndyError";
  }
}

export interface VndyMe {
  readonly clientId: string | null;
  readonly clientName: string | null;
  readonly tokenName: string | null;
  readonly scopes: string[];
  readonly machineIds: string[];
  readonly expiresAt: Date | null;
}

export interface VndyMachine {
  readonly id: string;
  /** Vndy skriver kundens namn här, inte en plats. */
  readonly location: string | null;
  readonly status: string | null;
  readonly connected: boolean;
  readonly lastSeen: Date | null;
  readonly productCount: number | null;
  readonly temperature1: number | null;
  readonly temperature2: number | null;
  readonly vmNumber: string | null;
  readonly isSimulated: boolean;
}

export interface VndySlot {
  readonly slotNo: number;
  readonly available: boolean;
  /** Antalet i facket (0 när Vndy inte skickade något antal, se `quantityKnown`). */
  readonly quantity: number;
  /** Falskt när Vndy saknade antal för facket: facket räknas inte (inget gissas till 0). */
  readonly quantityKnown: boolean;
  readonly productId: string | null;
  readonly name: string | null;
  readonly category: string | null;
  /** Priset i öre (facket, annars varan). */
  readonly priceOre: number | null;
  readonly hidden: boolean;
}

export interface VndyItem {
  readonly slotNo: number | null;
  readonly productId: string | null;
  readonly name: string | null;
  readonly category: string | null;
  /** Ordinarie styckpris i öre. */
  readonly priceOre: number | null;
  /** Styckpriset efter kampanj i öre. */
  readonly finalPriceOre: number | null;
  /** Pack av varan (0 = inget pack, varan räknas inte; saknas fältet räknas 1). */
  readonly quantity: number;
}

export interface VndyTransaction {
  readonly tradeNo: string;
  readonly status: string;
  readonly paymentMethod: string | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
  /** Efter rabatt, i öre. */
  readonly totalOre: number;
  readonly items: VndyItem[];
  /**
   * NEEDS_REFUND: pack som lämnades ut (Vndys unitsDelivered). null = okänt (fältet saknas):
   * köpet väntar på slutstatus.
   */
  readonly unitsDelivered: number | null;
  /** Vndys deliveredAny (null = saknas). */
  readonly deliveredAny: boolean | null;
}

export interface VndyIssue {
  readonly id: string;
  readonly type: string;
  readonly message: string | null;
  readonly createdAt: Date | null;
}

export interface VndyDiagnostics {
  readonly status: string | null;
  readonly connected: boolean | null;
  readonly lastSeen: Date | null;
  readonly onlineSince: Date | null;
  readonly doorOpen: boolean | null;
  readonly temperature1: number | null;
  readonly temperature2: number | null;
  readonly firmwareVersion: string | null;
  readonly openIssues: VndyIssue[];
}

export interface VndyTransactionPage {
  readonly transactions: VndyTransaction[];
  /** Markören för nästa (äldre) sida, eller null när allt är läst. */
  readonly nextBefore: string | null;
}

export interface VndyApi {
  me(): Promise<VndyMe>;
  machines(): Promise<VndyMachine[]>;
  slots(machineId: string): Promise<VndySlot[]>;
  diagnostics(machineId: string): Promise<VndyDiagnostics>;
  transactions(
    machineId: string,
    query: { since: number; before?: string | null; limit?: number },
  ): Promise<VndyTransactionPage>;
  /**
   * Skriver ett facks antal (0–999). `expected` = antalet vi läste (Vndy nekar med 409
   * annars). `idempotencyKey`: samma nyckel för samma försök (ett nytt anrop efter en timeout
   * ger samma svar utan en andra skrivning), en ny nyckel för ett nytt försök.
   */
  setSlotStock(
    machineId: string,
    slotNo: number,
    input: { quantity: number; expected: number; idempotencyKey: string },
  ): Promise<VndyStockWrite>;
}

/** Vndys svar på en skrivning (200). */
export interface VndyStockWrite {
  readonly quantity: number;
  readonly previousQuantity: number;
  /** "stored" hos Vndy. */
  readonly state: string | null;
}

/** Största antalet i ett fack som Vndy tar emot. */
export const VNDY_MAX_QUANTITY = 999;
/** Idempotency-Key: 8–128 tecken av A–Z, a–z, 0–9, _ och -. */
export const VNDY_IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
/** Vndys gräns för skrivningar: 30 per 60 s. */
export const VNDY_WRITE_LIMIT = { max: 30, windowMs: 60_000 } as const;

/** Ett giltigt antal att skriva (heltal 0–999). */
export function validVndyQuantity(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= VNDY_MAX_QUANTITY;
}

export interface VndyClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Skrivgränsen (tester kan sänka den). */
  readonly writeLimit?: { readonly max: number; readonly windowMs: number };
  /** Klockan för skrivgränsen (tester). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Tolkning (rena funktioner)
// ---------------------------------------------------------------------------

function text(v: unknown, max = 200): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" ? null : t.slice(0, max);
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function int(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isSafeInteger(n) ? n : null;
}

/** Öre som heltal ≥ 0, annars null. */
function ore(v: unknown): number | null {
  const n = int(v);
  return n !== null && n >= 0 ? n : null;
}

/** Vndys tider är sekunder sedan 1970 (UTC). */
export function vndyTime(v: unknown): Date | null {
  const n = num(v);
  if (n === null || n <= 0) return null;
  // Millisekunder (13 siffror) tolereras.
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(Math.round(ms));
  return Number.isFinite(d.getTime()) ? d : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

export function parseMachines(body: unknown): VndyMachine[] {
  const list = record(body)?.machines;
  if (!Array.isArray(list)) throw new VndyError("format", "Oväntat svar från Vndy (automater).");
  return list.flatMap((raw): VndyMachine[] => {
    const m = record(raw);
    const id = m ? text(m.id, 100) : null;
    if (!m || !id) return [];
    return [
      {
        id,
        location: text(m.location),
        status: text(m.status, 40),
        connected: m.connected === true,
        lastSeen: vndyTime(m.lastSeen),
        productCount: int(m.productCount),
        temperature1: num(m.temperature1),
        temperature2: num(m.temperature2),
        vmNumber: text(m.vmNumber, 100),
        isSimulated: m.isSimulated === true,
      },
    ];
  });
}

export function parseSlots(body: unknown): VndySlot[] {
  const list = record(body)?.slots;
  if (!Array.isArray(list)) throw new VndyError("format", "Oväntat svar från Vndy (fack).");
  return list.flatMap((raw): VndySlot[] => {
    const s = record(raw);
    const slotNo = s ? int(s.slotNo) : null;
    if (!s || slotNo === null || slotNo < 0 || slotNo > 10_000) return [];
    const quantity = int(s.quantity);
    return [
      {
        slotNo,
        available: s.available !== false,
        quantity: quantity !== null && quantity > 0 ? Math.min(quantity, 100_000) : 0,
        quantityKnown: quantity !== null,
        productId: text(s.productId, 120),
        name: text(s.name),
        category: text(s.category, 120),
        priceOre: ore(s.price) ?? ore(s.slotPrice) ?? ore(s.productPrice),
        hidden: s.hidden === true,
      },
    ];
  });
}

export function parseTransactionPage(body: unknown): VndyTransactionPage {
  const r = record(body);
  const list = r?.transactions;
  if (!r || !Array.isArray(list)) {
    throw new VndyError("format", "Oväntat svar från Vndy (köp).");
  }
  const transactions = list.flatMap((raw): VndyTransaction[] => {
    const t = record(raw);
    const tradeNo = t ? text(t.tradeNo, 100) : null;
    const createdAt = t ? vndyTime(t.createdAt) : null;
    const status = t ? text(t.status, 40) : null;
    if (!t || !tradeNo || !createdAt || !status) return [];
    const items = Array.isArray(t.items) ? t.items : [];
    return [
      {
        tradeNo,
        status: status.toUpperCase(),
        paymentMethod: text(t.paymentMethod, 60),
        createdAt,
        completedAt: vndyTime(t.completedAt),
        totalOre: ore(t.totalAmount) ?? 0,
        items: items.flatMap((rawItem): VndyItem[] => {
          const i = record(rawItem);
          if (!i) return [];
          // Saknas antalet är det ett pack; 0 (eller negativt) är inget pack.
          const q = i.quantity === undefined || i.quantity === null ? 1 : int(i.quantity);
          return [
            {
              slotNo: int(i.slotNo),
              productId: text(i.productId, 120),
              name: text(i.name),
              category: text(i.category, 120),
              priceOre: ore(i.price),
              finalPriceOre: ore(i.finalPrice),
              quantity: q !== null && q > 0 ? Math.min(q, 1000) : 0,
            },
          ];
        }),
        unitsDelivered: (() => {
          const n = int(t.unitsDelivered);
          return n !== null && n >= 0 ? Math.min(n, 100_000) : null;
        })(),
        deliveredAny: bool(t.deliveredAny),
      },
    ];
  });
  const next = text(r.nextBefore, 200);
  return { transactions, nextBefore: next };
}

export function parseDiagnostics(body: unknown): VndyDiagnostics {
  const d = record(body);
  if (!d) throw new VndyError("format", "Oväntat svar från Vndy (hälsa).");
  const issues = Array.isArray(d.openIssues) ? d.openIssues : [];
  return {
    status: text(d.status, 40),
    connected: bool(d.connected),
    lastSeen: vndyTime(d.lastSeen),
    onlineSince: vndyTime(d.onlineSince),
    doorOpen: bool(d.doorOpen),
    temperature1: num(d.temperature1),
    temperature2: num(d.temperature2),
    firmwareVersion: text(d.firmwareVersion, 100),
    openIssues: issues.flatMap((raw): VndyIssue[] => {
      const i = record(raw);
      const id = i ? text(i.id, 60) : null;
      if (!i || !id) return [];
      return [
        {
          id,
          type: text(i.issueType, 60) ?? "okänt",
          message: text(i.message, 300),
          createdAt: vndyTime(i.createdAt),
        },
      ];
    }),
  };
}

export function parseMe(body: unknown): VndyMe {
  const r = record(body);
  if (!r) throw new VndyError("format", "Oväntat svar från Vndy (token).");
  const client = record(r.client);
  const token = record(r.token);
  return {
    clientId: client ? text(client.id, 100) : null,
    clientName: client ? text(client.name) : null,
    tokenName: token ? text(token.name, 100) : null,
    scopes: Array.isArray(token?.scopes)
      ? (token.scopes as unknown[]).flatMap((s) => (typeof s === "string" ? [s.slice(0, 80)] : []))
      : [],
    machineIds: Array.isArray(r.machineIds)
      ? (r.machineIds as unknown[]).flatMap((s) => (typeof s === "string" ? [s.slice(0, 100)] : []))
      : [],
    expiresAt: token && typeof token.expiresAt === "string" ? new Date(token.expiresAt) : null,
  };
}

// ---------------------------------------------------------------------------
// Fel
// ---------------------------------------------------------------------------

/** Vndys feltext utan något som liknar en token, kort. */
export function cleanVndyText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw
    .replace(/vndy_[A-Za-z0-9_-]+/g, "…")
    .replace(/[A-Za-z0-9]{40,}/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  return t === "" ? null : t.slice(0, 160);
}

/** Sekunder ur ett huvud (Retry-After eller ratelimit-reset), som ms; null om okänt. */
function secondsHeader(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v.trim());
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 3600) * 1000 : null;
}

function errorFor(
  status: number,
  body: unknown,
  isJson: boolean,
  headers: Headers | null = null,
): VndyError {
  const b = record(body);
  const code = typeof b?.error === "string" ? b.error.slice(0, 60) : null;
  const said = cleanVndyText(b?.message) ?? cleanVndyText(b?.error);
  if (status === 401) {
    return new VndyError(
      "auth",
      "Vndy nekade token (401). Kontrollera att hela token från Vndy är inklistrad och inte är återkallad.",
      status,
    );
  }
  if (status === 403) {
    return new VndyError(
      "forbidden",
      `Token från Vndy saknar behörighet för anropet (403)${said ? `: ${said}` : ""}. Be Vndy om behörigheten.`,
      status,
    );
  }
  if (status === 404 && !isJson) {
    // Express "Cannot PUT …": adressen finns inte hos Vndy.
    return new VndyError(
      "not_supported",
      "Vndy har ingen sådan adress (404). Kontakta Vndy om skrivningen av antal.",
      status,
    );
  }
  if (status === 404) {
    return new VndyError(
      "not_found",
      `Vndy hittar inte ${said === "Machine not found" ? "automaten" : "det som efterfrågades"} (404). Är automaten med i token?`,
      status,
    );
  }
  if (status === 405) {
    return new VndyError("not_supported", "Vndy tar inte emot anropet (405).", status);
  }
  if (status === 409) {
    const current =
      int(b?.currentQuantity) ?? int(b?.current) ?? int(record(b?.slot)?.quantity) ?? null;
    return new VndyError(
      "conflict",
      "Facket har ändrats i Vndy sedan antalet lästes (409).",
      status,
      current !== null && current >= 0 ? current : null,
      code ?? "quantity_changed",
    );
  }
  if (status === 429) {
    const wait =
      secondsHeader(headers?.get("retry-after") ?? null) ??
      secondsHeader(headers?.get("ratelimit-reset") ?? null);
    return new VndyError(
      "rate_limit",
      "Vndy ber oss vänta (429). Nästa försök om en stund.",
      status,
      null,
      code,
      wait,
    );
  }
  if (status === 400 && (code === "invalid_quantity" || code === "idempotency_key_required")) {
    // Felaktig skrivning: samma anrop skickas aldrig igen.
    return new VndyError(
      "rejected",
      code === "invalid_quantity"
        ? "Vndy tog inte emot antalet (ska vara ett heltal 0–999)."
        : "Vndy krävde en nyckel för skrivningen (Idempotency-Key).",
      status,
      null,
      code,
    );
  }
  if (status === 400 || status === 422) {
    return new VndyError(
      "bad_request",
      `Vndy tog inte emot anropet (${status})${said ? `: ${said}` : ""}.`,
      status,
      null,
      code,
    );
  }
  if (status >= 500) {
    return new VndyError("server", `Vndy svarar inte just nu (${status}).`, status);
  }
  return new VndyError("format", `Oväntat svar från Vndy (${status}).`, status);
}

/** Vndys svar på en skrivning: antalet nu, antalet före och läget. */
export function parseStockWrite(body: unknown): VndyStockWrite {
  const r = record(body);
  const quantity = r ? int(r.quantity) : null;
  const previous = r ? int(r.previousQuantity) : null;
  if (!r || quantity === null || previous === null) {
    throw new VndyError("format", "Oväntat svar från Vndy (skrivning).");
  }
  return { quantity, previousQuantity: previous, state: text(r.state, 40) };
}

/**
 * Skrivgränsen hos Vndy (30 per 60 s): räknar klientens skrivningar och läser Vndys
 * ratelimit-*-huvuden. Är gränsen nådd skickas inget (rate_limit, med väntetiden).
 */
class WriteBudget {
  private sent: number[] = [];
  private blockedUntil = 0;

  constructor(
    private readonly limit: { readonly max: number; readonly windowMs: number },
    private readonly now: () => number,
  ) {}

  /** Kastar rate_limit om nästa skrivning skulle gå över gränsen. */
  take(): void {
    const t = this.now();
    this.sent = this.sent.filter((at) => at > t - this.limit.windowMs);
    let wait = this.blockedUntil > t ? this.blockedUntil - t : 0;
    if (this.sent.length >= this.limit.max) {
      wait = Math.max(wait, this.sent[0]! + this.limit.windowMs - t);
    }
    if (wait > 0) {
      throw new VndyError(
        "rate_limit",
        "Vndy tar emot högst 30 ändrade fack per minut. Resten skickas om en stund.",
        null,
        null,
        null,
        wait,
      );
    }
    this.sent.push(t);
  }

  /** Vndys huvuden efter en skrivning (ratelimit-remaining/-reset, Retry-After). */
  observe(headers: Headers, status: number): void {
    const remaining = Number(headers.get("ratelimit-remaining"));
    const reset =
      secondsHeader(headers.get("retry-after")) ?? secondsHeader(headers.get("ratelimit-reset"));
    if (status === 429 || (headers.get("ratelimit-remaining") !== null && remaining <= 0)) {
      this.blockedUntil = Math.max(this.blockedUntil, this.now() + (reset ?? this.limit.windowMs));
    }
  }
}

const MACHINE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export function createVndyClient(token: string, options: VndyClientOptions = {}): VndyApi {
  const base = (options.baseUrl ?? VNDY_PRODUCTION_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? VNDY_TIMEOUT_MS;
  const budget = new WriteBudget(
    options.writeLimit ?? VNDY_WRITE_LIMIT,
    options.now ?? (() => Date.now()),
  );

  async function call(
    method: "GET" | "PUT",
    path: string,
    params: Record<string, string | number> = {},
    body?: unknown,
    extra: { headers?: Record<string, string>; onResponse?: (r: Response) => void } = {},
  ): Promise<unknown> {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...extra.headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
        redirect: "error",
      });
    } catch {
      throw new VndyError("network", "Vndy gick inte att nå. Försök igen om en stund.");
    }
    extra.onResponse?.(response);
    const isJson = (response.headers.get("content-type") ?? "").includes("json");
    let parsed: unknown = null;
    if (isJson) {
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
        if (response.ok) throw new VndyError("format", "Vndy svarade inte med JSON.");
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    if (!response.ok) throw errorFor(response.status, parsed, isJson, response.headers);
    if (method === "GET" && !isJson) throw new VndyError("format", "Vndy svarade inte med JSON.");
    return parsed;
  }

  const machinePath = (machineId: string, rest: string) => {
    if (!MACHINE_ID.test(machineId)) {
      throw new VndyError("bad_request", "Ogiltigt automat-id från Vndy.");
    }
    return `/machines/${encodeURIComponent(machineId)}${rest}`;
  };

  return {
    async me() {
      return parseMe(await call("GET", "/me"));
    },
    async machines() {
      return parseMachines(await call("GET", "/machines"));
    },
    async slots(machineId) {
      return parseSlots(await call("GET", machinePath(machineId, "/slots")));
    },
    async diagnostics(machineId) {
      return parseDiagnostics(await call("GET", machinePath(machineId, "/diagnostics")));
    },
    async transactions(machineId, query) {
      const params: Record<string, string | number> = {
        status: "all",
        since: Math.max(0, Math.floor(query.since)),
        limit: Math.min(VNDY_PAGE_SIZE, Math.max(1, query.limit ?? VNDY_PAGE_SIZE)),
      };
      if (query.before) params.before = query.before;
      return parseTransactionPage(
        await call("GET", machinePath(machineId, "/transactions"), params),
      );
    },
    async setSlotStock(machineId, slotNo, input) {
      // Kontrolleras innan något skickas: ett felaktigt antal når aldrig Vndy.
      if (!Number.isSafeInteger(slotNo) || slotNo < 0 || slotNo > 10_000) {
        throw new VndyError("rejected", "Ogiltigt fack.");
      }
      if (!validVndyQuantity(input.quantity)) {
        throw new VndyError(
          "rejected",
          `Antalet ${String(input.quantity)} kan inte skickas till Vndy (heltal 0–${VNDY_MAX_QUANTITY}).`,
        );
      }
      if (!Number.isSafeInteger(input.expected) || input.expected < 0) {
        throw new VndyError("rejected", "Ogiltigt antal i facket före skrivningen.");
      }
      if (!VNDY_IDEMPOTENCY_KEY.test(input.idempotencyKey)) {
        throw new VndyError("rejected", "Ogiltig nyckel för skrivningen (Idempotency-Key).");
      }
      const path = machinePath(machineId, `/slots/${slotNo}/stock`);
      budget.take();
      const body = await call(
        "PUT",
        path,
        {},
        // Alltid med det gamla antalet (aldrig överskrivning utan jämförelse).
        { quantity: input.quantity, expectedQuantity: input.expected },
        {
          headers: { "idempotency-key": input.idempotencyKey },
          onResponse: (r) => budget.observe(r.headers, r.status),
        },
      );
      const out = parseStockWrite(body);
      // Svaret ska gälla just den här skrivningen: antalet vi skickade, från antalet vi läste.
      // Annars räknas facket inte som skrivet (och inget skrivs om på gissning).
      if (out.quantity !== input.quantity || out.previousQuantity !== input.expected) {
        throw new VndyError(
          "format",
          "Vndy svarade med ett annat antal än det som skickades. Antalen läses om.",
        );
      }
      return out;
    },
  };
}
