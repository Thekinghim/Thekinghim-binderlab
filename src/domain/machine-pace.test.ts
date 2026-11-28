import { describe, expect, it } from "vitest";

import { machinePace } from "./machine-pace";

describe("machinePace", () => {
  it("normaliserar per vecka i automaten och drar av slutsålda dagar", () => {
    const rows = machinePace({
      today: "2026-11-28",
      slots: [
        // Gammal titel: 28 dagar, 8 sålda, slutsåld 7 dagar → 8 × 7 / 21 ≈ 2,7 per vecka.
        { machineId: "m", titleId: "gammal", since: "2026-11-01", onHand: 0 },
        // Ny titel: 2 dagar, 2 sålda → 7 per vecka.
        { machineId: "m", titleId: "ny", since: "2026-11-27", onHand: 6 },
      ],
      orders: [
        ...Array.from({ length: 8 }, () => ({
          machineId: "m",
          titleId: "gammal",
          businessDate: "2026-11-10",
          amountOre: 10_000,
        })),
        { machineId: "m", titleId: "ny", businessDate: "2026-11-27", amountOre: 12_000 },
        { machineId: "m", titleId: "ny", businessDate: "2026-11-28", amountOre: 12_000 },
        { machineId: "annan", titleId: "ny", businessDate: "2026-11-28", amountOre: 12_000 },
      ],
      events: [
        {
          machineId: "m",
          titleId: "gammal",
          businessDate: "2026-11-01",
          kind: "refill",
          quantity: 8,
          order: 1,
        },
        {
          machineId: "m",
          titleId: "gammal",
          businessDate: "2026-11-10",
          kind: "sale",
          quantity: -8,
          order: 2,
        },
        // Påfylld igen 18 nov: slutsåld 11–17 nov (7 dagar).
        {
          machineId: "m",
          titleId: "gammal",
          businessDate: "2026-11-18",
          kind: "count",
          quantity: 4,
          order: 3,
        },
        {
          machineId: "m",
          titleId: "ny",
          businessDate: "2026-11-27",
          kind: "refill",
          quantity: 8,
          order: 4,
        },
      ],
    });
    expect(rows.map((r) => r.titleId)).toEqual(["gammal", "ny"]);
    expect(rows[0]).toMatchObject({
      calendarDays: 28,
      soldOutDays: 7,
      days: 21,
      units: 8,
      perWeekTenths: 27,
    });
    expect(rows[1]).toMatchObject({
      days: 2,
      units: 2,
      perWeekTenths: 70,
      revenuePerWeekOre: 84_000,
    });
  });

  it("räknar bara fönstret när windowDays är satt", () => {
    const [row] = machinePace({
      today: "2026-11-28",
      windowDays: 14,
      slots: [{ machineId: "m", titleId: "t", since: "2026-10-01", onHand: 3 }],
      orders: [
        { machineId: "m", titleId: "t", businessDate: "2026-11-01", amountOre: 1 },
        { machineId: "m", titleId: "t", businessDate: "2026-11-20", amountOre: 1 },
      ],
      events: [],
    });
    expect(row).toMatchObject({ from: "2026-11-15", calendarDays: 14, units: 1, perWeekTenths: 5 });
  });
});
