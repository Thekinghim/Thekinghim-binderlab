/**
 * Takten i automaten (assistentens verktyg takt_i_automat). Ren.
 *
 * För varje titel som ligger i en automat nu: dagar i automaten sedan titeln kom in (eller
 * sedan fönstrets början), minus dagar då automaten var slutsåld på titeln enligt
 * lagerhändelserna, sålda pack och pack per vecka. "Sämst" och "bäst" ska jämföras per vecka
 * i automaten, inte på total, så att en titel som kom in i går inte ser sämst ut.
 *
 * Slutsåld en dag = lagret i automaten var 0 eller mindre både när dagen började och när den
 * slutade (en räkning sätter lagret, övriga händelser lägger till/drar av). Dagen då titeln
 * fylls på igen räknas alltså som en säljdag.
 */

import { addDays, assertIsoDate, daysBetween, maxDate } from "./dates";
import type { IsoDate } from "./types";

export interface PaceSlot {
  readonly machineId: string;
  readonly titleId: string;
  /** Dagen titeln kom in i automaten (första påfyllningen i perioden). */
  readonly since: IsoDate;
  /** Antal i automaten nu. */
  readonly onHand: number;
}

export interface PaceEvent {
  readonly machineId: string;
  readonly titleId: string;
  readonly businessDate: IsoDate;
  /** count sätter lagret; allt annat (refill, sale, adjustment …) lägger till. */
  readonly kind: string;
  readonly quantity: number;
  /** Ordning inom dagen (stigande). */
  readonly order: number;
}

export interface PaceOrder {
  readonly machineId: string | null;
  readonly titleId: string | null;
  readonly businessDate: IsoDate;
  readonly amountOre: number;
}

export interface PaceRow {
  readonly machineId: string;
  readonly titleId: string;
  /** Första dagen som räknas (titelns startdag eller fönstrets början). */
  readonly from: IsoDate;
  /** Kalenderdagar från `from` till i dag. */
  readonly calendarDays: number;
  /** Dagar som automaten var slutsåld på titeln. */
  readonly soldOutDays: number;
  /** Dagar som räknas (kalenderdagar − slutsålda, minst 1). */
  readonly days: number;
  readonly units: number;
  readonly revenueOre: number;
  /** Pack per vecka i tiondelar (units × 70 / days), avrundat. */
  readonly perWeekTenths: number;
  readonly revenuePerWeekOre: number;
  readonly onHand: number;
}

export interface PaceInput {
  readonly slots: readonly PaceSlot[];
  readonly orders: readonly PaceOrder[];
  readonly events: readonly PaceEvent[];
  readonly today: IsoDate;
  /** Bara de senaste N dagarna (t.ex. 14). Utelämnad: sedan titeln kom in. */
  readonly windowDays?: number;
}

/** Takt per automat × titel, långsammast först. */
export function machinePace(input: PaceInput): PaceRow[] {
  assertIsoDate(input.today, "i dag");
  const windowStart = input.windowDays ? addDays(input.today, -(input.windowDays - 1)) : null;
  const eventsBy = new Map<string, PaceEvent[]>();
  for (const e of input.events) {
    const k = `${e.machineId}|${e.titleId}`;
    const list = eventsBy.get(k);
    if (list) list.push(e);
    else eventsBy.set(k, [e]);
  }
  const rows = input.slots.map((slot): PaceRow => {
    const from = windowStart ? maxDate(slot.since, windowStart) : slot.since;
    const calendarDays = Math.max(1, daysBetween(from, input.today) + 1);
    const events = (eventsBy.get(`${slot.machineId}|${slot.titleId}`) ?? [])
      .slice()
      .sort((a, b) =>
        a.businessDate === b.businessDate
          ? a.order - b.order
          : a.businessDate < b.businessDate
            ? -1
            : 1,
      );
    // Lagret när varje dag började och slutade.
    let level = 0;
    let i = 0;
    let soldOutDays = 0;
    let started = false;
    const apply = (until: (e: PaceEvent) => boolean) => {
      while (i < events.length && until(events[i]!)) {
        const e = events[i]!;
        level = e.kind === "count" ? e.quantity : level + e.quantity;
        started = true;
        i++;
      }
    };
    for (let d = from; d <= input.today; d = addDays(d, 1)) {
      apply((e) => e.businessDate < d);
      const startLevel = level;
      const knownAtStart = started;
      apply((e) => e.businessDate <= d);
      // Före första händelsen vet vi inget om lagret: dagen räknas.
      if (knownAtStart && startLevel <= 0 && level <= 0) soldOutDays++;
    }
    const days = Math.max(1, calendarDays - soldOutDays);
    let units = 0;
    let revenueOre = 0;
    for (const o of input.orders) {
      if (o.machineId !== slot.machineId || o.titleId !== slot.titleId) continue;
      if (o.businessDate < from || o.businessDate > input.today) continue;
      units += 1;
      revenueOre += o.amountOre;
    }
    return {
      machineId: slot.machineId,
      titleId: slot.titleId,
      from,
      calendarDays,
      soldOutDays,
      days,
      units,
      revenueOre,
      perWeekTenths: Math.round((units * 70) / days),
      revenuePerWeekOre: Math.round((revenueOre * 7) / days),
      onHand: slot.onHand,
    };
  });
  return rows.sort(
    (a, b) =>
      a.perWeekTenths - b.perWeekTenths ||
      a.revenuePerWeekOre - b.revenuePerWeekOre ||
      (a.titleId < b.titleId ? -1 : 1),
  );
}
