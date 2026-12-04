/**
 * Inloggning hos Nayax med ägarens eget användarnamn och lösenord (när en Lynx-token inte
 * räcker), och klienten för Nayax mobilapp (MoMa). Bara HTTP: läget och Vault sköts av
 * ./login-sync.ts. Se docs/nayax.md ("Nayax-inloggning").
 *
 * Två vägar:
 * - Lynx: POST {lynx}/v1/signin med {usr, pwd}. Fel uppgifter ger HTTP 200
 *   {"ok":false,"minutesToUnlock":0}. Ett lyckat svar är inte dokumenterat: token söks i
 *   nycklarna token/accessToken/access_token/jwt (också ett par nivåer ner) och i svarshuvudet.
 *   Sedan samma Lynx API som med en token (./lynx.ts).
 * - MoMa (mobilappen): POST {moma}/v1/auth/signin med {username, password}, sedan
 *   GET v1/machines och GET v1/machines/{id}/last-sales med Bearer-token.
 *
 * Regler (kontot spärras hos Nayax efter upprepade fel):
 * - Varje funktion här gör högst ETT anrop för att logga in. Inga omförsök, ingen loop.
 * - Tvåstegsverifiering, captcha och spärr (minutesToUnlock > 0) kringgås aldrig: de blir
 *   ett eget utfall med ett svenskt besked.
 * - Lösenord och token loggas aldrig och står aldrig i ett felmeddelande.
 *
 * Testas mot en låtsasserver (./testing/fake-nayax-login.ts); testerna anropar aldrig Nayax.
 */

import { LYNX_PRODUCTION_URL, LYNX_TIMEOUT_MS, LynxError, lynxTime } from "./lynx";
import type { LynxApi, LynxMachine, LynxSale } from "./lynx";

export const MOMA_PRODUCTION_URL = "https://moma-api.nayax.com";

export type NayaxLoginMethod = "lynx-login" | "moma";
export type NayaxLoginPath = "lynx" | "moma";

export interface NayaxCredentials {
  readonly username: string;
  readonly password: string;
}

/** Vad ett inloggningsförsök gav. Aldrig lösenordet eller token i något annat än `token`. */
export type SignInOutcome =
  | { readonly kind: "token"; readonly token: string; readonly expiresAt: Date | null }
  | { readonly kind: "bad_credentials" }
  | { readonly kind: "locked"; readonly minutesToUnlock: number }
  | { readonly kind: "mfa" }
  | { readonly kind: "captcha" }
  | { readonly kind: "rate_limit" }
  | { readonly kind: "network" }
  | { readonly kind: "server"; readonly status: number }
  /** Nayax nekade på annat sätt (t.ex. 403/404) eller svarade utan token. */
  | { readonly kind: "unknown"; readonly status: number | null };

export interface SignInOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

// -----------------------------------------------------------------------------
// Tolkning av svaret
// -----------------------------------------------------------------------------

const TOKEN_KEYS = new Set(["token", "accesstoken", "access_token", "jwt"]);
const NESTED_KEYS = new Set(["data", "result", "user", "auth", "session", "payload", "value"]);
const TOKEN_SHAPE = /^[\x21-\x7e]{8,8000}$/;
/** Nycklar eller texter som betyder tvåstegsverifiering. */
const MFA_TEXT =
  /(two[\s_-]?factor|(?<![a-z0-9])(2fa|mfa|otp)(?![a-z0-9])|totp|one[\s_-]?time[\s_-]?(pass|code)|verification[\s_-]?code|authenticator|tvåsteg)/i;
/** Texter som betyder fel användarnamn eller lösenord (då provas ingen annan väg). */
const BAD_CREDENTIALS_TEXT =
  /((invalid|incorrect|wrong|bad)[\s_-]*(user[\s_-]*name|user|password|credentials?|login|e-?mail)|(user|account)[\s_-]*not[\s_-]*found|(authentication|login|sign[\s_-]*in)[\s_-]*failed)/i;
const CAPTCHA = /captcha/i;
const MESSAGE_KEYS = new Set([
  "message",
  "error",
  "errormessage",
  "description",
  "detail",
  "reason",
  "status",
  "title",
]);

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function truthy(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.trim() !== "" && !/^(false|0|no|none|null)$/i.test(v.trim());
  if (Array.isArray(v)) return v.length > 0;
  return isObject(v);
}

/** Alla (nyckel, värde) ett par nivåer ner. */
function entries(body: unknown, depth = 0): [string, unknown][] {
  if (!isObject(body) || depth > 3) return [];
  const out: [string, unknown][] = [];
  for (const [k, v] of Object.entries(body)) {
    out.push([k, v]);
    if (isObject(v)) out.push(...entries(v, depth + 1));
  }
  return out;
}

