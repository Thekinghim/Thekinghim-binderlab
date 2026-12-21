/**
 * Försäljningsrapporten från Vndy (klienten och låtsas-Vndy). Testerna anropar aldrig
 * riktiga Vndy.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { VndyError, createVndyClient, parseSalesReport } from "./client";
import { startFakeVndy, type FakeVndy } from "./testing/fake-vndy";

const TOKEN = "vndy_test_token_rapport";
let fake: FakeVndy;

beforeAll(async () => {
  fake = await startFakeVndy(TOKEN);
  fake.machines.push({ id: "vm_a" }, { id: "vm_b" });
  // 11 dec. 2026 kl. 12 i Stockholm: ett levererat köp, ett där ett av två pack kom ut och
  // ett som drogs tillbaka.
  const at = Date.UTC(2026, 11, 11, 11, 0, 0) / 1000;
  const item = { slotNo: 1, productId: "p_a", name: "Vara A", price: 10_000 };
  fake.transactions.set("vm_a", [
    { tradeNo: "q1", status: "DISPENSED", createdAt: at, totalAmount: 10_000, items: [item] },
    {
      tradeNo: "q2",
      status: "NEEDS_REFUND",
      createdAt: at + 60,
      totalAmount: 20_000,
      items: [{ ...item, quantity: 2 }],
      unitsDelivered: 1,
    },
    { tradeNo: "q3", status: "CANCELLED", createdAt: at + 120, totalAmount: 5_000, items: [item] },
  ]);
  fake.transactions.set("vm_b", [
    { tradeNo: "q9", status: "DISPENSED", createdAt: at, totalAmount: 99_900, items: [item] },
  ]);
});

afterAll(async () => {
  await fake.close();
});

describe("försäljningsrapporten", () => {
  it("klienten frågar med machineIds och får dagarna för automaten", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const r = await api.salesReport("vm_a", { from: "2026-12-10", to: "2026-12-12" });
    expect(r.machineIds).toEqual(["vm_a"]);
    expect(r.days.map((d) => d.day)).toEqual(["2026-12-10", "2026-12-11", "2026-12-12"]);
    expect(r.days[1]).toEqual({
      day: "2026-12-11",
      sales: 2,
      deliveredOre: 20_000,
      owedOre: 10_000,
      voidedOre: 5_000,
      units: 2,
    });
    expect(r.days[0]!.deliveredOre).toBe(0);
    const call = fake.calls.at(-1)!;
    expect(call.method).toBe("GET");
    expect(call.path).toBe("/api/v1/reports/sales");
    expect(call.query).toEqual({ from: "2026-12-10", to: "2026-12-12", machineIds: "vm_a" });
  });

  it("felaktig period eller automat skickas aldrig", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const before = fake.calls.length;
    await expect(api.salesReport("vm_a", { from: "2026-12-12", to: "2026-12-10" })).rejects.toThrow(
      VndyError,
    );
    await expect(api.salesReport("../x", { from: "2026-12-10", to: "2026-12-12" })).rejects.toThrow(
      VndyError,
    );
    expect(fake.calls.length).toBe(before);
  });

  it("svaret läses med zod: fel form kastar, okända fält och dubbla dagar tål", () => {
    expect(() => parseSalesReport({ byDay: [{ period: "2026-12-11" }] })).toThrow(VndyError);
    expect(() => parseSalesReport({ byDay: [{ period: "11/12", deliveredOre: 1 }] })).toThrow(
      VndyError,
    );
    expect(() => parseSalesReport({ byDay: [{ period: "2026-12-11", deliveredOre: -1 }] })).toThrow(
      VndyError,
    );
    expect(() => parseSalesReport(null)).toThrow(VndyError);
    // Utan belopp är nollorna inte belopp: sparas aldrig som levererat 0.
    expect(() =>
      parseSalesReport({
        includesAmounts: false,
        byDay: [{ period: "2026-12-11", deliveredOre: 0 }],
      }),
    ).toThrow(VndyError);
    const r = parseSalesReport({
      frame: { machines: [{ id: "vm_a", location: "x" }], timezone: "Europe/Stockholm" },
      includesAmounts: true,
      byDay: [
        { period: "2026-12-12", deliveredOre: 5, periodStart: "x" },
        { period: "2026-12-11", deliveredOre: 1, owedOre: 2, voidedOre: 3, sales: 1, units: 1 },
        { period: "2026-12-11", deliveredOre: 7 },
      ],
    });
    expect(r.machineIds).toEqual(["vm_a"]);
    expect(r.days).toEqual([
      { day: "2026-12-11", sales: 0, deliveredOre: 7, owedOre: 0, voidedOre: 0, units: 0 },
      { day: "2026-12-12", sales: 0, deliveredOre: 5, owedOre: 0, voidedOre: 0, units: 0 },
    ]);
  });
});
