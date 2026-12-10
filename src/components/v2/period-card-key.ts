/**
 * Nyckeln för periodkorten (PeriodCard) på en sida med periodval: den tolkade perioden (samma
 * period kan stå olika i adressen) och alla sökparametrar (filter och vyknappar), i fast
 * ordning. Ny nyckel = ny Suspense-gräns, så att ett byte visar korten laddas direkt i
 * stället för att hela sidan väntar på det långsammaste kortet.
 */

export type PeriodCardSearchParams = Record<string, string | string[] | undefined>;

export function periodCardKey(
  p: { key: string; period: { start: string; end: string } },
  sp: PeriodCardSearchParams,
): string {
  const params = Object.entries(sp)
    .flatMap(([k, v]) =>
      Array.isArray(v) ? v.map((x) => [k, x]) : v === undefined ? [] : [[k, v]],
    )
    .sort(([a = "", x = ""], [b = "", y = ""]) => a.localeCompare(b) || x.localeCompare(y));
  return [p.key, p.period.start, p.period.end, new URLSearchParams(params).toString()].join("|");
}
