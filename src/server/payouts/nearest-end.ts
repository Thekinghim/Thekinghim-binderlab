/** Så många dagar läses allihop; längre perioder söks genom att halvera. */
export const READ_ALL_DAYS = 31;

/**
 * Den slutdag vars belopp ligger närmast ett mål, när beloppet växer dag för dag. Dagarna
 * halveras (varje belopp kostar en uträkning), sedan jämförs dagarna runt brytpunkten: en
 * dag med återbetalningar eller förlust kan sänka summan lite. Lika långt ifrån: den
 * tidigare dagen. Ren funktion.
 */
export async function nearestEnd<T>(
  days: readonly string[],
  targetOre: number,
  at: (day: string) => Promise<T>,
  amountOf: (value: T) => number,
): Promise<{ best: number; seen: Map<number, T> } | null> {
  if (days.length === 0) return null;
  const seen = new Map<number, T>();
  const read = async (i: number) => {
    const known = seen.get(i);
    if (known !== undefined) return amountOf(known);
    const v = await at(days[i]!);
    seen.set(i, v);
    return amountOf(v);
  };
  /** Första dagen vars belopp når `ore`, annars `to`. */
  const firstAtLeast = async (ore: number, to: number) => {
    let lo = 0;
    let hi = to;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await read(mid)) >= ore) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  // Korta perioder läses helt: hyra på dagar utan köp och återbetalningar kan sänka summan.
  if (days.length <= READ_ALL_DAYS) for (let i = 0; i < days.length; i++) await read(i);
  const lo = await firstAtLeast(targetOre, days.length - 1);
  for (let i = Math.max(0, lo - 2); i <= Math.min(days.length - 1, lo + 1); i++) await read(i);
  let best = lo;
  for (const [i, v] of [...seen].sort((a, b) => a[0] - b[0])) {
    const d = Math.abs(amountOf(v) - targetOre);
    const b = Math.abs(amountOf(seen.get(best)!) - targetOre);
    if (d < b || (d === b && i < best)) best = i;
  }
  // Dagar utan köp efteråt ändrar inget: välj den första dagen med samma belopp.
  if (best > 0 && (await read(best - 1)) === (await read(best))) {
    const first = await firstAtLeast(await read(best), best);
    if ((await read(first)) === (await read(best))) best = first;
  }
  return { best, seen };
}
