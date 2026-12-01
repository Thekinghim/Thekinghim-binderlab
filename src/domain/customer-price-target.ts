/**
 * Målandel för butikerna: pris mot kund som ger butiken en bestämd andel av den VERKLIGA
 * vinsten (ägarens beslut, Inköpspriser → "Butikerna får 33 % av vinsten").
 *
 * Butikens andel vid vinstdelning (profit-split.ts, från CUSTOMER_PRICE_SHARE_FROM) räknas
 * per pack som
 *
 *   butikens del = c × max(0, P·(1 − f) − kundpris)
 *
 * där P = priset i automaten (med moms), f = kortavgiften och c = avtalets andel. Den
 * verkliga vinsten per pack är P·(1 − f) − inköp (vårt inköpspris). Ska butiken få andelen
 * s av den verkliga vinsten:
 *
 *   c × (Pn − kundpris) = s × (Pn − inköp),  Pn = P·(1 − f)
 *   kundpris = Pn − (s / c) × (Pn − inköp)
 *
 * avrundat till hela kronor (halva kronor uppåt). Exempel (f 4 %, c 50 %, s en tredjedel):
 * P 179 kr, inköp 90 kr → 117 kr; P 299 kr, inköp 145,36 kr → 193 kr; P 59 kr, inköp 25 kr
 * → 36 kr.
 *
 * Reglerna (dokumenterade i docs/berakningar.md, "Målandel"):
 *  - 3333 bp betyder exakt en tredjedel och 6667 bp exakt två tredjedelar (targetFraction);
 *    andra värden är bp som vanligt.
 *  - Avtalet måste vara en vinstdelning (profit_after_costs) utan VMB före delningen och med
 *    en andel över 0, och målandelen måste vara MINDRE än avtalets andel. Annars hoppas
 *    titeln över (kundpriset skulle bli vårt eget inköpspris eller lägre, och butiken skulle
 *    kunna räkna ut vårt pris).
 *  - Förlust (Pn ≤ inköp): kundpriset blir Pn avrundat UPPÅT till hela kronor, så att
 *    butikens del blir 0 kr (som förlustgolvet 'zero') utan att vårt inköpspris syns. Det
 *    rapporteras som en varning.
 *  - Olika pris i olika automater för samma titel: det pris som flest automater har
 *    (commonSalePrice), vid lika många det högsta. Rapporteras som en varning.
 *  - Inget pris i någon automat: titeln hoppas över och rapporteras.
 *
 * Allt i öre och bp med heltal (BigInt i mellanstegen), ingen flyttalsavrundning.
 */

import type { Bp } from "./types";

/** Målandelen som bråk: 3333 bp = 1/3 exakt, 6667 bp = 2/3 exakt, annars bp/10 000. */
export function targetFraction(targetBp: Bp): { num: number; den: number } {
  if (targetBp === 3333) return { num: 1, den: 3 };
  if (targetBp === 6667) return { num: 2, den: 3 };
  return { num: targetBp, den: 10_000 };
}

/** Lägsta och högsta målandel som går att spara (1–99 %). */
export const MIN_TARGET_BP = 100;
export const MAX_TARGET_BP = 9_900;
/** Standardvärdet när ägaren slår på det: en tredjedel. */
export const DEFAULT_TARGET_BP = 3333;

/**
 * Det ägaren skriver ("33", "33 %", "33,33", "1/3") som bp. 33 och 33,3… blir en tredjedel
 * (3333), 67 och 66,6… två tredjedelar (6667). null = ogiltigt.
 */
export function parseTargetInput(text: string): Bp | null {
  const t = text.replace(/%/g, "").replace(/\s/g, "").replace(",", ".");
  if (t === "1/3") return 3333;
  if (t === "2/3") return 6667;
  const m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = Number((m[2] ?? "").padEnd(2, "0"));
  const bp = whole * 100 + frac;
  if (whole === 33 && (frac === 0 || frac === 30 || frac === 33)) return 3333;
  if ((whole === 66 && (frac === 67 || frac === 70)) || (whole === 67 && frac === 0)) return 6667;
  return bp >= MIN_TARGET_BP && bp <= MAX_TARGET_BP ? bp : null;
}

/** "33 %" (en tredjedel), "25 %", "12,5 %". */
export function targetText(targetBp: Bp): string {
  if (targetBp === 3333) return "33 %";
  if (targetBp === 6667) return "67 %";
  const whole = Math.trunc(targetBp / 100);
  const frac = targetBp % 100;
  if (frac === 0) return `${whole} %`;
  const f = String(frac).padStart(2, "0").replace(/0$/, "");
  return `${whole},${f} %`;
}

