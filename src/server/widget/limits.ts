/**
 * Gränser för widgeten (GET /api/widget/v1/idag), delade av alla serverinstanser.
 * Per adress räknas alla anrop; felaktiga nycklar räknas för sig, med lägre gräns.
 */

import "server-only";

import { createSharedRateLimiter } from "@/server/rate-limit-db";
import type { RateLimiter } from "@/server/rate-limit";

const MINUTE = 60_000;

export const widgetLimiter: RateLimiter = createSharedRateLimiter({
  name: "widget",
  limit: 60,
  windowMs: MINUTE,
});

export const widgetBadTokenLimiter: RateLimiter = createSharedRateLimiter({
  name: "widget-bad",
  limit: 20,
  windowMs: 10 * MINUTE,
});
