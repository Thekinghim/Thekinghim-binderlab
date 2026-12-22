/**
 * Vndys köp till order (rena funktioner, docs/vndy-api.md).
 *
 * - En order per pack: ett köp (tradeNo) kan ha flera varor (items) och varje vara ett antal.
 *   Orderns id hos oss är `<tradeNo>:<vara>:<pack>` (från 1), unikt per datakälla.
 * - Beloppet: Vndys totalAmount (efter rabatt) i öre, fördelat på packen efter vad de kostade.
 *   finalPrice är RADENS pris (alla pack av varan, efter kampanj), price är styckpriset. Radens
 *   pris delas därför på antalet. Summan blir alltid totalAmount.
 * - Tiden: när köpet avslutades (completedAt), annars när det skapades (createdAt). Vndys
 *   tider är sekunder i UTC; affärsdagen räknas i organisationens tidszon av databasen.
 * - Betalda köp räknas (DISPENSED, COMPLETED, och FREE_VEND_DISPENSED för 0 kr). NEEDS_REFUND
 *   (kortet drogs men en vara fastnade) räknas också med hela beloppet: kunden har betalt.
 *   Betalar Vndy tillbaka (REFUNDED, CHARGE_VOIDED) markeras orderna som återbetalda
 *   (./import.ts). Köp som väntar (betalning, utlämning) läses om tills de är klara.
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
  // Pengar dragna, återbetalning väntar (en vara kom kanske inte ut). Ägarens regel: kunden har
  // betalt, så köpet räknas som försäljning med hela beloppet. Betalar Vndy tillbaka
  // (REFUNDED, CHARGE_VOIDED) markeras orderna som återbetalda (./import.ts).
  NEEDS_REFUND: "sale",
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

/**
 * Pack som lämnades ut i ett NEEDS_REFUND-köp (Vndys unitsDelivered, högst packen i köpet).
 * null = inte NEEDS_REFUND, eller okänt (fältet saknas).
 */
export function vndyDeliveredPart(tx: VndyTransaction): number | null {
  if (!isNeedsRefund(tx.status) || tx.unitsDelivered === null) return null;
  const all = tx.items.reduce((sum, i) => sum + i.quantity, 0);
  return Math.min(tx.unitsDelivered, all);
}

/** Betalsättet "simulated": ett testköp i Vndy (ingen riktig intäkt). */
export function isSimulatedPayment(tx: Pick<VndyTransaction, "paymentMethod">): boolean {
  return (tx.paymentMethod ?? "").trim().toLowerCase() === "simulated";
}

/**
 * Orderna (en per pack) för ett betalt köp, även NEEDS_REFUND (hela köpet, oavsett
 * unitsDelivered). Tom lista för allt annat.
 */
export function vndySaleUnits(tx: VndyTransaction): VndySaleUnit[] {
  const cls = classifyVndyStatus(tx.status);
  if (cls !== "sale" && cls !== "free") return [];
  const orderedAt = tx.completedAt ?? tx.createdAt;
  const units: Omit<VndySaleUnit, "amountOre">[] = [];
  const weights: number[] = [];
  tx.items.forEach((item, itemIndex) => {
    for (let k = 0; k < item.quantity; k++) {
      units.push({
        externalId: `${tx.tradeNo}:${itemIndex + 1}:${k + 1}`,
        itemIndex,
        slotNo: item.slotNo,
        productId: item.productId,
        name: (item.name ?? item.productId ?? VNDY_UNKNOWN_PRODUCT).slice(0, 200),
        orderedAt,
      });
      weights.push(
        item.finalPriceOre !== null ? item.finalPriceOre / item.quantity : (item.priceOre ?? 0),
      );
    }
  });
  if (units.length === 0) return [];
  const amounts = cls === "free" ? units.map(() => 0) : splitOre(tx.totalOre, weights);
  return units.map((u, i) => ({ ...u, amountOre: amounts[i] ?? 0 }));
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
