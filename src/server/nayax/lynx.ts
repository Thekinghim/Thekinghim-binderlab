/**
 * Klient för Nayax Lynx API (operational v1, https://devzone.nayax.com/openapi/lynx.yaml).
 * Bara de anrop appen behöver: automaterna (GET /v1/machines) och automatens senaste köp
 * (GET /v1/machines/{MachineID}/lastSales). Inloggning: `Authorization: Bearer <token>`
 * (Nayax Core → Account Settings → Security and Login → User Tokens → Lynx Token).
 *
 * Testas mot en låtsasserver (./testing/fake-lynx.ts); testerna anropar aldrig Nayax.
 * Token loggas aldrig och står aldrig i ett felmeddelande.
 */

import type { NayaxSale } from "./parse";

export const LYNX_PRODUCTION_URL = "https://lynx.nayax.com/operational";
/** Varje anrop får högst så här lång tid. */
export const LYNX_TIMEOUT_MS = 8_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

export type LynxErrorKind = "auth" | "forbidden" | "rate_limit" | "network" | "server" | "format";

export class LynxError extends Error {
  constructor(
    readonly kind: LynxErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "LynxError";
  }
}

export interface LynxMachine {
  readonly machineId: string;
  readonly name: string | null;
  readonly number: string | null;
  readonly serial: string | null;
  readonly deviceSerial: string | null;
}

export interface LynxSale {
  readonly transactionId: string;
  readonly machineId: string;
  readonly machineName: string | null;
  readonly settlementValue: number | null;
  readonly authorizationValue: number | null;
  readonly currency: string | null;
  readonly productName: string | null;
  readonly paymentMethod: string | null;
  /** Facket (t.ex. "A1") när Nayax ger produktkoden (MoMa); Lynx lastSales har den inte. */
  readonly productCode?: string | null;
  /** Tiden i UTC (AuthorizationDateTimeGMT, annars SettlementDateTimeGMT). */
  readonly at: Date | null;
}

export interface LynxApi {
  machines(): Promise<LynxMachine[]>;
  lastSales(machineId: string): Promise<LynxSale[]>;
}

export interface LynxClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Avbryter anropen (cronens gemensamma tidsgräns), utöver tidsgränsen per anrop. */
  readonly signal?: AbortSignal;
}

function text(v: unknown): string | null {
  if (typeof v === "string") return v.trim() === "" ? null : v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** GMT-tid från Lynx: utan tidszon räknas den som UTC. */
export function lynxTime(v: unknown): Date | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  const s = v.trim();
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`;
  const d = new Date(withZone);
  return Number.isFinite(d.getTime()) ? d : null;
}

function errorFor(status: number): LynxError {
  if (status === 401) {
    return new LynxError(
      "auth",
      "Nayax nekade token (401). Kontrollera att det är en Lynx-token från Nayax Core " +
        "(Account Settings → Security and Login → User Tokens) och att Lynx API är påslaget " +
        "för kontot hos Nayax support.",
      status,
    );
  }
  if (status === 403) {
    return new LynxError(
      "forbidden",
      "Nayax tillåter inte anropet (403). Be Nayax support slå på Lynx API för kontot.",
      status,
    );
  }
  if (status === 429) {
    return new LynxError(
      "rate_limit",
      "Nayax ber oss vänta (429). Nästa försök om fem minuter.",
      status,
    );
  }
  if (status >= 500) {
    return new LynxError("server", `Nayax svarar inte just nu (${status}).`, status);
  }
  return new LynxError("format", `Oväntat svar från Nayax (${status}).`, status);
}

export function createLynxClient(token: string, options: LynxClientOptions = {}): LynxApi {
  const base = (options.baseUrl ?? LYNX_PRODUCTION_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? LYNX_TIMEOUT_MS;

  async function get(path: string, params: Record<string, string | number> = {}): Promise<unknown> {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: options.signal
          ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal])
          : AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
    } catch {
      throw new LynxError("network", "Nayax gick inte att nå. Försök igen om en stund.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw errorFor(response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new LynxError("format", "Nayax svarade inte med JSON.");
    }
  }

  return {
    async machines() {
      const out: LynxMachine[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const body = await get("/v1/machines", {
          ResultsLimit: PAGE_SIZE,
          ResultsOffset: page * PAGE_SIZE,
        });
        if (!Array.isArray(body))
          throw new LynxError("format", "Oväntat svar från Nayax (automater).");
        for (const m of body as Record<string, unknown>[]) {
          const id = text(m.MachineID);
          if (!id) continue;
          out.push({
            machineId: id,
            name: text(m.MachineName),
            number: text(m.MachineNumber),
            serial: text(m.SerialNumber),
            deviceSerial: text(m.DeviceSerialNumber) ?? text(m.VPOSSerialNumber),
          });
        }
        if (body.length < PAGE_SIZE) break;
      }
      return out;
    },
    async lastSales(machineId: string) {
      if (!/^\d{1,20}$/.test(machineId)) return [];
      const body = await get(`/v1/machines/${machineId}/lastSales`);
      if (!Array.isArray(body)) throw new LynxError("format", "Oväntat svar från Nayax (köp).");
      return (body as Record<string, unknown>[]).flatMap((s): LynxSale[] => {
        const id = text(s.TransactionID);
        if (!id) return [];
        return [
          {
            transactionId: id,
            machineId: text(s.MachineID) ?? machineId,
            machineName: text(s.MachineName),
            settlementValue: num(s.SettlementValue),
            authorizationValue: num(s.AuthorizationValue),
            currency: text(s.CurrencyCode),
            productName: text(s.ProductName),
            paymentMethod: text(s.CardBrand) ?? text(s.PaymentMethod),
            at: lynxTime(s.AuthorizationDateTimeGMT) ?? lynxTime(s.SettlementDateTimeGMT),
          },
        ];
      });
    },
  };
}

/**
 * Lynx-köp → samma form som en rad ur filen. Bara avräknade köp i SEK med ett belopp > 0 och
 * en tid (lastSales har ingen status; ett belopp ≤ 0 är inget köp).
 */
export function lynxSalesToNayax(sales: readonly LynxSale[]): NayaxSale[] {
  const out: NayaxSale[] = [];
  for (const s of sales) {
    const value = s.settlementValue ?? null;
    if (value === null || value <= 0 || !s.at) continue;
    if (s.currency && s.currency.toUpperCase() !== "SEK") continue;
    const ore = Math.round(value * 100);
    if (!Number.isSafeInteger(ore) || ore <= 0) continue;
    const product = s.productName ? s.productName.replace(/\s*\([^)]*\)\s*$/, "").trim() : null;
    out.push({
      transactionId: s.transactionId,
      kind: "sale",
      refundOf: null,
      machine: {
        id: s.machineId,
        name: s.machineName,
        serial: null,
        device: null,
        operatorId: null,
      },
      amountOre: ore,
      currency: s.currency ? s.currency.toUpperCase() : null,
      paidAt: s.at,
      product: product || null,
      productCode: s.productCode ?? null,
      paymentMethod: s.paymentMethod ? s.paymentMethod.slice(0, 60) : null,
      line: 0,
    });
  }
  return out;
}
