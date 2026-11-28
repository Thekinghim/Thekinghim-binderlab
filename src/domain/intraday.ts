/**
 * Dagsläget och prognoser per dag (assistentens verktyg dagslage och prognos_datum). Ren.
 *
 * Dagsläget: hittills i dag fram till klockslaget nu, jämfört med samma veckodag de N
 * föregående veckorna fram till samma klockslag och hela dagen, per automat.
 *
 * Prognos för resten av dagen (andelsmetoden): för varje jämförelsevecka är andelen
 * "före klockslaget" = försäljningen fram till klockslaget ÷ hela dagens försäljning. Dagens
 * prognos = hittills ÷ medianandelen; intervallet är lägsta–högsta av hittills ÷ andelen per
 * vecka. Har inget sålts än i dag (eller saknas andelar) läggs i stället medianen av det som
 * historiskt sålts efter klockslaget till det som sålts hittills (tilläggsmetoden).
 *
 * Prognos för ett datum: per automat snittet för veckodagen de N senaste veckorna (bara dagar
 * automaten var aktiv), summerat över dagarna från i dag till datumet, plus det som redan
 * sålts. Intervallet är summan av lägsta respektive högsta veckan per veckodag.
 *
 * Klockslaget är minuter efter midnatt i organisationens tidszon (anroparen räknar om).
 * Belopp i öre, heltal. Testköp ska vara bortfiltrerade av anroparen.
 */

import { addDays, assertIsoDate, dayOfWeek, eachDay } from "./dates";
import { DomainError } from "./errors";
import type { IsoDate } from "./types";

/** En order: affärsdag, minut efter midnatt (lokal tid), belopp, automat och titel. */
export interface IntradayOrder {
  readonly businessDate: IsoDate;
  readonly minute: number;
  readonly amountOre: number;
  readonly machineId: string | null;
  readonly titleId: string | null;
}

/** Antal order och belopp. */
export interface SalesTotal {
  readonly orders: number;
  readonly amountOre: number;
}

export interface IntradayWeek {
  /** Jämförelsedagen (samma veckodag, k veckor tillbaka). */
  readonly date: IsoDate;
  /** Fram till samma klockslag. */
  readonly toNow: SalesTotal;
  readonly wholeDay: SalesTotal;
  /** Andel av dagens belopp före klockslaget, i baspunkter (null utan försäljning). */
  readonly shareBeforeBp: number | null;
}

export interface IntradayForecast {
  readonly amountOre: number;
  readonly lowOre: number;
  readonly highOre: number;
  readonly orders: number;
  readonly ordersLow: number;
  readonly ordersHigh: number;
  readonly method: "andel" | "tillagg" | "klar";
  /** Antal jämförelseveckor som prognosen bygger på. */
  readonly basis: number;
}

export interface IntradayScope {
  readonly today: SalesTotal;
  readonly weeks: readonly IntradayWeek[];
  readonly forecast: IntradayForecast | null;
}

export interface IntradayResult extends IntradayScope {
  readonly date: IsoDate;
  readonly nowMinute: number;
  readonly byMachine: ReadonlyArray<IntradayScope & { readonly machineId: string | null }>;
  /** Titlar som sålt mest i dag (antal, belopp), flest först. */
  readonly topTitles: ReadonlyArray<SalesTotal & { readonly titleId: string | null }>;
}

export interface IntradayInput {
  readonly orders: readonly IntradayOrder[];
  /** Dagen som granskas (oftast i dag). */
  readonly date: IsoDate;
  /** Klockslaget nu i minuter efter midnatt; 1440 = hela dagen. */
  readonly nowMinute: number;
  /** Antal jämförelseveckor (1–12). */
  readonly weeks: number;
  /** Högst så många titlar i topplistan (standard 5). */
  readonly topTitles?: number;
}

const EMPTY: SalesTotal = { orders: 0, amountOre: 0 };

