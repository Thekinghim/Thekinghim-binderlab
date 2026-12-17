/**
 * Gränser för Binderlab Automat (/api/automat/v1/*): storlekar och anrop per minut.
 * Räknarna delas av alla serverinstanser (createSharedRateLimiter, i databasen).
 */

import "server-only";

import { createSharedRateLimiter } from "@/server/rate-limit-db";
import type { RateLimitEntry, RateLimiter } from "@/server/rate-limit";

/** Största kropp per anrop (byte). */
export const MAX_BODY = {
  pair: 4 * 1024,
  heartbeat: 8 * 1024,
  events: 256 * 1024,
  ack: 64 * 1024,
  // 50 svar à högst 32 KB result (B.3) ryms, med marginal för resten av fälten.
  commands: 2 * 1024 * 1024,
} as const;

/** Högst så här många händelser per anrop till /events. */
export const MAX_EVENTS_PER_BATCH = 200;
/** Tillåten skillnad mellan enhetens och serverns klocka för signaturen (ms). */
export const MAX_SKEW_MS = 300_000;
/** En nonce sparas så här länge efter anropets tidpunkt (ms). */
export const NONCE_TTL_MS = 600_000;
/** Händelsernas tid flyttas när enhetens klocka skiljer mer än så här (ms). */
export const EVENT_SKEW_SHIFT_MS = 120_000;
/** Engångskoden: försök med fel signatur innan koden bränns. */
export const MAX_PAIR_ATTEMPTS = 5;
/** En händelse som inte gått att projicera efter så här många försök parkeras. */
export const MAX_PROJECTION_ATTEMPTS = 5;

const MINUTE = 60_000;

export const LIMITS = {
  device: { limit: 120, windowMs: MINUTE },
  ip: { limit: 600, windowMs: MINUTE },
  badSignature: { limit: 20, windowMs: MINUTE },
  pair: { limit: 10, windowMs: 10 * MINUTE },
} as const;

export function deviceLimit(deviceId: string): RateLimitEntry {
  return { key: `device:${deviceId}`, ...LIMITS.device };
}

export function ipLimit(ip: string): RateLimitEntry {
  return { key: `ip:${ip}`, ...LIMITS.ip };
}

export function badSignatureLimit(ip: string): RateLimitEntry {
  return { key: `badsig:${ip}`, ...LIMITS.badSignature };
}

export function pairLimit(ip: string): RateLimitEntry {
  return { key: `pair:${ip}`, ...LIMITS.pair };
}

/** Den delade räknaren ("automat:" i private.rate_limit_buckets). */
export const automatLimiter: RateLimiter = createSharedRateLimiter({
  name: "automat",
  limit: LIMITS.device.limit,
  windowMs: LIMITS.device.windowMs,
});
