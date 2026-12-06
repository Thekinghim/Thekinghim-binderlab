/**
 * Vndy utan databas: tolkningen av köpen (status, öre, tider), fördelningen på fack, klienten
 * mot låtsas-Vndy (bara 127.0.0.1) och beskedet efter en sändning.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  cleanVndyText,
  createVndyClient,
  parseMachines,
  parseSlots,
  parseTransactionPage,
  vndyTime,
  vndyWriteConfigFromEnv,
  VndyError,
} = await import("./client");
const { classifyVndyStatus, splitOre, vndyPaymentMethod, vndySaleUnits } = await import("./parse");
const NO_PARTIAL = { unitsDelivered: null, deliveredAny: null } as const;
const { planLaneTargets } = await import("./plan");
const { vndyPushEnabled } = await import("./push-flag");
const { vndyRetryDelayMs } = await import("./push");
const { startFakeVndy } = await import("./testing/fake-vndy");
const { summariseAwishPush } = await import("@/server/awish/push-status");

const TOKEN = `vndy_${"t".repeat(32)}`;

describe("status", () => {
  it("bara levererade köp blir order; okänt väntar", () => {
    expect(classifyVndyStatus("DISPENSED")).toBe("sale");
    expect(classifyVndyStatus("completed")).toBe("sale");
    expect(classifyVndyStatus("FREE_VEND_DISPENSED")).toBe("free");
    expect(classifyVndyStatus("PAY_PENDING")).toBe("wait");
    expect(classifyVndyStatus("NEEDS_REFUND")).toBe("wait");
    expect(classifyVndyStatus("REFUNDED")).toBe("refund");
    expect(classifyVndyStatus("CHARGE_VOIDED")).toBe("refund");
    expect(classifyVndyStatus("CANCELLED")).toBe("none");
    expect(classifyVndyStatus("NÅGOT_NYTT")).toBe("wait");
  });
});

describe("öre och pack", () => {
  it("splitOre: summan är alltid totalen", () => {
    expect(splitOre(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitOre(15800, [7900, 7900])).toEqual([7900, 7900]);
    expect(splitOre(5, [0, 0])).toEqual([3, 2]);
    expect(splitOre(0, [100])).toEqual([0]);
  });

  const at = (s: number) => new Date(s * 1000);

  it("en order per pack, rabatten fördelad efter priset efter kampanj", () => {
    const units = vndySaleUnits({
      tradeNo: "quote_1",
      status: "DISPENSED",
      paymentMethod: "terminal",
      createdAt: at(1_765_000_000),
      completedAt: at(1_765_000_020),
      totalOre: 20000,
      ...NO_PARTIAL,
      items: [
        {
          slotNo: 1,
          productId: "p1",
          name: "Vara A",
          category: null,
          priceOre: 12900,
          finalPriceOre: 12000,
          quantity: 1,
        },
        {
          slotNo: 2,
          productId: "p2",
          name: "Vara B",
          category: null,
          priceOre: 4900,
          finalPriceOre: 4000,
          quantity: 2,
        },
      ],
    });
    expect(units.map((u) => u.externalId)).toEqual(["quote_1:1:1", "quote_1:2:1", "quote_1:2:2"]);
    expect(units.map((u) => u.amountOre)).toEqual([12000, 4000, 4000]);
    expect(units.reduce((a, u) => a + u.amountOre, 0)).toBe(20000);
    // Tiden: när köpet avslutades.
    expect(units[0]!.orderedAt.toISOString()).toBe("2025-12-06T05:47:00.000Z");
  });

  it("gratis: 0 kr; återbetalt och avbrutet: inga order", () => {
    const base = {
      tradeNo: "q",
      paymentMethod: null,
      createdAt: at(1_765_000_000),
      completedAt: null,
      totalOre: 7900,
      ...NO_PARTIAL,
      items: [
        {
          slotNo: 1,
          productId: "p",
          name: "V",
          category: null,
          priceOre: 7900,
          finalPriceOre: 7900,
          quantity: 1,
        },
      ],
    };
    expect(
      vndySaleUnits({ ...base, status: "FREE_VEND_DISPENSED" }).map((u) => u.amountOre),
    ).toEqual([0]);
    expect(vndySaleUnits({ ...base, status: "REFUNDED" })).toEqual([]);
    expect(vndySaleUnits({ ...base, status: "CANCELLED" })).toEqual([]);
    expect(vndySaleUnits({ ...base, status: "PAID" })).toEqual([]);
    // Utan completedAt: createdAt.
    expect(vndySaleUnits({ ...base, status: "DISPENSED" })[0]!.orderedAt.getTime()).toBe(
      1_765_000_000_000,
    );
    expect(vndyPaymentMethod({ status: "FREE_VEND_DISPENSED", paymentMethod: "terminal" })).toMatch(
      /Gratis/,
    );
  });

  it("NEEDS_REFUND: den utlämnade delen blir order (unitsDelivered); okänt väntar", () => {
    const tx = {
      tradeNo: "q",
      status: "NEEDS_REFUND",
      paymentMethod: "terminal",
      createdAt: at(1_765_000_000),
      completedAt: null,
      totalOre: 15000,
      deliveredAny: true,
      items: [
        {
          slotNo: 1,
          productId: "p",
          name: "V",
          category: null,
          priceOre: 5000,
          finalPriceOre: 5000,
          quantity: 3,
        },
      ],
    };
    const units = vndySaleUnits({ ...tx, unitsDelivered: 2 });
    expect(units.map((u) => [u.externalId, u.amountOre])).toEqual([
      ["q:1:1", 5000],
      ["q:1:2", 5000],
    ]);
    expect(vndySaleUnits({ ...tx, unitsDelivered: 0 })).toEqual([]);
    expect(vndySaleUnits({ ...tx, unitsDelivered: null })).toEqual([]);
    // Fler än i köpet: högst alla pack.
    expect(vndySaleUnits({ ...tx, unitsDelivered: 9 })).toHaveLength(3);
    expect(vndyPaymentMethod({ status: "DISPENSED", paymentMethod: "simulated" })).toBe(
      "Testköp (Vndy)",
    );
  });

  it("tider i sekunder (UTC), också som text; ogiltigt blir null", () => {
    expect(vndyTime(1_700_000_000)?.toISOString()).toBe("2023-11-14T22:13:20.000Z");
    expect(vndyTime("1700000000")?.toISOString()).toBe("2023-11-14T22:13:20.000Z");
    expect(vndyTime(null)).toBeNull();
    expect(vndyTime("igår")).toBeNull();
  });
});

describe("tolkningen", () => {
  it("automaterna och köpen enligt Vndys svar", () => {
    const machines = parseMachines({
      machines: [
        {
          id: "vm_a",
          location: "Testkund AB",
          status: "online",
          connected: true,
          lastSeen: 1_700_000_000,
          vmNumber: "1001",
          isSimulated: false,
        },
      ],
    });
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({ id: "vm_a", connected: true, vmNumber: "1001" });
    const page = parseTransactionPage({
      machineId: "vm_a",
      nextBefore: "1700000000,quote_9",
      transactions: [
        {
          tradeNo: "quote_9",
          status: "DISPENSED",
          paymentMethod: "terminal",
          createdAt: 1_700_000_000,
          completedAt: 1_700_000_030,
          totalAmount: 7900,
          items: [
            { slotNo: 3, productId: "p", name: "Vara", price: 7900, finalPrice: 7900, quantity: 1 },
          ],
        },
      ],
    });
    expect(page.nextBefore).toBe("1700000000,quote_9");
    expect(page.transactions[0]).toMatchObject({ tradeNo: "quote_9", totalOre: 7900 });
  });

  it("fack utan antal räknas inte som 0; pack 0 är inget pack, saknat antal är ett", () => {
    const slots = parseSlots({
      slots: [
        { slotNo: 1, quantity: 4, productId: "p" },
        { slotNo: 2, quantity: null, productId: "p" },
        { slotNo: 3, productId: "p" },
        { slotNo: 4, quantity: 0, productId: "p" },
      ],
    });
    expect(slots.map((x) => [x.slotNo, x.quantity, x.quantityKnown])).toEqual([
      [1, 4, true],
      [2, 0, false],
      [3, 0, false],
      [4, 0, true],
    ]);
    const page = parseTransactionPage({
      transactions: [
        {
          tradeNo: "q",
          status: "NEEDS_REFUND",
          createdAt: 1_700_000_000,
          totalAmount: 0,
          unitsDelivered: 1,
          deliveredAny: true,
          items: [
            { slotNo: 1, productId: "p", price: 1, quantity: 0 },
            { slotNo: 2, productId: "p", price: 1 },
          ],
        },
      ],
    });
    expect(page.transactions[0]!.items.map((i) => i.quantity)).toEqual([0, 1]);
    expect(page.transactions[0]).toMatchObject({ unitsDelivered: 1, deliveredAny: true });
  });

  it("text från Vndy visas aldrig med något som liknar en token", () => {
    expect(cleanVndyText(`fel för ${TOKEN}`)).not.toContain(TOKEN);
    expect(cleanVndyText("x".repeat(60))).toBe("…");
  });

  it("skrivvägen kan ställas in, ogiltigt ger standard", () => {
    expect(vndyWriteConfigFromEnv({})).toEqual({
      method: "PUT",
      path: "/machines/{machineId}/slots/{slotNo}/stock",
      expectedField: "expectedQuantity",
    });
    expect(
      vndyWriteConfigFromEnv({
        VNDY_STOCK_WRITE_METHOD: "post",
        VNDY_STOCK_WRITE_PATH: "/machines/{machineId}/slots/{slotNo}/stock-count",
        VNDY_STOCK_EXPECTED_FIELD: "oldQuantity",
      }),
    ).toEqual({
      method: "POST",
      path: "/machines/{machineId}/slots/{slotNo}/stock-count",
      expectedField: "oldQuantity",
    });
    expect(vndyWriteConfigFromEnv({ VNDY_STOCK_WRITE_PATH: "https://annan.example/x" }).path).toBe(
      "/machines/{machineId}/slots/{slotNo}/stock",
    );
  });
});

describe("fördelning på fack", () => {
  it("ett fack får saldot", () => {
    expect(
      planLaneTargets([{ slotNo: 1, titleId: "t", quantity: 2 }], new Map([["t", 7]])),
    ).toEqual([{ slotNo: 1, titleId: "t", from: 2, to: 7 }]);
  });

  it("flera fack: ökning till det tommaste, minskning från det fullaste", () => {
    const lanes = [
      { slotNo: 1, titleId: "t", quantity: 1 },
      { slotNo: 2, titleId: "t", quantity: 4 },
      { slotNo: 3, titleId: "u", quantity: 2 },
      { slotNo: 4, titleId: null, quantity: 9 },
    ];
    expect(planLaneTargets(lanes, new Map([["t", 8]]))).toEqual([
      { slotNo: 1, titleId: "t", from: 1, to: 4 },
    ]);
    expect(planLaneTargets(lanes, new Map([["t", 3]]))).toEqual([
      { slotNo: 2, titleId: "t", from: 4, to: 2 },
    ]);
    // Titel utan känt saldo och fack utan titel rörs inte; samma antal ger inget.
    expect(planLaneTargets(lanes, new Map([["t", 5]]))).toEqual([]);
  });
});

describe("flaggan och nya försök", () => {
  it("VNDY_PUSH_ENABLED är AV som standard: bara exakt 'true' slår på", () => {
    expect(vndyPushEnabled({})).toBe(false);
    expect(vndyPushEnabled({ VNDY_PUSH_ENABLED: "true" })).toBe(true);
    expect(vndyPushEnabled({ VNDY_PUSH_ENABLED: " true " })).toBe(true);
    for (const off of ["", "false", "0", "1", "on", "yes", "TRUE", "True"]) {
      expect(vndyPushEnabled({ VNDY_PUSH_ENABLED: off }), off).toBe(false);
    }
  });

  it("väntetiden växer och stannar på en timme", () => {
    expect(vndyRetryDelayMs(1, "network")).toBe(5 * 60_000);
    expect(vndyRetryDelayMs(2, "server")).toBe(10 * 60_000);
    expect(vndyRetryDelayMs(9, "server")).toBe(60 * 60_000);
    expect(vndyRetryDelayMs(1, "not_supported")).toBe(60 * 60_000);
  });
});

describe("beskedet efter en sändning", () => {
  it("säger Vndy när plattformen är Vndy, Awish annars", () => {
    const ok = summariseAwishPush(
      {
        status: "done",
        platformName: "Vndy",
        machines: [{ machineId: "m1", status: "pushed", slotsUpdated: 2 }],
      } as never,
      ["m1"],
    );
    expect(ok?.message).toContain("Vndy");
    expect(ok?.message).not.toContain("Awish");
    const awish = summariseAwishPush(
      {
        status: "done",
        machines: [{ machineId: "m1", status: "pushed", slotsUpdated: 1 }],
      } as never,
      ["m1"],
    );
    expect(awish?.message).toContain("Awish");
  });
});

describe("klienten mot låtsas-Vndy", () => {
  type Fake = Awaited<ReturnType<typeof startFakeVndy>>;
  let fake: Fake;

  beforeAll(async () => {
    fake = await startFakeVndy(TOKEN);
    fake.machines.push({ id: "vm_test1", vmNumber: "1001" });
    fake.slots.set("vm_test1", [
      { slotNo: 1, quantity: 3, productId: "p1", name: "Vara A", price: 7900 },
      { slotNo: 2, quantity: 0, productId: "p2", name: "Vara B", price: 12900 },
    ]);
    const now = Math.floor(Date.now() / 1000);
    fake.transactions.set(
      "vm_test1",
      Array.from({ length: 5 }, (_, i) => ({
        tradeNo: `quote_${i}`,
        status: i === 0 ? "REFUNDED" : i === 1 ? "PAY_PENDING" : "DISPENSED",
        createdAt: now - 600 + i * 60,
        completedAt: now - 590 + i * 60,
        totalAmount: 7900,
        items: [{ slotNo: 1, productId: "p1", name: "Vara A", price: 7900 }],
      })),
    );
  });
  afterAll(async () => {
    await fake.close();
  });

  it("läser /me, automater och fack", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const me = await api.me();
    expect(me.clientName).toBe("Testkund AB");
    expect(me.scopes).toContain("slots:write:stock");
    expect((await api.machines()).map((m) => m.id)).toEqual(["vm_test1"]);
    const slots = await api.slots("vm_test1");
    expect(slots.map((s) => [s.slotNo, s.quantity, s.priceOre])).toEqual([
      [1, 3, 7900],
      [2, 0, 12900],
    ]);
  });

  it("köpen: alltid status=all, sidor med markören", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const first = await api.transactions("vm_test1", { since: 0, limit: 3 });
    expect(first.transactions).toHaveLength(3);
    expect(first.nextBefore).not.toBeNull();
    const second = await api.transactions("vm_test1", {
      since: 0,
      limit: 3,
      before: first.nextBefore,
    });
    expect(second.transactions).toHaveLength(2);
    expect(second.nextBefore).toBeNull();
    const all = [...first.transactions, ...second.transactions].map((t) => t.status);
    expect(all).toContain("REFUNDED");
    expect(all).toContain("PAY_PENDING");
    const call = fake.calls.filter((c) => c.path.endsWith("/transactions")).at(-1)!;
    expect(call.method).toBe("GET");
    expect(call.query.status).toBe("all");
  });

  it("fel token: 401 utan token i felet", async () => {
    const api = createVndyClient(`vndy_${"x".repeat(32)}`, { baseUrl: fake.baseUrl });
    const error = await api.machines().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VndyError);
    expect((error as InstanceType<typeof VndyError>).kind).toBe("auth");
    expect(String((error as Error).message)).not.toMatch(/vndy_x/);
    expect(JSON.stringify(error)).not.toMatch(/vndy_x/);
  });

  it("automat utanför token: not_found; 429: rate_limit", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const e1 = await api.slots("vm_annan").catch((e: unknown) => e);
    expect((e1 as InstanceType<typeof VndyError>).kind).toBe("not_found");
    fake.failWith = 429;
    const e2 = await api.machines().catch((e: unknown) => e);
    fake.failWith = null;
    expect((e2 as InstanceType<typeof VndyError>).kind).toBe("rate_limit");
  });

  it("skriver ett fack med det gamla antalet; 409 med det nya antalet", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    await api.setSlotStock("vm_test1", 2, { quantity: 5, expected: 0 });
    expect(fake.slots.get("vm_test1")!.find((s) => s.slotNo === 2)!.quantity).toBe(5);
    const put = fake.calls.at(-1)!;
    expect(put).toMatchObject({
      method: "PUT",
      path: "/api/v1/machines/vm_test1/slots/2/stock",
      body: { quantity: 5, expectedQuantity: 0 },
    });
    const stale = await api
      .setSlotStock("vm_test1", 2, { quantity: 6, expected: 0 })
      .catch((e: unknown) => e);
    expect((stale as InstanceType<typeof VndyError>).kind).toBe("conflict");
    expect((stale as InstanceType<typeof VndyError>).current).toBe(5);
  });

  it("saknad skrivväg (Express-404): not_supported", async () => {
    fake.writes = "missing";
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const e = await api
      .setSlotStock("vm_test1", 1, { quantity: 4, expected: 3 })
      .catch((x: unknown) => x);
    fake.writes = "ok";
    expect((e as InstanceType<typeof VndyError>).kind).toBe("not_supported");
    expect(fake.slots.get("vm_test1")!.find((s) => s.slotNo === 1)!.quantity).toBe(3);
  });
});
