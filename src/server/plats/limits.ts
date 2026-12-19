/**
 * Gränser för platsdelningen (POST /api/plats/v1/owntracks), delade av alla serverinstanser.
 * Per adress räknas alla anrop; felaktiga nycklar räknas för sig, med lägre gräns.
 */

import "server-only";

import { createSharedRateLimiter } from "@/server/rate-limit-db";
import type { RateLimiter } from "@/server/rate-limit";

const MINUTE = 60_000;

export const platsLimiter: RateLimiter = createSharedRateLimiter({
  name: "plats",
  limit: 60,
  windowMs: MINUTE,
});

export const platsBadTokenLimiter: RateLimiter = createSharedRateLimiter({
  name: "plats-bad",
  limit: 20,
  windowMs: 10 * MINUTE,
});
