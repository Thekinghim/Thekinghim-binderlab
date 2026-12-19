/**
 * Svaret till widgeten (GET /api/widget/v1/idag), byggt av raderna ur databasen. Rena
 * funktioner, testas i model.test.ts. Belopp i hela kronor (det kunderna betalade, med moms),
 * som "Sålt i dag" på sidan.
 */

export interface WidgetMachineRow {
  readonly code: string;
  readonly name: string;
  readonly store: string | null;
  readonly ore: number;
  readonly count: number;
  readonly lastAt: string | null;
}

export interface WidgetDayRows {
  readonly date: string;
  readonly timeZone: string;
  readonly machines: readonly WidgetMachineRow[];
  /** Samma tid på dygnet i går och samma veckodag förra veckan (öre). */
  readonly yesterdayOre: number;
  readonly lastWeekOre: number;
  readonly syncedAt: string | null;
  /** Försäljningen i dag per timme 0–23 i organisationens tidszon (öre). */
  readonly hourOre?: readonly number[];
}

export interface WidgetMachine {
  readonly code: string;
  readonly name: string;
  readonly kr: number;
  readonly count: number;
  readonly lastAt: string | null;
}

export interface WidgetToday {
  readonly version: 1;
  readonly date: string;
  readonly timeZone: string;
  readonly generatedAt: string;
  readonly totalKr: number;
  readonly count: number;
  readonly lastAt: string | null;
  readonly yesterdayKr: number;
  readonly lastWeekKr: number;
  /** Ändring mot samma tid förra veckan i procent (null när förra veckan var 0). */
  readonly vsLastWeekPct: number | null;
  readonly syncedAt: string | null;
  /** Kronor per timme i dag, 24 värden (timme 0–23, organisationens tidszon). */
  readonly hours: readonly number[];
  readonly machines: readonly WidgetMachine[];
}

const kr = (ore: number): number => Math.round(ore / 100);

function later(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Kort namn för widgeten: butikens namn utan "Söt och salt", annars automatens namn. */
export function widgetMachineName(row: Pick<WidgetMachineRow, "code" | "name" | "store">): string {
  const base = (row.store ?? "").trim() || row.name.trim() || row.code;
  const short = base.replace(/^söt\s*(och|&)\s*salt\s+/i, "").trim() || base;
  return short.charAt(0).toLocaleUpperCase("sv-SE") + short.slice(1);
}

export function buildWidgetToday(rows: WidgetDayRows, now: Date): WidgetToday {
  const names = new Map<string, number>();
  for (const m of rows.machines) {
    const n = widgetMachineName(m);
    names.set(n, (names.get(n) ?? 0) + 1);
  }
  const label = (m: WidgetMachineRow): string => {
    const n = widgetMachineName(m);
    return (names.get(n) ?? 0) > 1 && m.code ? `${n} ${m.code}` : n;
  };
  const machines = [...rows.machines]
    .sort((a, b) => b.ore - a.ore || a.code.localeCompare(b.code, "sv"))
    .map((m) => ({
      code: m.code,
      name: label(m),
      kr: kr(m.ore),
      count: m.count,
      lastAt: m.lastAt,
    }));
  const totalOre = rows.machines.reduce((s, m) => s + m.ore, 0);
  const count = rows.machines.reduce((s, m) => s + m.count, 0);
  const lastAt = rows.machines.reduce<string | null>((s, m) => later(s, m.lastAt), null);
  return {
    version: 1,
    date: rows.date,
    timeZone: rows.timeZone,
    generatedAt: now.toISOString(),
    totalKr: kr(totalOre),
    count,
    lastAt,
    yesterdayKr: kr(rows.yesterdayOre),
    lastWeekKr: kr(rows.lastWeekOre),
    vsLastWeekPct:
      rows.lastWeekOre > 0
        ? Math.round(((totalOre - rows.lastWeekOre) / rows.lastWeekOre) * 100)
        : null,
    syncedAt: rows.syncedAt,
    hours: Array.from({ length: 24 }, (_, h) => kr(rows.hourOre?.[h] ?? 0)),
    machines,
  };
}
