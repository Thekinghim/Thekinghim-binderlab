import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createLynxClient, LynxError, lynxSalesToNayax, lynxTime } from "./lynx";
import { startFakeLynx, type FakeLynx } from "./testing/fake-lynx";

const TOKEN = "test-token-lynx-0123456789";

let fake: FakeLynx;

beforeAll(async () => {
  fake = await startFakeLynx(TOKEN);
  for (let i = 0; i < 130; i++) {
    fake.machines.push({ MachineID: 942000 + i, MachineName: `Maskin ${i}` });
  }
  fake.sales.set(942001, [
    {
      TransactionID: 5001,
      MachineID: 942001,
      MachineName: "Maskin 1",
      SettlementValue: 79,
      CurrencyCode: "SEK",
      ProductName: "Surging Sparks(0,A1)",
      CardBrand: "Visa",
      AuthorizationDateTimeGMT: "2026-12-04T14:34:05",
    },
    {
      TransactionID: 5002,
      MachineID: 942001,
      SettlementValue: 0,
      CurrencyCode: "SEK",
      AuthorizationDateTimeGMT: "2026-12-04T14:35:05",
    },
  ]);
});

afterAll(async () => {
  await fake.close();
});

describe("Lynx-klienten mot låtsas-Nayax", () => {
  it("automaterna, alla sidor (ResultsLimit/ResultsOffset)", async () => {
    const api = createLynxClient(TOKEN, { baseUrl: fake.baseUrl });
    const machines = await api.machines();
    expect(machines).toHaveLength(130);
    expect(machines[1]).toMatchObject({ machineId: "942001", name: "Maskin 1" });
    expect(fake.calls.filter((c) => c === "/operational/v1/machines")).toHaveLength(2);
  });

  it("senaste köpen → köp i SEK med tiden i UTC; 0 kr räknas inte", async () => {
    const api = createLynxClient(TOKEN, { baseUrl: fake.baseUrl });
    const sales = lynxSalesToNayax(await api.lastSales("942001"));
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      transactionId: "5001",
      amountOre: 7900,
      product: "Surging Sparks",
      kind: "sale",
    });
    expect(sales[0]!.paidAt.toISOString()).toBe("2026-12-04T14:34:05.000Z");
  });

  it("fel token: 401 med ett svenskt meddelande utan token", async () => {
    const api = createLynxClient("fel-token", { baseUrl: fake.baseUrl });
    const error = await api.machines().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LynxError);
    expect((error as LynxError).kind).toBe("auth");
    expect((error as LynxError).message).toMatch(/Lynx/);
    expect((error as LynxError).message).not.toContain("fel-token");
  });

  it("429 och 500", async () => {
    const api = createLynxClient(TOKEN, { baseUrl: fake.baseUrl });
    fake.failWith = 429;
    await expect(api.machines()).rejects.toMatchObject({ kind: "rate_limit" });
    fake.failWith = 503;
    await expect(api.machines()).rejects.toMatchObject({ kind: "server" });
    fake.failWith = null;
  });

  it("ogiltigt automat-id anropar inget", async () => {
    const api = createLynxClient(TOKEN, { baseUrl: fake.baseUrl });
    const before = fake.calls.length;
    expect(await api.lastSales("../x")).toEqual([]);
    expect(fake.calls.length).toBe(before);
  });

  it("GMT-tid utan tidszon räknas som UTC", () => {
    expect(lynxTime("2026-12-04T14:00:00")?.toISOString()).toBe("2026-12-04T14:00:00.000Z");
    expect(lynxTime("2026-12-04T14:00:00Z")?.toISOString()).toBe("2026-12-04T14:00:00.000Z");
    expect(lynxTime("")).toBeNull();
  });
});
