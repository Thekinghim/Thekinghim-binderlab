/**
 * Vad som skickas till Vndy efter en påfyllning eller inventering i appen (ren funktion).
 *
 * Binderlab håller saldot per titel och automat; Vndy håller antalet per fack. För varje titel
 * med ett känt saldo i automaten jämförs saldot med summan i titelns fack:
 *
 * - ett fack: facket får saldot;
 * - flera fack: skillnaden fördelas ett pack i taget, en ökning till facket med minst pack
 *   (lägsta facknumret först vid lika), en minskning från facket med flest (högsta först).
 *   Summan i facken blir saldot, och ett fack som redan stämmer rörs så lite som möjligt.
 *
 * Kapaciteten per fack är okänd (Vndy visar den inte), så ingen gräns sätts här.
 */

export interface PlanLane {
  readonly slotNo: number;
  readonly titleId: string | null;
  readonly quantity: number;
}

export interface LaneWrite {
  readonly slotNo: number;
  readonly titleId: string;
  readonly from: number;
  readonly to: number;
}

/** Största antalet pack som flyttas i en plan (skydd mot ett trasigt saldo). */
const MAX_STEPS = 100_000;

export function planLaneTargets(
  lanes: readonly PlanLane[],
  levels: ReadonlyMap<string, number>,
): LaneWrite[] {
  const byTitle = new Map<string, PlanLane[]>();
  for (const l of lanes) {
    if (!l.titleId) continue;
    byTitle.set(l.titleId, [...(byTitle.get(l.titleId) ?? []), l]);
  }
  const out: LaneWrite[] = [];
  for (const [titleId, list] of byTitle) {
    const level = levels.get(titleId);
    if (level === undefined) continue;
    const target = Math.max(0, Math.trunc(level));
    const sorted = [...list].sort((a, b) => a.slotNo - b.slotNo);
    const now = sorted.map((l) => Math.max(0, l.quantity));
    let delta = target - now.reduce((a, b) => a + b, 0);
    let steps = 0;
    while (delta !== 0 && steps < MAX_STEPS) {
      steps += 1;
      if (delta > 0) {
        let i = 0;
        for (let k = 1; k < now.length; k++) if (now[k]! < now[i]!) i = k;
        now[i] = now[i]! + 1;
        delta -= 1;
      } else {
        let i = now.length - 1;
        for (let k = now.length - 2; k >= 0; k--) if (now[k]! > now[i]!) i = k;
        if (now[i]! <= 0) break;
        now[i] = now[i]! - 1;
        delta += 1;
      }
    }
    sorted.forEach((l, i) => {
      const to = now[i]!;
      if (to !== Math.max(0, l.quantity)) {
        out.push({ slotNo: l.slotNo, titleId, from: l.quantity, to });
      }
    });
  }
  return out.sort((a, b) => a.slotNo - b.slotNo);
}
