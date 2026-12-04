/**
 * Avstämningen av köp från Nayax mot appens order. Ren funktion, testas i match.test.ts. Se
 * docs/nayax.md ("Avstämningen").
 *
 * Nayax är facit för betalda köp. För varje avräknat köp, i den här ordningen:
 *
 * 1. Awishs order: samma automat, samma belopp och högst 3 min isär. En order mot ett köp
 *    (närmast i tid först). Då finns köpet redan: inget nytt.
 * 2. En preliminär order från saldot som väntar: samma automat, köpets tid i fönstret
 *    [stock_gap_from − 10 min, ordered_at + 10 min] (samma fönster som ersättningen i
 *    databasen, t45_stock_gap_replace) och samma belopp eller samma titel. En mot en, samma
 *    belopp och titel först, sedan närmast läsningen. Nayax-köpet ersätter den preliminära.
 * 3. Annars: ett nytt köp från Nayax.
 */

/** Awishs order och Nayax-köpet får skilja så här mycket i tid. */
export const AWISH_MATCH_MS = 3 * 60_000;
/** Marginalen kring en preliminär orders fönster (samma som i databasen). */
export const GAP_MARGIN_MS = 10 * 60_000;

export interface MatchTxn {
  readonly key: string;
  readonly machineId: string;
  readonly paidAt: Date;
  readonly amountOre: number;
  /** Titeln enligt Nayax varunamn eller priset, om den är känd. */
  readonly titleId: string | null;
}

export interface MatchAwishOrder {
  readonly id: string;
  readonly machineId: string;
  readonly orderedAt: Date;
  readonly amountOre: number;
}

export interface MatchGapOrder {
  readonly id: string;
  readonly machineId: string;
  readonly titleId: string;
  /** stock_gap_from: förra läsningen. */
  readonly from: Date;
  /** ordered_at: läsningen som såg minskningen. */
  readonly at: Date;
  readonly amountOre: number;
}

export type MatchDecision =
  | { readonly kind: "awish"; readonly orderId: string }
  | { readonly kind: "gap"; readonly gapId: string; readonly titleId: string }
  | { readonly kind: "create" };

interface Pair {
  t: number;
  o: number;
  rank: readonly number[];
}