function findToken(body: unknown, depth = 0): string | null {
  if (!isObject(body) || depth > 3) return null;
  for (const [k, v] of Object.entries(body)) {
    if (TOKEN_KEYS.has(k.toLowerCase()) && typeof v === "string" && TOKEN_SHAPE.test(v.trim())) {
      return v.trim();
    }
  }
  for (const [k, v] of Object.entries(body)) {
    if (NESTED_KEYS.has(k.toLowerCase()) || isObject(v)) {
      const found = findToken(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function tokenFromHeaders(headers: Headers | null): string | null {
  if (!headers) return null;
  const auth = headers.get("authorization");
  const bearer = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim())?.[1] : undefined;
  const raw = bearer ?? headers.get("x-auth-token") ?? headers.get("x-access-token");
  return raw && TOKEN_SHAPE.test(raw.trim()) ? raw.trim() : null;
}

function minutesToUnlock(body: unknown): number {
  for (const [k, v] of entries(body)) {
    if (k.toLowerCase() !== "minutestounlock") continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/** Nyckelns ord: "mfaRequired" → ["mfa", "required"], "two_factor" → ["two", "factor"]. */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const MFA_WORDS = new Set(["mfa", "totp", "otp", "2fa", "twofactor"]);
const SETTING_WORDS = new Set(["enabled", "available", "supported", "configured", "allowed"]);

function isMfaKey(key: string): boolean {
  const w = words(key);
  if (w.some((x) => SETTING_WORDS.has(x))) return false;
  return (
    w.some((x) => MFA_WORDS.has(x)) ||
    (w.includes("two") && w.includes("factor")) ||
    (w.includes("verification") && w.includes("code"))
  );
}

function needsMfa(body: unknown): boolean {
  for (const [k, v] of entries(body)) {
    if (isMfaKey(k) && truthy(v)) return true;
    if (MESSAGE_KEYS.has(k.toLowerCase()) && typeof v === "string" && MFA_TEXT.test(v)) return true;
  }
  return false;
}

function saysBadCredentials(body: unknown): boolean {
  for (const [k, v] of entries(body)) {
    if (
      MESSAGE_KEYS.has(k.toLowerCase()) &&
      typeof v === "string" &&
      BAD_CREDENTIALS_TEXT.test(v)
    ) {
      return true;
    }
  }
  return false;
}

function needsCaptcha(body: unknown): boolean {
  for (const [k, v] of entries(body)) {
    if (CAPTCHA.test(k) && truthy(v) && !/sitekey|enabled$|available$/i.test(k)) return true;
    if (MESSAGE_KEYS.has(k.toLowerCase()) && typeof v === "string" && CAPTCHA.test(v)) return true;
  }
  return false;
}

/** Utgångstiden: JWT:ns `exp` (utan att verifiera den), annars expiresIn (sekunder). */
export function tokenExpiry(token: string, body: unknown, now: Date): Date | null {
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
      if (isObject(payload) && typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
        return new Date(payload.exp * 1000);
      }
    } catch {
      // Ingen JWT: utgångstiden avgörs av svaret eller av 401.
    }
  }
  for (const [k, v] of entries(body)) {
    const key = k.toLowerCase();
    if ((key === "expiresin" || key === "expires_in") && typeof v === "number" && v > 0) {
      return new Date(now.getTime() + v * 1000);
    }
  }
  return null;
}

/**
 * Svaret på ett inloggningsförsök → utfall. Ordningen: spärr, tvåsteg, captcha (aldrig
 * kringgås, också när en token finns), token, fel uppgifter, övrigt.
 */
export function classifySignIn(
  status: number,
  body: unknown,
  headers: Headers | null = null,
  now: Date = new Date(),
): SignInOutcome {
  if (status === 429) return { kind: "rate_limit" };
  const locked = minutesToUnlock(body);
  if (locked > 0) return { kind: "locked", minutesToUnlock: locked };
  if (needsMfa(body)) return { kind: "mfa" };
  if (needsCaptcha(body)) return { kind: "captcha" };
  if (status >= 500) return { kind: "server", status };
  if (status >= 200 && status < 300) {
    const token = findToken(body) ?? tokenFromHeaders(headers);
    if (token && !(isObject(body) && body.ok === false)) {
      return { kind: "token", token, expiresAt: tokenExpiry(token, body, now) };
    }
    if (isObject(body) && (body.ok === false || body.success === false)) {
      return { kind: "bad_credentials" };
    }
    // Ett nej i en okänd form räknas som fel uppgifter: hellre inget försök till.
    if (saysBadCredentials(body)) return { kind: "bad_credentials" };
    return { kind: "unknown", status };
  }
  if (status === 400 || status === 401) return { kind: "bad_credentials" };
  if (saysBadCredentials(body)) return { kind: "bad_credentials" };
  return { kind: "unknown", status };
}

const PATH_NAME: Record<NayaxLoginPath, string> = { lynx: "Lynx", moma: "Nayax-appen (MoMa)" };

/** Svenskt besked för ett utfall. Innehåller aldrig lösenord eller token. */
export function signInMessage(path: NayaxLoginPath, outcome: SignInOutcome): string {
  const via = PATH_NAME[path];
  switch (outcome.kind) {
    case "token":
      return `Inloggningen via ${via} fungerade.`;
    case "bad_credentials":
      return `Nayax godtog inte användarnamnet eller lösenordet (${via}). Kontrollera uppgifterna; flera fel i rad spärrar kontot hos Nayax.`;
    case "locked":
      return `Kontot är spärrat hos Nayax i ${Math.ceil(outcome.minutesToUnlock)} min efter för många försök. Vänta och försök sedan en gång.`;
    case "mfa":
      return "Nayax kräver tvåstegsverifiering – be Nayax-supporten om API-behörighet.";
    case "captcha":
      return "Nayax kräver en captcha vid inloggningen – appen kan inte logga in automatiskt. Be Nayax-supporten om API-behörighet.";
    case "rate_limit":
      return `Nayax ber oss vänta (429, ${via}). Försök igen om en stund.`;
    case "network":
      return `Nayax gick inte att nå (${via}).`;
    case "server":
      return `Nayax svarar inte just nu (${outcome.status}, ${via}).`;
    case "unknown":
      return outcome.status !== null && (outcome.status < 200 || outcome.status >= 300)
        ? `Nayax nekade inloggningen via ${via} (${outcome.status}).`
        : `Nayax svarade på inloggningen via ${via} utan token.`;
  }
}

/** Ska nästa väg provas efter det här utfallet? Aldrig efter fel uppgifter, spärr, tvåsteg, captcha eller 429. */
export function signInBlocksOtherPaths(outcome: SignInOutcome): boolean {
  return (
    outcome.kind === "bad_credentials" ||
    outcome.kind === "locked" ||
    outcome.kind === "mfa" ||
    outcome.kind === "captcha" ||
    outcome.kind === "rate_limit"
  );
}

// -----------------------------------------------------------------------------
// Ett försök att logga in (aldrig fler)
// -----------------------------------------------------------------------------

async function signInOnce(
  url: string,
  body: Record<string, string>,
  options: SignInOptions,
): Promise<SignInOutcome> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? LYNX_TIMEOUT_MS),
      cache: "no-store",
      redirect: "manual",
    });
  } catch {
    return { kind: "network" };
  }
  let parsed: unknown = null;
  try {
    const text = await response.text();
    parsed = text.trim() === "" ? null : (JSON.parse(text) as unknown);
  } catch {
    parsed = null;
  }
  return classifySignIn(response.status, parsed, response.headers);
}

