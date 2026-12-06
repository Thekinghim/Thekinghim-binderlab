/**
 * Vad som skickas till Vndy efter en ändring i appen (rena funktioner).
 *
 * Binderlab håller saldot per titel och automat; Vndy håller antalet per fack. Bara titlar som
 * ändrats i appen och inte nått Vndy skickas; målet per titel ger vndyTitleTarget (nedan), och
 * planLaneTargets fördelar det på titelns fack:
 *
 * - ett fack: facket får målet;
 * - flera fack: skillnaden fördelas ett pack i taget, en ökning till facket med minst pack
 *   (lägsta facknumret först vid lika), en minskning från facket med flest (högsta först).
 *   Summan i facken blir målet, och ett fack som redan stämmer rörs så lite som möjligt.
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

/** En titels ändringar i appen som Vndy inte har fått (../stock.ts unsentVndyChanges). */
export interface TitleChange {
  /** Summan av ändringarna utom inventeringar (påfyllning +, svinn och ångra −). */
  readonly delta: number;
  /** Minst en inventering: saldot gäller som det är. */
  readonly counted: boolean;
}

/**
 * Titelns mål i Vndy (summan i facken), ren funktion:
 *
 * - inventering: saldot (det räknade antalet, med köp som lästs in efter inventeringen
 *   avdragna);
 * - annars Vndys antal nu + ändringarna i appen som Vndy inte fått (minus det som redan
 *   skrivits för dem, `applied`), men aldrig förbi saldot och aldrig åt andra hållet: målet
 *   hålls mellan Vndys antal och saldot. Ett köp som Binderlab inte läst in än står kvar
 *   (Vndys antal är redan lägre), och en påfyllning som redan finns i Vndy (en tidigare
 *   sändning, en samtidig sändning eller någon som fyllt i den i Vndy) läggs inte till igen.
 */
export function vndyTitleTarget(input: {
  /** Summan i titelns fack hos Vndy nu. */
  readonly current: number;
  /** Saldot i Binderlab. */
  readonly level: number;
  readonly change: TitleChange;
  /** Det som redan skrivits till Vndy för ändringarna (den här och tidigare sändningar). */
  readonly applied: number;
}): number {
  const current = Math.max(0, Math.trunc(input.current));
  const level = Math.max(0, Math.trunc(input.level));
  if (input.change.counted) return level;
  const wanted = current + Math.trunc(input.change.delta) - Math.trunc(input.applied);
  const lo = Math.min(current, level);
  const hi = Math.max(current, level);
  return Math.max(0, Math.min(hi, Math.max(lo, wanted)));
}

export interface VndyWritePlan {
  readonly writes: LaneWrite[];
  /** Titlar vars mål blir över `maxQuantity` i ett fack: skickas inte. */
  readonly overMax: string[];
}

/**
 * Skrivningarna till Vndy (ren funktion): bara titlar som ändrats i appen och inte nått Vndy
 * (`changes`), med ett känt saldo och minst ett fack. Målet per titel (vndyTitleTarget)
 * fördelas på facken (planLaneTargets). Ett fack över `maxQuantity` skickas aldrig (hela
 * titeln hoppas över och står i `overMax`).
 */
export function planVndyWrites(input: {
  readonly lanes: readonly PlanLane[];
  readonly levels: ReadonlyMap<string, number>;
  readonly changes: ReadonlyMap<string, TitleChange>;
  readonly applied: ReadonlyMap<string, number>;
  readonly maxQuantity: number;
}): VndyWritePlan {
  const sums = new Map<string, number>();
  for (const l of input.lanes) {
    if (!l.titleId) continue;
    sums.set(l.titleId, (sums.get(l.titleId) ?? 0) + Math.max(0, l.quantity));
  }
  const targets = new Map<string, number>();
  for (const [titleId, change] of input.changes) {
    const level = input.levels.get(titleId);
    const current = sums.get(titleId);
    if (level === undefined || current === undefined) continue;
    targets.set(
      titleId,
      vndyTitleTarget({ current, level, change, applied: input.applied.get(titleId) ?? 0 }),
    );
  }
  const all = planLaneTargets(
    input.lanes.filter((l) => l.titleId !== null && targets.has(l.titleId)),
    targets,
  );
  const over = new Set(all.filter((w) => w.to > input.maxQuantity).map((w) => w.titleId));
  return {
    writes: all.filter((w) => !over.has(w.titleId)),
    overMax: [...over].sort(),
  };
}
