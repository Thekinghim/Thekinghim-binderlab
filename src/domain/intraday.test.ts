import { describe, expect, it } from "vitest";

import { forecastToDate, intradaySales, type IntradayOrder } from "./intraday";

const o = (
  businessDate: string,
  hour: number,
  amountOre = 10_000,
  machineId: string | null = "m1",
  titleId: string | null = "t1",
): IntradayOrder => ({ businessDate, minute: hour * 60, amountOre, machineId, titleId });

describe("intradaySales", () => {
  // Lördag 2026-11-28 kl. 14:30. Förra lördagarna: 21, 14, 7 nov.
  const orders: IntradayOrder[] = [
    // I dag: 3 order före 14:30 (300 kr), en efter (räknas inte).
    o("2026-11-28", 10),
    o("2026-11-28", 12, 10_000, "m2", "t2"),
    o("2026-11-28", 14, 10_000, "m1", "t2"),
    o("2026-11-28", 15),
    // 21 nov: 2 före, 2 efter → andel 50 %.
    o("2026-11-21", 9),
    o("2026-11-21", 13),
    o("2026-11-21", 16),
    o("2026-11-21", 18),
    // 14 nov: 1 före, 3 efter → andel 25 %.
    o("2026-11-14", 11),
    o("2026-11-14", 15),
    o("2026-11-14", 17),
    o("2026-11-14", 19),
    // En fredag som inte ska räknas.
    o("2026-11-27", 10),
  ];

  it("jämför samma klockslag och ger prognos med intervall", () => {
    const r = intradaySales({ orders, date: "2026-11-28", nowMinute: 14 * 60 + 30, weeks: 3 });
    expect(r.today).toEqual({ orders: 3, amountOre: 30_000 });
    expect(r.weeks.map((w) => [w.date, w.toNow.orders, w.wholeDay.orders])).toEqual([
      ["2026-11-21", 2, 4],
      ["2026-11-14", 1, 4],
      ["2026-11-07", 0, 0],
    ]);
    expect(r.weeks[0]!.shareBeforeBp).toBe(5000);
    // Medianandel (50 % och 25 %) = 37,5 % → 300 / 0,375 = 800 kr. Intervall 600–1 200 kr.
    expect(r.forecast).toMatchObject({
      method: "andel",
      amountOre: 80_000,
      lowOre: 60_000,
      highOre: 120_000,
      basis: 2,
    });
    expect(r.topTitles[0]).toMatchObject({ titleId: "t2", orders: 2 });
    expect(r.byMachine.map((m) => m.machineId)).toEqual(["m1", "m2"]);
  });

  it("använder tilläggsmetoden när inget sålts än i dag", () => {
    const r = intradaySales({
      orders: orders.filter((x) => x.businessDate !== "2026-11-28"),
      date: "2026-11-28",
      nowMinute: 14 * 60 + 30,
      weeks: 2,
    });
    // Efter klockslaget: 2 (21 nov) och 3 (14 nov) order à 100 kr → median 250 kr.
    expect(r.forecast).toMatchObject({ method: "tillagg", amountOre: 25_000, lowOre: 20_000 });
  });

  it("en avslutad dag ger utfallet som prognos", () => {
    const r = intradaySales({ orders, date: "2026-11-28", nowMinute: 1440, weeks: 1 });
    expect(r.forecast).toMatchObject({ method: "klar", amountOre: 40_000 });
  });

  it("nekar fel klockslag och antal veckor", () => {
    expect(() =>
      intradaySales({ orders, date: "2026-11-28", nowMinute: 2000, weeks: 1 }),
    ).toThrow();
    expect(() => intradaySales({ orders, date: "2026-11-28", nowMinute: 10, weeks: 0 })).toThrow();
  });
});

describe("forecastToDate", () => {
  it("summerar sålt och snitt per veckodag och automat", () => {
    const orders = [
      // Två måndagar och en tisdag tidigare.
      { businessDate: "2026-11-16", amountOre: 10_000, machineId: "m1" },
      { businessDate: "2026-11-23", amountOre: 30_000, machineId: "m1" },
      { businessDate: "2026-11-24", amountOre: 20_000, machineId: "m1" },
      // Sålt i perioden före i dag (fredag 27 nov) och i dag (lördag 28 nov).
      { businessDate: "2026-11-27", amountOre: 5_000, machineId: "m1" },
      { businessDate: "2026-11-28", amountOre: 7_000, machineId: "m1" },
    ];
    const r = forecastToDate({
      orders,
      machines: [{ id: "m1", activeFrom: "2026-11-01", activeTo: null }],
      today: "2026-11-28",
      from: "2026-11-27",
      to: "2026-11-30",
      weeks: 2,
    });
    expect(r.soldBeforeTodayOre).toBe(5_000);
    expect(r.soldTodayOre).toBe(7_000);
    // Lördag: inga lördagar sålda tidigare → snitt 0, men dagens 70 kr räknas.
    expect(r.days[0]).toMatchObject({ date: "2026-11-28", amountOre: 7_000 });
    // Måndag 30 nov: snitt (100 + 300) / 2 = 200 kr, lägst 100, högst 300.
    expect(r.lastDay).toMatchObject({
      date: "2026-11-30",
      amountOre: 20_000,
      lowOre: 10_000,
      highOre: 30_000,
    });
    expect(r.totalOre).toBe(5_000 + 7_000 + 0 + 20_000);
  });

  it("räknar inte dagar då automaten inte var aktiv", () => {
    const r = forecastToDate({
      orders: [{ businessDate: "2026-11-23", amountOre: 10_000, machineId: "m1" }],
      machines: [{ id: "m1", activeFrom: "2026-11-20", activeTo: null }],
      today: "2026-11-28",
      to: "2026-11-30",
      weeks: 4,
    });
    // Bara måndag 23 nov räknas (16, 9 och 2 nov före start).
    expect(r.lastDay?.amountOre).toBe(10_000);
  });

  it("nekar ett datum före i dag", () => {
    expect(() =>
      forecastToDate({ orders: [], machines: [], today: "2026-11-28", to: "2026-11-01", weeks: 4 }),
    ).toThrow();
  });
});