/** Lynx: POST /v1/signin {usr, pwd}. Ett anrop. */
export function lynxSignIn(creds: NayaxCredentials, options: SignInOptions = {}) {
  const base = (options.baseUrl ?? LYNX_PRODUCTION_URL).replace(/\/+$/, "");
  return signInOnce(`${base}/v1/signin`, { usr: creds.username, pwd: creds.password }, options);
}

/** MoMa: POST v1/auth/signin {username, password}. Ett anrop. */
export function momaSignIn(creds: NayaxCredentials, options: SignInOptions = {}) {
  const base = (options.baseUrl ?? MOMA_PRODUCTION_URL).replace(/\/+$/, "");
  return signInOnce(
    `${base}/v1/auth/signin`,
    { username: creds.username, password: creds.password },
    options,
  );
}

// -----------------------------------------------------------------------------
// MoMa-klienten (samma gränssnitt som Lynx-klienten, så att inläsningen delas)
// -----------------------------------------------------------------------------

function pick(obj: Record<string, unknown>, ...names: string[]): unknown {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  for (const [k, v] of Object.entries(obj)) if (wanted.has(k.toLowerCase())) return v;
  return undefined;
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

/** Listan i ett svar: en array, eller en array under data/items/machines/sales/results. */
function listOf(body: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(body)) return body.filter(isObject);
  if (isObject(body)) {
    for (const key of ["data", "items", "machines", "sales", "lastSales", "results", "result"]) {
      const v = pick(body, key);
      if (Array.isArray(v)) return v.filter(isObject);
      if (isObject(v)) {
        const inner = listOf(v);
        if (inner) return inner;
      }
    }
  }
  return null;
}

