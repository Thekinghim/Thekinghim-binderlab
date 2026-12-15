/**
 * Den dagliga kontrollens tidsgränser: en körning ska alltid hinna spara sin rad innan
 * funktionen dödas, också när varje kontroll hänger och poolen är full av frågor som
 * aldrig får svar (förra resultatet ges upp, raden sparas på en egen anslutning).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  CHECK_TIMEOUT_MS,
  MANUAL_CHECK_TIMEOUT_MS,
  MANUAL_RUN_TIMEOUT_MS,
  PREVIOUS_TIMEOUT_MS,
  RUN_TIMEOUT_MS,
  SAVE_OWN_TIMEOUT_MS,
  SAVE_POOL_TIMEOUT_MS,
} = await import("./run");

const CHECKS = 7;
const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

function maxDurationMs(file: string): number {
  const m = /export const maxDuration = (\d+);/.exec(readFileSync(root(file), "utf8"));
  if (!m) throw new Error(`maxDuration saknas i ${file}`);
  return Number(m[1]) * 1000;
}

/** Det som får ta tid efter kontrollerna: förra resultatet och raden (pool, sedan egen). */
const AFTER_CHECKS_MS = PREVIOUS_TIMEOUT_MS + SAVE_POOL_TIMEOUT_MS + SAVE_OWN_TIMEOUT_MS;

describe("kontrollens tidsgränser", () => {
  it("Kör kontrollen nu: sju kontroller som hänger, och raden sparas, inom sidans maxDuration", () => {
    const page = maxDurationMs("src/app/(app)/installningar/kontroll/page.tsx");
    expect(CHECKS * MANUAL_CHECK_TIMEOUT_MS).toBeLessThan(MANUAL_RUN_TIMEOUT_MS);
    // Minst 5 s kvar till behörighet, spärren och organisationen före kontrollerna.
    expect(MANUAL_RUN_TIMEOUT_MS + AFTER_CHECKS_MS).toBeLessThanOrEqual(page - 5_000);
  });

  it("schemalagd: sju kontroller ryms i körningen, och raden sparas inom routens maxDuration", () => {
    const route = maxDurationMs("src/app/api/cron/kontroll/route.ts");
    expect(CHECKS * CHECK_TIMEOUT_MS).toBeLessThan(RUN_TIMEOUT_MS);
    expect(RUN_TIMEOUT_MS + AFTER_CHECKS_MS).toBeLessThan(route);
  });
});
