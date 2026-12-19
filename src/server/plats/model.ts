/**
 * Platsdelning ("Var är vi", /plats) med appen OwnTracks: nycklar, läsning av det telefonen
 * skickar, svaret med de andras platser och inställningslänken. Rena funktioner, testas i
 * model.test.ts. Formatet: https://owntracks.org/booklet/tech/http/ och /tech/json/.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { initials } from "./initials";

export { initials };

export const LOCATION_TOKEN_PREFIX = "blp_";
const FORMAT = /^blp_[A-Za-z0-9_-]{43}$/;
const MAX_HEADER = 300;

export interface NewLocationToken {
  /** Finns bara i inställningslänken som visas en gång; sparas aldrig. */
  readonly token: string;
  readonly hash: string;
  readonly prefix: string;
}

export function hashLocationToken(token: string): string {
  return createHash("sha256").update(`binderlab-plats:${token}`).digest("hex");
}

export function generateLocationToken(): NewLocationToken {
  const token = LOCATION_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashLocationToken(token), prefix: token.slice(0, 10) };
}

export function isLocationToken(value: string): boolean {
  return FORMAT.test(value);
}

/**
 * Nyckeln ur Authorization-huvudet. OwnTracks skickar Basic (användarnamn:lösenord), där
 * lösenordet är nyckeln; "Bearer blp_…" godtas också. Aldrig ur adressen.
 */
export function locationTokenFromHeader(header: string | null): string | null {
  if (!header || header.length > MAX_HEADER) return null;
  const bearer = /^Bearer[ ]+(\S+)[ ]*$/.exec(header);
  if (bearer) return isLocationToken(bearer[1]!) ? bearer[1]! : null;
  const basic = /^Basic[ ]+([A-Za-z0-9+/=]+)[ ]*$/.exec(header);
  if (!basic) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(basic[1]!, "base64").toString("utf8");
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  const password = decoded.slice(colon + 1);
  return isLocationToken(password) ? password : null;
}

export function sameLocationHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface LocationFix {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly batteryPct: number | null;
  readonly recordedAt: Date;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * En plats ur det OwnTracks skickar (`_type: "location"`), annars null (t.ex. en tom
 * POST eller andra meddelanden). Tid i framtiden (mer än 5 minuter) eller äldre än 7 dagar
 * godtas inte.
 */
export function parseOwnTracks(body: unknown, now: Date): LocationFix | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b._type !== "location") return null;
  const lat = num(b.lat);
  const lon = num(b.lon);
  const tst = num(b.tst);
  if (lat === null || lon === null || tst === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const at = new Date(Math.round(tst) * 1000);
  const age = now.getTime() - at.getTime();
  if (age < -5 * 60_000 || age > 7 * 24 * 3600_000) return null;
  const acc = num(b.acc);
  const batt = num(b.batt);
  return {
    latitude: lat,
    longitude: lon,
    accuracyM: acc !== null && acc >= 0 && acc <= 100_000 ? Math.round(acc) : null,
    batteryPct: batt !== null && batt >= 0 && batt <= 100 ? Math.round(batt) : null,
    recordedAt: at,
  };
}

export interface Friend {
  readonly userId: string;
  readonly name: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly batteryPct: number | null;
  readonly recordedAt: string;
}

/** Svaret till OwnTracks: de andras senaste plats och namn, så att appen visar dem. */
export function ownTracksFriends(friends: readonly Friend[]): unknown[] {
  const out: unknown[] = [];
  for (const f of friends) {
    const tid = initials(f.name);
    const topic = `owntracks/binderlab/${f.userId}`;
    out.push({ _type: "card", tid, name: f.name, topic });
    out.push({
      _type: "location",
      tid,
      topic,
      lat: f.latitude,
      lon: f.longitude,
      tst: Math.floor(Date.parse(f.recordedAt) / 1000),
      ...(f.accuracyM !== null ? { acc: f.accuracyM } : {}),
      ...(f.batteryPct !== null ? { batt: f.batteryPct } : {}),
    });
  }
  return out;
}

const SAFE_URL =
  /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$|^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

/**
 * Länken som ställer in OwnTracks med ett tryck (owntracks:///config?inline=…). Läget HTTP
 * (mode 3) mot vår adress, nyckeln som lösenord, och "Flytta" (monitoring 2): platsen skickas
 * när telefonen flyttat 100 m eller efter 2 minuter. I appen kan man byta till "Betydande"
 * (sparar batteri: var 500:e meter, högst var 5:e minut).
 */
export function ownTracksConfigLink(baseUrl: string, token: string, name: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (!SAFE_URL.test(base)) throw new Error("Ogiltig adress.");
  if (!isLocationToken(token)) throw new Error("Ogiltig nyckel.");
  const config = {
    _type: "configuration",
    mode: 3,
    url: `${base}/api/plats/v1/owntracks`,
    auth: true,
    username: "binderlab",
    password: token,
    deviceId: "telefon",
    tid: initials(name),
    monitoring: 2,
    locatorInterval: 120,
    locatorDisplacement: 100,
    // Android använder ett eget intervall i läget Flytta (annars var 10:e sekund).
    moveModeLocatorInterval: 120,
  };
  const inline = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
  return `owntracks:///config?inline=${encodeURIComponent(inline)}`;
}
