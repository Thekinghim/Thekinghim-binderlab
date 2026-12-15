import { describe, expect, it } from "vitest";

import {
  AWISH_CRON_DEADLINE_MS,
  AWISH_CRON_MARGIN_MS,
  AWISH_MIN_BUDGET_MS,
  WATCH_RESERVE_MS,
} from "./budget";

describe("tiden i Awish-cronen", () => {
  it("slutar i god tid före maxDuration (kallstart och pågående anrop ryms)", () => {
    expect(AWISH_CRON_DEADLINE_MS + AWISH_CRON_MARGIN_MS).toBe(60_000);
    expect(AWISH_CRON_MARGIN_MS).toBeGreaterThanOrEqual(15_000);
  });

  it("Awish-synken och vakten får fortfarande sin tid inom gränsen", () => {
    expect(WATCH_RESERVE_MS + AWISH_MIN_BUDGET_MS).toBeLessThan(AWISH_CRON_DEADLINE_MS);
  });
});
