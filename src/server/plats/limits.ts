/**
 * Gränser för Genvägar ("Var är vi", POST /api/plats/v1/genvag), delade av alla
 * serverinstanser. Per adress räknas alla anrop; felaktiga nycklar räknas för sig.
 */

import "server-only";

import { createSharedRateLimiter } from "@/server/rate-limit-db";
import type { RateLimiter } from "@/server/rate-limit";

const MINUTE = 60_000;

export const shortcutLimiter: RateLimiter = createSharedRateLimiter({
  name: "plats-genvag",
  limit: 60,
  windowMs: MINUTE,
});

export const shortcutBadLimiter: RateLimiter = createSharedRateLimiter({
  name: "plats-genvag-bad",
  limit: 20,
  windowMs: 10 * MINUTE,
});