function add(a: SalesTotal, amountOre: number): SalesTotal {
  return { orders: a.orders + 1, amountOre: a.amountOre + amountOre };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function assertInput(input: IntradayInput): void {
  assertIsoDate(input.date, "dagen");
  if (!Number.isInteger(input.nowMinute) || input.nowMinute < 0 || input.nowMinute > 1440) {
    throw new DomainError("invalid_input", "Klockslaget måste vara 0–1440 minuter.");
  }
  if (!Number.isInteger(input.weeks) || input.weeks < 1 || input.weeks > 12) {
    throw new DomainError("invalid_input", "Antal jämförelseveckor måste vara 1–12.");
  }
}

/** Dagsläget för en uppsättning order (redan filtrerad på automat eller butik). */
function scopeOf(
  orders: readonly IntradayOrder[],
  date: IsoDate,
  nowMinute: number,
  weeks: number,
): IntradayScope {
  const dates = Array.from({ length: weeks }, (_, i) => addDays(date, -7 * (i + 1)));
  let today = EMPTY;
  const toNow = new Map<IsoDate, SalesTotal>();
  const whole = new Map<IsoDate, SalesTotal>();
  const wanted = new Set(dates);
  for (const o of orders) {
    if (o.businessDate === date) {
      if (o.minute < nowMinute) today = add(today, o.amountOre);
      continue;
    }
    if (!wanted.has(o.businessDate)) continue;
    whole.set(o.businessDate, add(whole.get(o.businessDate) ?? EMPTY, o.amountOre));
    if (o.minute < nowMinute) {
      toNow.set(o.businessDate, add(toNow.get(o.businessDate) ?? EMPTY, o.amountOre));
    }
  }
  const weekRows: IntradayWeek[] = dates.map((d) => {
    const w = whole.get(d) ?? EMPTY;
    const n = toNow.get(d) ?? EMPTY;
    return {
      date: d,
      toNow: n,
      wholeDay: w,
      shareBeforeBp: w.amountOre > 0 ? Math.round((n.amountOre * 10_000) / w.amountOre) : null,
    };
  });
  return { today, weeks: weekRows, forecast: forecastOf(today, weekRows, nowMinute) };
}

function forecastOf(
  today: SalesTotal,
  weeks: readonly IntradayWeek[],
  nowMinute: number,
): IntradayForecast | null {
  if (nowMinute >= 1440) {
    return {
      amountOre: today.amountOre,
      lowOre: today.amountOre,
      highOre: today.amountOre,
      orders: today.orders,
      ordersLow: today.orders,
      ordersHigh: today.orders,
      method: "klar",
      basis: 0,
    };
  }
  const withSales = weeks.filter((w) => w.wholeDay.amountOre > 0);
  if (withSales.length === 0) return null;

  const shares = withSales.filter((w) => w.toNow.amountOre > 0 && w.toNow.orders > 0);
  if (today.amountOre > 0 && shares.length > 0) {
    const amountFor = (w: IntradayWeek) =>
      Math.round((today.amountOre * w.wholeDay.amountOre) / w.toNow.amountOre);
    const ordersFor = (w: IntradayWeek) =>
      Math.round((today.orders * w.wholeDay.orders) / w.toNow.orders);
    const shareMedian = median(shares.map((w) => w.toNow.amountOre / w.wholeDay.amountOre));
    const orderShareMedian = median(shares.map((w) => w.toNow.orders / w.wholeDay.orders));
    const amounts = shares.map(amountFor);
    const orders = shares.map(ordersFor);
    return {
      amountOre: Math.max(today.amountOre, Math.round(today.amountOre / shareMedian)),
      lowOre: Math.max(today.amountOre, Math.min(...amounts)),
      highOre: Math.max(today.amountOre, Math.max(...amounts)),
      orders: Math.max(today.orders, Math.round(today.orders / orderShareMedian)),
      ordersLow: Math.max(today.orders, Math.min(...orders)),
      ordersHigh: Math.max(today.orders, Math.max(...orders)),
      method: "andel",
      basis: shares.length,
    };
  }
  // Tilläggsmetoden: det som historiskt sålts efter klockslaget läggs till hittills.
  const rest = withSales.map((w) => w.wholeDay.amountOre - w.toNow.amountOre);
  const restOrders = withSales.map((w) => w.wholeDay.orders - w.toNow.orders);
  return {
    amountOre: today.amountOre + Math.round(median(rest)),
    lowOre: today.amountOre + Math.min(...rest),
    highOre: today.amountOre + Math.max(...rest),
    orders: today.orders + Math.round(median(restOrders)),
    ordersLow: today.orders + Math.min(...restOrders),
    ordersHigh: today.orders + Math.max(...restOrders),
    method: "tillagg",
    basis: withSales.length,
  };
}

/** Dagsläget: hittills i dag mot samma veckodag och klockslag, med prognos, per automat. */
export function intradaySales(input: IntradayInput): IntradayResult {
  assertInput(input);
  const { date, nowMinute, weeks } = input;
  const total = scopeOf(input.orders, date, nowMinute, weeks);
  const machineIds = [...new Set(input.orders.map((o) => o.machineId))];
  const byMachine = machineIds
    .map((machineId) => ({
      machineId,
      ...scopeOf(
        input.orders.filter((o) => o.machineId === machineId),
        date,
        nowMinute,
        weeks,
      ),
    }))
    .filter((m) => m.today.orders > 0 || m.weeks.some((w) => w.wholeDay.orders > 0))
    .sort(
      (a, b) =>
        b.today.amountOre - a.today.amountOre ||
        (String(a.machineId) < String(b.machineId) ? -1 : 1),
    );
  const titles = new Map<string | null, SalesTotal>();
  for (const o of input.orders) {
    if (o.businessDate !== date || o.minute >= nowMinute) continue;
    titles.set(o.titleId, add(titles.get(o.titleId) ?? EMPTY, o.amountOre));
  }
  const topTitles = [...titles.entries()]
    .map(([titleId, t]) => ({ titleId, ...t }))
    .sort((a, b) => b.orders - a.orders || b.amountOre - a.amountOre)
    .slice(0, input.topTitles ?? 5);
  return { date, nowMinute, ...total, byMachine, topTitles };
}

// ---------------------------------------------------------------------------
// Prognos för ett datum
// ---------------------------------------------------------------------------

export interface ActiveMachine {
  readonly id: string;
  readonly activeFrom: IsoDate;
  readonly activeTo: IsoDate | null;
}

export interface DateForecastInput {
  readonly orders: readonly Pick<IntradayOrder, "businessDate" | "amountOre" | "machineId">[];
  readonly machines: readonly ActiveMachine[];
  /** I dag (försäljningen i dag räknas som sålt, och minst snittet för veckodagen). */
  readonly today: IsoDate;
  /** Första dagen i summan (t.ex. månadens första dag). Standard: i dag. */
  readonly from?: IsoDate;
  /** Sista dagen att prognostisera (ingår, i dag eller senare). */
  readonly to: IsoDate;
  /** Antal veckor bakåt per veckodag (1–12). */
  readonly weeks: number;
  /** Första dagen med data: veckor före den räknas inte. */
  readonly dataStart?: IsoDate | null;
}

export interface DayForecast {
  readonly date: IsoDate;
  readonly amountOre: number;
  readonly lowOre: number;
  readonly highOre: number;
  readonly orders: number;
}

export interface DateForecast {
  /** Redan sålt från `from` till i går. */
  readonly soldBeforeTodayOre: number;
  readonly soldTodayOre: number;
  readonly days: readonly DayForecast[];
  /** Summan från `from` till `to`: sålt + prognos. */
  readonly totalOre: number;
  readonly totalLowOre: number;
  readonly totalHighOre: number;
  /** Prognosen för sista dagen ensam. */
  readonly lastDay: DayForecast | null;
  readonly byMachine: ReadonlyArray<{ readonly machineId: string; readonly amountOre: number }>;
}

function activeOn(m: ActiveMachine, d: IsoDate): boolean {
  return m.activeFrom <= d && (m.activeTo === null || m.activeTo >= d);
}

/** Prognos per dag fram till ett datum, per automat och veckodag (se filhuvudet). */
export function forecastToDate(input: DateForecastInput): DateForecast {
  assertIsoDate(input.today, "i dag");
  assertIsoDate(input.to, "datumet");
  const from = input.from ?? input.today;
  assertIsoDate(from, "första dagen");
  if (input.to < input.today) {
    throw new DomainError("invalid_input", "Datumet för prognosen måste vara i dag eller senare.");
  }
  if (!Number.isInteger(input.weeks) || input.weeks < 1 || input.weeks > 12) {
    throw new DomainError("invalid_input", "Antal veckor måste vara 1–12.");
  }
  const perDay = new Map<string, SalesTotal>();
  const key = (machineId: string | null, d: IsoDate) => `${machineId ?? ""}|${d}`;
  let soldBefore = 0;
  let soldToday = 0;
  for (const o of input.orders) {
    perDay.set(
      key(o.machineId, o.businessDate),
      add(perDay.get(key(o.machineId, o.businessDate)) ?? EMPTY, o.amountOre),
    );
    if (o.businessDate >= from && o.businessDate < input.today) soldBefore += o.amountOre;
    if (o.businessDate === input.today) soldToday += o.amountOre;
  }
  const soldTodayBy = new Map<string, number>();
  for (const o of input.orders) {
    if (o.businessDate === input.today && o.machineId) {
      soldTodayBy.set(o.machineId, (soldTodayBy.get(o.machineId) ?? 0) + o.amountOre);
    }
  }

  // Snitt, lägsta och högsta per automat och veckodag (de N senaste veckorna före i dag).
  const stats = new Map<string, { avg: number; low: number; high: number; orders: number }>();
  for (const m of input.machines) {
    for (let wd = 1; wd <= 7; wd++) {
      // Senaste dagen före i dag med veckodagen wd.
      const offset = (dayOfWeek(input.today) - wd + 7) % 7 || 7;
      const amounts: number[] = [];
      const orders: number[] = [];
      for (let k = 0; k < input.weeks; k++) {
        const d = addDays(input.today, -offset - 7 * k);
        if (!activeOn(m, d)) continue;
        if (input.dataStart && d < input.dataStart) continue;
        const t = perDay.get(key(m.id, d)) ?? EMPTY;
        amounts.push(t.amountOre);
        orders.push(t.orders);
      }
      if (amounts.length === 0) continue;
      stats.set(`${m.id}|${wd}`, {
        avg: Math.round(amounts.reduce((a, b) => a + b, 0) / amounts.length),
        low: Math.min(...amounts),
        high: Math.max(...amounts),
        orders: Math.round(orders.reduce((a, b) => a + b, 0) / orders.length),
      });
    }
  }

  const byMachine = new Map<string, number>();
  const days: DayForecast[] = eachDay(input.today, input.to).map((d) => {
    let amount = 0;
    let low = 0;
    let high = 0;
    let orders = 0;
    for (const m of input.machines) {
      if (!activeOn(m, d)) continue;
      const s = stats.get(`${m.id}|${dayOfWeek(d)}`);
      if (!s) continue;
      const floor = d === input.today ? (soldTodayBy.get(m.id) ?? 0) : 0;
      const value = Math.max(floor, s.avg);
      amount += value;
      low += Math.max(floor, s.low);
      high += Math.max(floor, s.high);
      orders += s.orders;
      byMachine.set(m.id, (byMachine.get(m.id) ?? 0) + value);
    }
    if (d === input.today) {
      // Order i dag på automater utan statistik räknas som de är.
      const covered = input.machines
        .filter((m) => activeOn(m, d) && stats.has(`${m.id}|${dayOfWeek(d)}`))
        .reduce((n, m) => n + (soldTodayBy.get(m.id) ?? 0), 0);
      const extra = soldToday - covered;
      amount += extra;
      low += extra;
      high += extra;
    }
    return { date: d, amountOre: amount, lowOre: low, highOre: high, orders };
  });
  const sum = (f: (d: DayForecast) => number) => days.reduce((n, d) => n + f(d), 0);
  return {
    soldBeforeTodayOre: soldBefore,
    soldTodayOre: soldToday,
    days,
    totalOre: soldBefore + sum((d) => d.amountOre),
    totalLowOre: soldBefore + sum((d) => d.lowOre),
    totalHighOre: soldBefore + sum((d) => d.highOre),
    lastDay: days.at(-1) ?? null,
    byMachine: [...byMachine.entries()]
      .map(([machineId, amountOre]) => ({ machineId, amountOre }))
      .sort((a, b) => b.amountOre - a.amountOre),
  };
}
