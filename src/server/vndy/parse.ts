/**
 * Vndys köp till order (rena funktioner, docs/vndy-api.md).
 *
 * - En order per pack: ett köp (tradeNo) kan ha flera varor (items) och varje vara ett antal.
 *   Orderns id hos oss är `<tradeNo>:<vara>:<pack>` (från 1), unikt per datakälla.
 * - Beloppet: Vndys totalAmount (efter rabatt) i öre, fördelat på packen efter styckpriset
 *   efter kampanj. Summan blir alltid totalAmount. Riktiga Vndy skickar finalPrice som radens
 *   summa (styckpris × antal), så styckpriset räknas fram (vndyUnitPrices).
 * - Tiden: när köpet avslutades (completedAt), annars när det skapades (createdAt). Vndys
 *   tider är sekunder i UTC; affärsdagen räknas i organisationens tidszon av databasen.
 * - Levererade köp räknas (DISPENSED, COMPLETED, och FREE_VEND_DISPENSED för 0 kr).
 * - NEEDS_REFUND (kortet drogs men minst ett pack kom inte ut): bara de utlämnade packen blir
 *   order (de första packen i köpets ordning, beloppet efter styckpriset). Antalet kommer från
 *   unitsDelivered, deliveredAny = false (inget pack) eller owedNow (beloppet som ska betalas
 *   tillbaka, bara när det pekar ut exakt ett antal). Okänt antal: köpet väntar på slutstatus
 *   (DISPENSED: alla pack, REFUNDED/CHARGE_VOIDED: inga order). Ett pack som inte kom ut är
 *   ingen försäljning och dras inte ur saldot.
 * - Betalsättet "simulated" (testköp i Vndy) blir order markerade som testköp (./import.ts).
 */

import type { VndyTransaction } from "./client";

export type VndyStatusClass =
  /** Levererat och betalt: order. */
  | "sale"
  /** Levererat gratis (free vend): order för 0 kr. */
  | "free"
  /** Inte klart än: läses om. */
  | "wait"
  /** Pengarna tillbaka (eller aldrig dragna): ingen intäkt. */
  | "refund"
  /** Inget köp (avbrutet, misslyckat). */
  | "none";

const CLASSES: Readonly<Record<string, VndyStatusClass>> = {
  DISPENSED: "sale",
  COMPLETED: "sale",
  FREE_VEND_DISPENSED: "free",
  PAY_PENDING: "wait",
  PAID: "wait",
  DISPENSE_PENDING: "wait",
  FREE_VEND_PENDING: "wait",
  // Pengar dragna, minst ett pack kom inte ut och ska betalas tillbaka. Bara den utlämnade
  // delen räknas (vndyDeliveredPart); är den okänd väntar köpet på slutstatus.
  NEEDS_REFUND: "wait",
  REFUNDED: "refund",
  CHARGE_VOIDED: "refund",
  CANCELLED: "none",
  FREE_VEND_FAILED: "none",
};

/** Klassen för Vndys status. En okänd status väntar (läses om), den gissas aldrig. */
export function classifyVndyStatus(status: string): VndyStatusClass {
  return CLASSES[status.trim().toUpperCase()] ?? "wait";
}

/** Statusar som appen känner till (allt annat visas som okänt i kortet). */
export function isKnownVndyStatus(status: string): boolean {
  return status.trim().toUpperCase() in CLASSES;
}

export interface VndySaleUnit {
  readonly externalId: string;
  readonly itemIndex: number;
  readonly slotNo: number | null;
  readonly productId: string | null;
  readonly name: string;
  readonly amountOre: number;
  readonly orderedAt: Date;
}

/** Namnet på en order utan varunamn. */
export const VNDY_UNKNOWN_PRODUCT = "Okänd vara (Vndy)";

/**
 * Fördelar `total` öre på vikterna (största resten först, sedan ordningen). Summan blir
 * exakt `total`. Alla vikter 0 → lika delar.
 */
