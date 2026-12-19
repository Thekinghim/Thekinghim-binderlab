/**
 * Genvägar (iPhone) för "Var är vi": nyckeln och det genvägen skickar. Rena funktioner,
 * testas i shortcut-model.test.ts. Genvägen skickar JSON {"nyckel", "lat", "lng"} med
 * POST till /api/plats/v1/genvag; talen kan komma som text med decimalkomma.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { LocationFix } from "./model";

const FORMAT = /^blg_[A-Za-z0-9_-]{43}$/;

export function hashShortcutKey(key: string): string {
  return createHash("sha256").update(`binderlab-genvag:${key}`).digest("hex");
}

export function generateShortcutKey(): { key: string; hash: string; prefix: string } {
  const key = "blg_" + randomBytes(32).toString("base64url");
  return { key, hash: hashShortcutKey(key), prefix: key.slice(0, 10) };
}

export function isShortcutKey(value: unknown): value is string {
  return typeof value === "string" && FORMAT.test(value.trim());
}

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Tal som tal eller text ("57,7012" eller "57.7012"), annars null. */
function coord(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^-?\d{1,3}(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Nyckeln och platsen ur det genvägen skickar, annars null. */
export function parseShortcutBody(
  body: unknown,
  now: Date,
): { key: string; fix: LocationFix } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (!isShortcutKey(b.nyckel)) return null;
  const lat = coord(b.lat);
  const lng = coord(b.lng);
  if (lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  if (lat === 0 && lng === 0) return null;
  return {
    key: (b.nyckel as string).trim(),
    fix: {
      latitude: lat,
      longitude: lng,
      accuracyM: null,
      headingDeg: null,
      speedKmh: null,
      recordedAt: now,
    },
  };
}
