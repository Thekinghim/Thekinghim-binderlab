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
  validVndyQuantity,
  VndyError,
} = await import("./client");
const { classifyVndyStatus, splitOre, vndyDeliveredPart, vndyPaymentMethod, vndySaleUnits } =
  await import("./parse");
const NO_PARTIAL = { unitsDelivered: null, deliveredAny: null, owedOre: null } as const;
const { planLaneTargets, planVndyWrites, vndyTitleTarget } = await import("./plan");
const { vndyPushEnabled } = await import("./push-flag");
const { vndyRetryDelayMs, vndyWriteKey } = await import("./push");
const { startFakeVndy } = await import("./testing/fake-vndy");
const { summariseAwishPush } = await import("@/server/awish/push-status");

const TOKEN = `vndy_${"t".repeat(32)}`;

describe("status", () => {
  it("levererade köp blir order; NEEDS_REFUND och okänt väntar", () => {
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

  it("riktiga Vndy: finalPrice är radens summa, beloppet följer styckpriset", () => {
    // Som i produktionen: 3 + 4 pack, finalPrice = pris × antal, totalAmount = summan.
    const units = vndySaleUnits({
      tradeNo: "q",
      status: "DISPENSED",
      paymentMethod: "terminal",
      createdAt: at(1_765_000_000),
      completedAt: null,
      totalOre: 25000,
      ...NO_PARTIAL,
      items: [
        {
          slotNo: 29,
          productId: "a",
          name: "A",
          category: null,
          priceOre: 5000,
          finalPriceOre: 15000,
          quantity: 3,
        },
        {
          slotNo: 30,
          productId: "b",
          name: "B",
          category: null,
          priceOre: 2500,
          finalPriceOre: 10000,
          quantity: 4,
        },
      ],
    });
    expect(units.map((u) => u.amountOre)).toEqual([5000, 5000, 5000, 2500, 2500, 2500, 2500]);
  });

  describe("NEEDS_REFUND: bara de utlämnade packen blir order", () => {
    // Som köpet i produktionen: 2 × 199 kr och 2 × 125 kr, 648 kr, ett pack kom inte ut.
    const tx = {
      tradeNo: "q",
      status: "NEEDS_REFUND",
      paymentMethod: "terminal",
      createdAt: at(1_765_000_000),
      completedAt: null,
      totalOre: 64800,
      ...NO_PARTIAL,
      items: [
        {
          slotNo: 16,
          productId: "a",
          name: "A",
          category: null,
          priceOre: 19900,
          finalPriceOre: 39800,
          quantity: 2,
        },
        {
          slotNo: 17,
          productId: "b",
          name: "B",
          category: null,
          priceOre: 12500,
          finalPriceOre: 25000,
          quantity: 2,
        },
      ],
    };
    const rows = (t: Parameters<typeof vndySaleUnits>[0]) =>
      vndySaleUnits(t).map((u) => [u.externalId, u.amountOre]);

    it("unitsDelivered: de första packen, beloppet efter styckpriset", () => {
      expect(rows({ ...tx, unitsDelivered: 3 })).toEqual([
        ["q:1:1", 19900],
        ["q:1:2", 19900],
        ["q:2:1", 12500],
      ]);
      expect(rows({ ...tx, unitsDelivered: 0 })).toEqual([]);
      // Fler än i köpet: högst alla pack.
      expect(rows({ ...tx, unitsDelivered: 9 })).toHaveLength(4);
    });

    it("okänt antal: inga order (väntar på slutstatus)", () => {
      expect(vndyDeliveredPart(tx)).toBeNull();
      expect(rows(tx)).toEqual([]);
      expect(rows({ ...tx, deliveredAny: true })).toEqual([]);
    });

    it("deliveredAny = false: inget pack kom ut", () => {
      expect(vndyDeliveredPart({ ...tx, deliveredAny: false })).toBe(0);
      expect(rows({ ...tx, deliveredAny: false })).toEqual([]);
    });

    it("owedNow: antalet räknas fram bara när exakt ett antal stämmer", () => {
      // 125 kr kvar att betala tillbaka: de tre första packen kom ut.
      expect(vndyDeliveredPart({ ...tx, owedOre: 12500, deliveredAny: true })).toBe(3);
      expect(rows({ ...tx, owedOre: 12500 })).toHaveLength(3);
      // 250 kr: två pack kom ut.
      expect(vndyDeliveredPart({ ...tx, owedOre: 25000 })).toBe(2);
      // Hela beloppet: inget kom ut (men inte om Vndy säger att något kom ut).
      expect(vndyDeliveredPart({ ...tx, owedOre: 64800 })).toBe(0);
      expect(vndyDeliveredPart({ ...tx, owedOre: 64800, deliveredAny: true })).toBeNull();
      // Stämmer inte med något antal: okänt.
      expect(vndyDeliveredPart({ ...tx, owedOre: 19900 })).toBeNull();
      expect(vndyDeliveredPart({ ...tx, owedOre: 0 })).toBeNull();
      // Två antal stämmer (ett gratis pack före de två sista): okänt.
      const withFree = {
        ...tx,
        items: [
          tx.items[0]!,
          {
            slotNo: 18,
            productId: "c",
            name: "C",
            category: null,
            priceOre: 0,
            finalPriceOre: 0,
            quantity: 1,
          },
          tx.items[1]!,
        ],
      };
      expect(vndyDeliveredPart({ ...withFree, owedOre: 25000 })).toBeNull();
      expect(vndyDeliveredPart({ ...withFree, owedOre: 12500 })).toBe(4);
      // unitsDelivered går före beloppet.
      expect(vndyDeliveredPart({ ...tx, unitsDelivered: 1, owedOre: 12500 })).toBe(1);
    });

    it("slutstatus: levererat ger alla pack, återbetalt inga", () => {
      expect(rows({ ...tx, status: "DISPENSED" })).toHaveLength(4);
      expect(rows({ ...tx, status: "REFUNDED", unitsDelivered: 3 })).toEqual([]);
      expect(vndyDeliveredPart({ ...tx, status: "DISPENSED", unitsDelivered: 3 })).toBeNull();
    });
  });

  it("testköp visas som testköp", () => {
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
          owedNow: 1,
          items: [
            { slotNo: 1, productId: "p", price: 1, quantity: 0 },
            { slotNo: 2, productId: "p", price: 1 },
          ],
        },
      ],
    });
    expect(page.transactions[0]!.items.map((i) => i.quantity)).toEqual([0, 1]);
    expect(page.transactions[0]).toMatchObject({
      unitsDelivered: 1,
      deliveredAny: true,
      owedOre: 1,
    });
  });

  it("text från Vndy visas aldrig med något som liknar en token", () => {
    expect(cleanVndyText(`fel för ${TOKEN}`)).not.toContain(TOKEN);
    expect(cleanVndyText("x".repeat(60))).toBe("…");
  });

  it("antal till Vndy: heltal 0–999", () => {
    for (const ok of [0, 1, 999]) expect(validVndyQuantity(ok), String(ok)).toBe(true);
    for (const bad of [-1, 1000, 1.5, Number.NaN, "3"]) {
      expect(validVndyQuantity(bad), String(bad)).toBe(false);
    }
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

describe("målet i Vndy (bara ändringar i appen, aldrig två gånger)", () => {
  const refill = (delta: number) => ({ delta, counted: false });

  it("påfyllning: Vndys antal nu + påfyllningen", () => {
    expect(vndyTitleTarget({ current: 5, level: 8, change: refill(3), applied: 0 })).toBe(8);
  });

  it("ett köp som inte lästs in än står kvar (Vndy redan lägre)", () => {
    // Saldot 8 (köpet saknas), Vndy 4 efter köpet: 4 + 3 = 7.
    expect(vndyTitleTarget({ current: 4, level: 8, change: refill(3), applied: 0 })).toBe(7);
  });

  it("en påfyllning som redan finns i Vndy läggs inte till igen", () => {
    // Samtidig sändning eller ifylld i Vndy: Vndy 8 = saldot. Aldrig 11.
    expect(vndyTitleTarget({ current: 8, level: 8, change: refill(3), applied: 0 })).toBe(8);
    // Redan skrivet i en tidigare sändning (applied): ingen ny skrivning.
    expect(vndyTitleTarget({ current: 8, level: 9, change: refill(3), applied: 3 })).toBe(8);
  });

  it("aldrig åt andra hållet: en påfyllning sänker aldrig Vndy, svinn höjer aldrig", () => {
    expect(vndyTitleTarget({ current: 12, level: 8, change: refill(3), applied: 0 })).toBe(12);
    expect(vndyTitleTarget({ current: 3, level: 6, change: refill(-2), applied: 0 })).toBe(3);
    // Ångra efter en skickad påfyllning: Vndy 8 → 5.
    expect(vndyTitleTarget({ current: 8, level: 5, change: refill(-3), applied: 0 })).toBe(5);
  });

  it("inventering: det räknade antalet (saldot)", () => {
    expect(
      vndyTitleTarget({ current: 9, level: 6, change: { delta: 0, counted: true }, applied: 0 }),
    ).toBe(6);
    expect(
      vndyTitleTarget({ current: 2, level: 6, change: { delta: 0, counted: true }, applied: 0 }),
    ).toBe(6);
  });

  it("planen: bara ändrade titlar skrivs, och en titel över 999 skickas inte alls", () => {
    const lanes = [
      { slotNo: 1, titleId: "a", quantity: 2 },
      { slotNo: 2, titleId: "b", quantity: 4 },
      { slotNo: 3, titleId: "c", quantity: 990 },
    ];
    const plan = planVndyWrites({
      lanes,
      // b skiljer sig från Vndy men ändrades inte i appen: rörs inte.
      levels: new Map([
        ["a", 5],
        ["b", 9],
        ["c", 1200],
      ]),
      changes: new Map([
        ["a", refill(3)],
        ["c", refill(210)],
      ]),
      applied: new Map(),
      maxQuantity: 999,
    });
    expect(plan.writes).toEqual([{ slotNo: 1, titleId: "a", from: 2, to: 5 }]);
    expect(plan.overMax).toEqual(["c"]);
  });

  it("nyckeln: samma försök samma nyckel, nytt försök ny, alltid Vndys format", () => {
    const id = "0b9c7a1e-1d2f-4c3b-9a8e-7f6d5c4b3a21";
    const w = { slotNo: 4, titleId: "a", from: 2, to: 9 };
    const k = vndyWriteKey(id, w, 0);
    expect(k).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(vndyWriteKey(id, w, 0)).toBe(k);
    expect(vndyWriteKey(id, w, 1)).not.toBe(k);
    expect(vndyWriteKey(id, { ...w, from: 1 }, 0)).not.toBe(k);
    expect(vndyWriteKey("1b9c7a1e-1d2f-4c3b-9a8e-7f6d5c4b3a21", w, 0)).not.toBe(k);
  });
});

describe("flaggan och nya försök", () => {
  it("VNDY_PUSH_ENABLED är PÅ som standard: bara ett uttryckligt nej stänger av", () => {
    expect(vndyPushEnabled({})).toBe(true);
    for (const on of ["true", " true ", "1", "on", "yes", "ja", ""]) {
      expect(vndyPushEnabled({ VNDY_PUSH_ENABLED: on }), on).toBe(true);
    }
    for (const off of ["false", "FALSE", " 0 ", "off", "Off", "no", "nej", "NEJ"]) {
      expect(vndyPushEnabled({ VNDY_PUSH_ENABLED: off }), off).toBe(false);
    }
  });

  it("väntetiden växer och stannar på en timme", () => {
    expect(vndyRetryDelayMs(1, "network")).toBe(5 * 60_000);
    expect(vndyRetryDelayMs(2, "server")).toBe(10 * 60_000);
    expect(vndyRetryDelayMs(9, "server")).toBe(60 * 60_000);
    expect(vndyRetryDelayMs(1, "not_supported")).toBe(60 * 60_000);
    // Vndy nekade anropet (400): samma anrop skickas aldrig om, en ny plan om en timme.
    expect(vndyRetryDelayMs(1, "rejected")).toBe(60 * 60_000);
    // Sparat, inte skickat än: cron tar det om två minuter.
    expect(vndyRetryDelayMs(1, "pending")).toBe(2 * 60_000);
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

  const qty = (slotNo: number) =>
    fake.slots.get("vm_test1")!.find((s) => s.slotNo === slotNo)!.quantity;

  it("skriver ett fack med det gamla antalet och en nyckel; 409 quantity_changed", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const out = await api.setSlotStock("vm_test1", 2, {
      quantity: 5,
      expected: 0,
      idempotencyKey: "bl_test_skriv_1",
    });
    expect(out).toEqual({ quantity: 5, previousQuantity: 0, state: "stored" });
    expect(qty(2)).toBe(5);
    const put = fake.calls.at(-1)!;
    expect(put).toMatchObject({
      method: "PUT",
      path: "/api/v1/machines/vm_test1/slots/2/stock",
      body: { quantity: 5, expectedQuantity: 0 },
      idempotencyKey: "bl_test_skriv_1",
    });
    const stale = await api
      .setSlotStock("vm_test1", 2, { quantity: 6, expected: 0, idempotencyKey: "bl_test_skriv_2" })
      .catch((e: unknown) => e);
    expect((stale as InstanceType<typeof VndyError>).kind).toBe("conflict");
    expect((stale as InstanceType<typeof VndyError>).code).toBe("quantity_changed");
    expect((stale as InstanceType<typeof VndyError>).current).toBe(5);
    expect(qty(2)).toBe(5);
  });

  it("samma nyckel igen: samma svar, ingen andra skrivning", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const input = { quantity: 7, expected: 5, idempotencyKey: "bl_test_upprepa" };
    const applied = fake.appliedWrites;
    const first = await api.setSlotStock("vm_test1", 2, input);
    const again = await api.setSlotStock("vm_test1", 2, input);
    expect(again).toEqual(first);
    expect(fake.appliedWrites).toBe(applied + 1);
    expect(qty(2)).toBe(7);
  });

  it("timeout: samma nyckel igen ger svaret från skrivningen som gick fram", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl, timeoutMs: 2_000 });
    const input = { quantity: 9, expected: 7, idempotencyKey: "bl_test_timeout" };
    fake.dropNextWriteResponse = true;
    const lost = await api.setSlotStock("vm_test1", 2, input).catch((e: unknown) => e);
    expect((lost as InstanceType<typeof VndyError>).kind).toBe("network");
    expect(qty(2)).toBe(9);
    // Utan nyckeln hade det gamla antalet (7) gett 409; med den svarar Vndy samma sak igen.
    const replay = await api.setSlotStock("vm_test1", 2, input);
    expect(replay).toEqual({ quantity: 9, previousQuantity: 7, state: "stored" });
    expect(qty(2)).toBe(9);
  });

  it("ett felaktigt antal eller en felaktig nyckel skickas aldrig", async () => {
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const calls = fake.calls.length;
    for (const quantity of [-1, 1000, 2.5]) {
      const e = await api
        .setSlotStock("vm_test1", 1, { quantity, expected: 3, idempotencyKey: "bl_test_fel_1" })
        .catch((x: unknown) => x);
      expect((e as InstanceType<typeof VndyError>).kind, String(quantity)).toBe("rejected");
    }
    const short = await api
      .setSlotStock("vm_test1", 1, { quantity: 4, expected: 3, idempotencyKey: "kort" })
      .catch((x: unknown) => x);
    expect((short as InstanceType<typeof VndyError>).kind).toBe("rejected");
    expect(fake.calls.length).toBe(calls);
    expect(qty(1)).toBe(3);
  });

  it("låtsas-Vndy kräver nyckeln och ett giltigt antal (400), som riktiga Vndy", async () => {
    const put = (headers: Record<string, string>, body: unknown) =>
      fetch(`${fake.baseUrl}/machines/vm_test1/slots/1/stock`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const noKey = await put({}, { quantity: 4, expectedQuantity: 3 });
    expect(noKey.status).toBe(400);
    expect(await noKey.json()).toMatchObject({ error: "idempotency_key_required" });
    const tooMany = await put(
      { "idempotency-key": "bl_test_400_a" },
      { quantity: 1000, expectedQuantity: 3 },
    );
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ error: "invalid_quantity" });
    expect(qty(1)).toBe(3);
    // Klienten gör 400-svaren till "rejected" (skickas inte om).
    const api = createVndyClient(TOKEN, {
      baseUrl: fake.baseUrl,
      fetch: ((url: URL, init: RequestInit) =>
        fetch(url, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), "idempotency-key": "x" },
        })) as typeof fetch,
    });
    const e = await api
      .setSlotStock("vm_test1", 1, { quantity: 4, expected: 3, idempotencyKey: "bl_test_400_b" })
      .catch((x: unknown) => x);
    expect((e as InstanceType<typeof VndyError>).kind).toBe("rejected");
    expect((e as InstanceType<typeof VndyError>).code).toBe("idempotency_key_required");
  });

  it("skrivgränsen: klienten slutar innan Vndys gräns, och 429 ger väntetiden", async () => {
    let t = 1_000_000;
    const api = createVndyClient(TOKEN, {
      baseUrl: fake.baseUrl,
      writeLimit: { max: 2, windowMs: 60_000 },
      now: () => t,
    });
    const calls = fake.calls.length;
    await api.setSlotStock("vm_test1", 1, {
      quantity: 4,
      expected: 3,
      idempotencyKey: "bl_test_grans_1",
    });
    await api.setSlotStock("vm_test1", 1, {
      quantity: 3,
      expected: 4,
      idempotencyKey: "bl_test_grans_2",
    });
    const third = await api
      .setSlotStock("vm_test1", 1, { quantity: 4, expected: 3, idempotencyKey: "bl_test_grans_3" })
      .catch((x: unknown) => x);
    expect((third as InstanceType<typeof VndyError>).kind).toBe("rate_limit");
    expect((third as InstanceType<typeof VndyError>).retryAfterMs).toBeGreaterThan(0);
    expect(fake.calls.length).toBe(calls + 2);
    // En minut senare går det igen.
    t += 60_001;
    await api.setSlotStock("vm_test1", 1, {
      quantity: 4,
      expected: 3,
      idempotencyKey: "bl_test_grans_3",
    });

    // Vndys egen gräns (30 per 60 s): 429 med väntetiden, och klienten väntar sedan själv.
    const limit = fake.writeLimit;
    fake.writeLimit = 0;
    const free = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const e429 = await free
      .setSlotStock("vm_test1", 1, { quantity: 3, expected: 4, idempotencyKey: "bl_test_429_a" })
      .catch((x: unknown) => x);
    fake.writeLimit = limit;
    expect((e429 as InstanceType<typeof VndyError>).kind).toBe("rate_limit");
    const before = fake.calls.length;
    const blocked = await free
      .setSlotStock("vm_test1", 1, { quantity: 3, expected: 4, idempotencyKey: "bl_test_429_b" })
      .catch((x: unknown) => x);
    expect((blocked as InstanceType<typeof VndyError>).kind).toBe("rate_limit");
    expect(fake.calls.length).toBe(before);
    expect(qty(1)).toBe(4);
  });

  it("saknad skrivväg (Express-404): not_supported", async () => {
    fake.writes = "missing";
    const api = createVndyClient(TOKEN, { baseUrl: fake.baseUrl });
    const e = await api
      .setSlotStock("vm_test1", 1, { quantity: 5, expected: 4, idempotencyKey: "bl_test_saknas" })
      .catch((x: unknown) => x);
    fake.writes = "ok";
    expect((e as InstanceType<typeof VndyError>).kind).toBe("not_supported");
    expect(qty(1)).toBe(4);
  });
});