export function splitOre(total: number, weights: readonly number[]): number[] {
  if (weights.length === 0) return [];
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? w.map((x) => (total * x) / sum) : w.map(() => total / w.length);
  const floors = shares.map((s) => Math.floor(s));
  let left = total - floors.reduce((a, b) => a + b, 0);
  const order = shares
    .map((s, i) => ({ i, rest: s - Math.floor(s) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    left -= 1;
  }
  return floors;
}

/** NEEDS_REFUND: återbetalning väntar, en del kan ha lämnats ut. */
export function isNeedsRefund(status: string): boolean {
  return status.trim().toUpperCase() === "NEEDS_REFUND";
}

/** Betalsättet "simulated": ett testköp i Vndy (ingen riktig intäkt). */
export function isSimulatedPayment(tx: Pick<VndyTransaction, "paymentMethod">): boolean {
  return (tx.paymentMethod ?? "").trim().toLowerCase() === "simulated";
}

/**
 * Styckpriset (öre, efter kampanj) per vara i köpet. Riktiga Vndy skickar finalPrice som
 * radens summa (pris × antal); ett äldre svar (och ett med bara ett pack per vara) har
 * styckpriset. Vilket det är avgörs av totalAmount när bara en tolkning stämmer, annars per
 * vara: ett finalPrice över styckpriset för flera pack är radens summa (en kampanj höjer
 * aldrig priset).
 */
export function vndyUnitPrices(tx: Pick<VndyTransaction, "items" | "totalOre">): number[] {
  const items = tx.items;
  const asLine = items.reduce(
    (sum, i) => sum + (i.finalPriceOre ?? (i.priceOre ?? 0) * i.quantity),
    0,
  );
  const asUnit = items.reduce(
    (sum, i) => sum + (i.finalPriceOre ?? i.priceOre ?? 0) * i.quantity,
    0,
  );
  const lineMode =
    asLine === tx.totalOre && asUnit !== tx.totalOre
      ? true
      : asUnit === tx.totalOre && asLine !== tx.totalOre
        ? false
        : null;
  return items.map((i) => {
    const f = i.finalPriceOre;
    if (f === null) return i.priceOre ?? 0;
    if (i.quantity <= 1) return f;
    const line = lineMode ?? (i.priceOre !== null && f > i.priceOre);
    return line ? f / i.quantity : f;
  });
}

interface VndyPack extends Omit<VndySaleUnit, "amountOre"> {
  readonly weight: number;
}

/** Alla pack i köpet i köpets ordning (varorna, sedan packen), med styckpriset som vikt. */
function vndyPacks(tx: VndyTransaction): VndyPack[] {
  const orderedAt = tx.completedAt ?? tx.createdAt;
  const unit = vndyUnitPrices(tx);
  const packs: VndyPack[] = [];
  tx.items.forEach((item, itemIndex) => {
    for (let k = 0; k < item.quantity; k++) {
      packs.push({
        externalId: `${tx.tradeNo}:${itemIndex + 1}:${k + 1}`,
        itemIndex,
        slotNo: item.slotNo,
        productId: item.productId,
        name: (item.name ?? item.productId ?? VNDY_UNKNOWN_PRODUCT).slice(0, 200),
        orderedAt,
        weight: unit[itemIndex] ?? 0,
      });
    }
  });
  return packs;
}

/** Beloppet per pack: totalAmount fördelat efter styckpriset (0 kr för gratis). */
function vndyPackAmounts(tx: VndyTransaction, packs: readonly VndyPack[]): number[] {
  if (classifyVndyStatus(tx.status) === "free") return packs.map(() => 0);
  return splitOre(
    tx.totalOre,
    packs.map((p) => p.weight),
  );
}

/**
 * Pack som lämnades ut i ett NEEDS_REFUND-köp (de första packen i köpets ordning).
 * null = inte NEEDS_REFUND, eller okänt: då väntar köpet på slutstatus.
 *
 * - unitsDelivered (högst packen i köpet).
 * - deliveredAny = false: inget pack kom ut (0).
 * - owedNow (öre som ska betalas tillbaka): det antal N där packen efter de N första kostar
 *   exakt owedNow. Bara när exakt ett N stämmer; annars okänt.
 */
export function vndyDeliveredPart(tx: VndyTransaction): number | null {
  if (!isNeedsRefund(tx.status)) return null;
  const packs = vndyPacks(tx);
  const all = packs.length;
  if (tx.unitsDelivered !== null) return Math.min(tx.unitsDelivered, all);
  if (tx.deliveredAny === false) return 0;
  if (tx.owedOre !== null && tx.owedOre > 0 && all > 0) {
    const amounts = vndyPackAmounts(tx, packs);
    const hits: number[] = [];
    let rest = 0;
    for (let n = all; n >= 0; n--) {
      if (n < all) rest += amounts[n] ?? 0;
      if (rest === tx.owedOre) hits.push(n);
    }
    if (hits.length === 1) {
      const n = hits[0]!;
      // deliveredAny = true men inget pack enligt beloppet: motsägelse, okänt.
      if (tx.deliveredAny === true && n === 0) return null;
      return n;
    }
  }
  return null;
}

/**
 * Orderna (en per pack): alla pack för ett levererat köp, de utlämnade packen för NEEDS_REFUND
 * (vndyDeliveredPart; okänt ger inga). Tom lista för allt annat.
 */
export function vndySaleUnits(tx: VndyTransaction): VndySaleUnit[] {
  const cls = classifyVndyStatus(tx.status);
  const partial = vndyDeliveredPart(tx);
  if (cls !== "sale" && cls !== "free" && partial === null) return [];
  const packs = vndyPacks(tx);
  if (packs.length === 0) return [];
  const amounts = vndyPackAmounts(tx, packs);
  const all = packs.map((p, i): VndySaleUnit => ({
    externalId: p.externalId,
    itemIndex: p.itemIndex,
    slotNo: p.slotNo,
    productId: p.productId,
    name: p.name,
    orderedAt: p.orderedAt,
    amountOre: amounts[i] ?? 0,
  }));
  return partial === null ? all : all.slice(0, partial);
}

/** Betalsättet som det visas i Order. */
export function vndyPaymentMethod(tx: Pick<VndyTransaction, "status" | "paymentMethod">): string {
  if (classifyVndyStatus(tx.status) === "free") return "Gratis (Vndy)";
  const m = (tx.paymentMethod ?? "").trim().toLowerCase();
  const label =
    m === "terminal"
      ? "Kort"
      : m === "swish"
        ? "Swish"
        : m === "cash"
          ? "Kontant"
          : m === "bankid"
            ? "BankID"
            : m === "simulated"
              ? "Testköp"
              : m === ""
                ? "Okänt"
                : m;
  return `${label} (Vndy)`.slice(0, 60);
}