export interface TargetPriceInput {
  /** Priset i automaten per pack, med moms (öre). */
  readonly salePriceOre: number;
  /** Vårt inköpspris per pack (öre). */
  readonly unitCostOre: number;
  /** Kortavgiften (bp). */
  readonly cardFeeBp: Bp;
  /** Avtalets andel av vinsten (bp). */
  readonly commissionBp: Bp;
  /** Målandelen av den verkliga vinsten (bp, 3333 = en tredjedel). */
  readonly targetBp: Bp;
}

export type TargetPrice =
  | { readonly kind: "ok"; readonly customerPriceOre: number }
  /** Förlust: kundpriset = nettopriset avrundat uppåt (butikens del 0 kr). */
  | { readonly kind: "loss"; readonly customerPriceOre: number }
  | { readonly kind: "skip"; readonly reason: "no_commission" | "target_too_high" | "bad_input" };

const B = (n: number) => BigInt(n);

/** Heltalsdivision med avrundning halva uppåt (för positiva tal), nedåt annars. */
function divRound(num: bigint, den: bigint): bigint {
  if (num >= 0n) return (num * 2n + den) / (den * 2n);
  return -((-num * 2n + den) / (den * 2n));
}

/** Pris mot kund (hela kronor, i öre) som ger butiken målandelen (se filhuvudet). */
export function targetCustomerPrice(input: TargetPriceInput): TargetPrice {
  const { salePriceOre: p, unitCostOre: u, cardFeeBp: f, commissionBp: c, targetBp } = input;
  const ints = [p, u, f, c, targetBp];
  if (ints.some((n) => !Number.isSafeInteger(n) || n < 0) || f > 10_000 || p <= 0) {
    return { kind: "skip", reason: "bad_input" };
  }
  if (c <= 0) return { kind: "skip", reason: "no_commission" };
  const { num: sn, den: sd } = targetFraction(targetBp);
  // s < c: annars blir kundpriset vårt inköpspris eller lägre.
  if (B(sn) * 10_000n >= B(c) * B(sd)) return { kind: "skip", reason: "target_too_high" };
  // Pn i öre × 10 000: P × (10 000 − f).
  const pn = B(p) * B(10_000 - f);
  const u4 = B(u) * 10_000n;
  if (pn <= u4) {
    // Förlust: Pn uppåt till hela kronor (1 kr = 100 öre → nämnaren 1 000 000).
    const kr = (pn + 999_999n) / 1_000_000n;
    return { kind: "loss", customerPriceOre: Number(kr * 100n) };
  }
  // kundpris = Pn − (s/c)(Pn − u) = (Pn·(c·sd − sn·10 000) + sn·10 000·u) / (c·sd)
  // med Pn och u i öre × 10 000 → öre: dela med 10 000; till kronor: dela med 100 till.
  const cs = B(c) * B(sd);
  const num = pn * (cs - B(sn) * 10_000n) + B(sn) * 10_000n * u4;
  const den = cs * 10_000n * 100n;
  const kr = divRound(num, den);
  return { kind: "ok", customerPriceOre: Number(kr * 100n) };
}

/**
 * Det pris flest automater har (öre); vid lika många det högsta. null utan priser.
 * `mixed` = automaterna har olika pris.
 */
export function commonSalePrice(
  prices: readonly number[],
): { priceOre: number; mixed: boolean } | null {
  const counts = new Map<number, number>();
  for (const p of prices) {
    if (!Number.isSafeInteger(p) || p <= 0) continue;
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  let best = 0;
  let bestN = 0;
  for (const [p, n] of counts) {
    if (n > bestN || (n === bestN && p > best)) {
      best = p;
      bestN = n;
    }
  }
  return { priceOre: best, mixed: counts.size > 1 };
}

/**
 * Butikens andel av den VERKLIGA vinsten (bp, avrundat) med ett visst pris mot kund, för
 * Inköpspriser ("Butiken får 41 %"). null när den verkliga vinsten är 0 eller mindre.
 */
export function realShareBp(args: {
  readonly salePriceOre: number;
  readonly unitCostOre: number;
  readonly customerPriceOre: number;
  readonly cardFeeBp: Bp;
  readonly commissionBp: Bp;
}): number | null {
  const pn = B(args.salePriceOre) * B(10_000 - args.cardFeeBp);
  const real = pn - B(args.unitCostOre) * 10_000n;
  if (real <= 0n) return null;
  const basis = pn - B(args.customerPriceOre) * 10_000n;
  const store = basis > 0n ? basis * B(args.commissionBp) : 0n;
  // (store / 10 000) / real × 10 000 bp
  return Number(divRound(store, real));
}

/** Avvikelsen som räknas som "rätt" på Inköpspriser: högst 1 procentenhet från målet. */
export const TARGET_TOLERANCE_BP = 100;

/** Målandelen i bp som andel av vinsten (3333 → 3333, en tredjedel ≈ 3333 bp). */
export function targetShareBp(targetBp: Bp): number {
  const { num, den } = targetFraction(targetBp);
  return Number(divRound(B(num) * 10_000n, B(den)));
}