/** Nayax produktkod → fack: 0 = A1, 1 = A2, 10 = A11, 20 = A21. */
export function nayaxCodeToSlot(code: unknown): string | null {
  const s = text(code);
  if (!s || !/^\d{1,3}$/.test(s)) return null;
  return `A${Number(s) + 1}`;
}

/** Ett köp från MoMa → samma form som Lynx (null = inget avräknat köp). */
export function momaSaleToLynx(raw: Record<string, unknown>, machineId: string): LynxSale | null {
  const id = text(pick(raw, "transactionId"));
  if (!id) return null;
  const settled = pick(raw, "settled");
  if (settled === false) return null;
  const settlement = num(pick(raw, "settlementValue"));
  const authorization = num(pick(raw, "authorizationValue"));
  const value =
    settlement !== null && settlement > 0 ? settlement : settled === true ? authorization : null;
  const machineTime = text(pick(raw, "machineAuthorizationTime"));
  const at =
    lynxTime(pick(raw, "authorizationTime")) ??
    // Automatens egen tid bara när den har en tidszon (annars lokal tid, okänd zon).
    (machineTime && /(Z|[+-]\d{2}:?\d{2})$/i.test(machineTime) ? lynxTime(machineTime) : null);
  const productName = text(pick(raw, "productName"));
  const codeFromName = productName ? /\((\d{1,3})\)\s*$/.exec(productName)?.[1] : undefined;
  return {
    transactionId: id,
    machineId: text(pick(raw, "machineId")) ?? machineId,
    machineName: text(pick(raw, "machineName")),
    settlementValue: value,
    authorizationValue: authorization,
    currency: text(pick(raw, "currencyCode", "currency")),
    productName,
    productCode:
      nayaxCodeToSlot(pick(raw, "productCode", "productNumber")) ?? nayaxCodeToSlot(codeFromName),
    paymentMethod: text(pick(raw, "cardBrand", "paymentMethod")),
    at,
  };
}

export function createMomaClient(token: string, options: SignInOptions = {}): LynxApi {
  const base = (options.baseUrl ?? MOMA_PRODUCTION_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? LYNX_TIMEOUT_MS;

  async function get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
        redirect: "manual",
      });
    } catch {
      throw new LynxError("network", "Nayax gick inte att nå. Försök igen om en stund.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const s = response.status;
      if (s === 401) throw new LynxError("auth", "Inloggningen hos Nayax har gått ut (401).", s);
      if (s === 403) {
        throw new LynxError("forbidden", "Nayax tillåter inte anropet (403, Nayax-appen).", s);
      }
      if (s === 429) {
        throw new LynxError(
          "rate_limit",
          "Nayax ber oss vänta (429). Nästa försök om fem minuter.",
          s,
        );
      }
      if (s >= 500) throw new LynxError("server", `Nayax svarar inte just nu (${s}).`, s);
      throw new LynxError("format", `Oväntat svar från Nayax (${s}).`, s);
    }
    try {
      return await response.json();
    } catch {
      throw new LynxError("format", "Nayax svarade inte med JSON.");
    }
  }

  return {
    async machines() {
      const list = listOf(await get("/v1/machines"));
      if (!list) throw new LynxError("format", "Oväntat svar från Nayax (automater).");
      return list.flatMap((m): LynxMachine[] => {
        const id = text(pick(m, "machineId", "id"));
        if (!id) return [];
        return [
          {
            machineId: id,
            name: text(pick(m, "machineName", "name")),
            number: text(pick(m, "machineNumber", "number")),
            serial: text(pick(m, "serialNumber", "machineSerialNumber")),
            deviceSerial: text(pick(m, "deviceSerialNumber", "vposSerialNumber", "deviceSerial")),
          },
        ];
      });
    },
    async lastSales(machineId: string) {
      if (!/^\d{1,20}$/.test(machineId)) return [];
      const list = listOf(await get(`/v1/machines/${machineId}/last-sales`));
      if (!list) throw new LynxError("format", "Oväntat svar från Nayax (köp).");
      return list.flatMap((s) => {
        const sale = momaSaleToLynx(s, machineId);
        return sale ? [sale] : [];
      });
    },
  };
}
