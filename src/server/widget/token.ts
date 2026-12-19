/**
 * Widgetnycklar (docs/widget-iphone.md): `blw_` och 43 tecken base64url (32 slumpbyten).
 * Bara sha256 sparas (private.widget_tokens). Rena funktioner, testas i token.test.ts.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const WIDGET_TOKEN_PREFIX = "blw_";
const FORMAT = /^blw_[A-Za-z0-9_-]{43}$/;
const MAX_HEADER = 200;

export interface NewWidgetToken {
  /** Visas en gång för ägaren, sparas aldrig. */
  readonly token: string;
  readonly hash: string;
  /** De första tecknen, så att nyckeln känns igen i listan. */
  readonly prefix: string;
}

export function hashWidgetToken(token: string): string {
  return createHash("sha256").update(`binderlab-widget:${token}`).digest("hex");
}

export function generateWidgetToken(): NewWidgetToken {
  const token = WIDGET_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashWidgetToken(token), prefix: token.slice(0, 10) };
}

export function isWidgetToken(value: string): boolean {
  return FORMAT.test(value);
}

/** Nyckeln ur Authorization-huvudet ("Bearer blw_…"), annars null. Aldrig ur adressen. */
export function bearerWidgetToken(header: string | null): string | null {
  if (!header || header.length > MAX_HEADER) return null;
  const m = /^Bearer[ ]+(\S+)[ ]*$/.exec(header);
  if (!m) return null;
  const token = m[1]!;
  return isWidgetToken(token) ? token : null;
}

/** Jämför två hashar på konstant tid. */
export function sameWidgetHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}