function byRank(a: Pair, b: Pair): number {
  for (let i = 0; i < Math.max(a.rank.length, b.rank.length); i++) {
    const d = (a.rank[i] ?? 0) - (b.rank[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.t - b.t || a.o - b.o;
}

/** Beslut per köp (nyckeln i MatchTxn.key). */
export function matchNayax(
  txns: readonly MatchTxn[],
  awish: readonly MatchAwishOrder[],
  gaps: readonly MatchGapOrder[],
): Map<string, MatchDecision> {
  const out = new Map<string, MatchDecision>();
  const doneT = new Set<number>();

  // 1. Awishs order.
  const pairs: Pair[] = [];
  txns.forEach((t, ti) => {
    awish.forEach((o, oi) => {
      if (o.machineId !== t.machineId || o.amountOre !== t.amountOre) return;
      const diff = Math.abs(o.orderedAt.getTime() - t.paidAt.getTime());
      if (diff > AWISH_MATCH_MS) return;
      pairs.push({ t: ti, o: oi, rank: [diff] });
    });
  });
  pairs.sort(byRank);
  const usedA = new Set<number>();
  for (const p of pairs) {
    if (doneT.has(p.t) || usedA.has(p.o)) continue;
    doneT.add(p.t);
    usedA.add(p.o);
    out.set(txns[p.t]!.key, { kind: "awish", orderId: awish[p.o]!.id });
  }

  // 2. Preliminära order från saldot.
  const gapPairs: Pair[] = [];
  txns.forEach((t, ti) => {
    if (doneT.has(ti)) return;
    gaps.forEach((g, gi) => {
      if (g.machineId !== t.machineId) return;
      const at = t.paidAt.getTime();
      if (at < g.from.getTime() - GAP_MARGIN_MS || at > g.at.getTime() + GAP_MARGIN_MS) return;
      const sameAmount = g.amountOre === t.amountOre;
      const sameTitle = t.titleId !== null && t.titleId === g.titleId;
      // En känd titel som är en annan är ett annat köp.
      if (t.titleId !== null && !sameTitle) return;
      if (!sameAmount && !sameTitle) return;
      gapPairs.push({
        t: ti,
        o: gi,
        rank: [sameAmount ? 0 : 1, sameTitle ? 0 : 1, Math.abs(g.at.getTime() - at)],
      });
    });
  });
  gapPairs.sort(byRank);
  const usedG = new Set<number>();
  for (const p of gapPairs) {
    if (doneT.has(p.t) || usedG.has(p.o)) continue;
    doneT.add(p.t);
    usedG.add(p.o);
    const g = gaps[p.o]!;
    out.set(txns[p.t]!.key, { kind: "gap", gapId: g.id, titleId: g.titleId });
  }

  // 3. Nya köp.
  txns.forEach((t, ti) => {
    if (!doneT.has(ti)) out.set(t.key, { kind: "create" });
  });
  return out;
}

/**
 * Titeln för ett nytt köp när Nayax inte har varunamnet: priset i automaten
 * (machine_sale_prices) när exakt en titel har det priset. Annars okänd (null).
 */
export function titleByPrice(
  amountOre: number,
  prices: readonly { titleId: string; priceOre: number }[],
): string | null {
  const titles = new Set(prices.filter((p) => p.priceOre === amountOre).map((p) => p.titleId));
  return titles.size === 1 ? [...titles][0]! : null;
}

export interface MachineCandidate {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  /** Awishs maskinnummer för automaten (source_machines.external_device_no). */
  readonly awishDeviceNos: readonly string[];
}

const compact = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Vilken av våra automater är Nayax-automaten? Automatens kod (BL-001) i namnet eller
 * numren, Awishs maskinnummer i något av Nayax fält, eller samma namn. null när det inte
 * går att avgöra entydigt (då kopplar ägaren under Datakällor).
 */
export function suggestNayaxMachine(
  ref: {
    readonly id: string | null;
    readonly name: string | null;
    readonly serial: string | null;
    readonly device: string | null;
    readonly operatorId: string | null;
  },
  machines: readonly MachineCandidate[],
): string | null {
  const texts = [ref.name, ref.serial, ref.device, ref.operatorId, ref.id].filter(
    (t): t is string => typeof t === "string" && t.trim() !== "",
  );
  const unique = (ids: string[]) => {
    const set = new Set(ids);
    return set.size === 1 ? [...set][0]! : null;
  };
  // Koden, t.ex. "BL-001" i "Binderlab BL-001 Centrum" eller "BL001". Hela koden: "BL0011"
  // räknas inte som BL-001.
  const byCode = machines.filter((m) => {
    const code = compact(m.code);
    if (code.length < 3) return false;
    return texts.some((t) => {
      const c = compact(t);
      const at = c.indexOf(code);
      if (at < 0) return false;
      const next = c.charAt(at + code.length);
      return next === "" || !/[0-9]/.test(next) || !/[0-9]$/.test(code);
    });
  });
  const code = unique(byCode.map((m) => m.id));
  if (code) return code;
  if (byCode.length > 1) return null;
  const digits = texts.map((t) => t.replace(/\D/g, "")).filter((d) => d.length >= 6);
  const byDevice = machines.filter((m) =>
    m.awishDeviceNos.some((n) => {
      const d = n.replace(/\D/g, "");
      return d.length >= 6 && digits.some((x) => x === d || x.endsWith(d));
    }),
  );
  const device = unique(byDevice.map((m) => m.id));
  if (device) return device;
  const name = ref.name?.trim().toLowerCase();
  if (name) {
    return unique(machines.filter((m) => m.name.trim().toLowerCase() === name).map((m) => m.id));
  }
  return null;
}
