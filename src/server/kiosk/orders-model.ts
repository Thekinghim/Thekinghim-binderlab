/**
 * Automatens köp (OrderEntry från appen) → order. Ren modell, inga anrop: vilka pack som blir
 * order, beloppen per pack, ordernumret och referensen. Används av ./orders.ts (projektionen).
 *
 * - Testköp (simulatorn, TEST_OK, TEST_FAILED) blir aldrig order: simulatorns lager är inte
 *   riktigt, och ett testköp med test_purchase_at skulle ändå dra lagret.
 * - Ett köp med ett pack (OK, inga varor): en order från slotCode och priceOre.
 * - En kundvagn (OK, NEEDS_REVIEW, REFUND_APPROVED, NO_REFUND): en order per pack som är
 *   DELIVERED eller UNCERTAIN. Ett osäkert pack räknas som sålt (ägarens beslut); en senare
 *   räkning rättar lagret och en godkänd återbetalning blir ett kundärende.
 * - FAILED, CANCELLED, VOIDED: inga order.
 * - PENDING och APPROVED är inte slutliga och skickas inte av appen; kommer de ändå blir de
 *   inga order.
 *
 * Belopp: priceOre per pack. Har köpet paidOre (kundvagn) fördelas det betalda beloppet på
 * alla betalda pack efter deras pris (splitOre, som Vndy), så att en rabatt eller avrundning
 * hamnar rätt; packen som blir order får sin andel.
 */

import { z } from "zod";

import { splitOre } from "@/server/vndy/parse";

export const ORDER_RESULTS = [
  "PENDING",
  "APPROVED",
  "OK",
  "FAILED",
  "CANCELLED",
  "TEST_OK",
  "TEST_FAILED",
  "VOIDED",
  "NEEDS_REVIEW",
  "REFUND_APPROVED",
  "NO_REFUND",
] as const;

export type OrderResult = (typeof ORDER_RESULTS)[number];

/** Utfallen som sparas (de slutliga). */
export type FinalOrderResult = Exclude<OrderResult, "PENDING" | "APPROVED">;

const MAX_ORE = 9_999_900;
const slotCode = z.string().regex(/^[A-Z][0-9]{1,2}$/, "Ogiltigt fack.");
const ore = z.number().int().min(0).max(100_000_000);

export const orderItemSchema = z.object({
  code: slotCode,
  name: z.string().max(200).default(""),
  priceOre: z.number().int().min(0).max(MAX_ORE),
  result: z.string().max(40),
});

/** Ett köp som appen skickar i en `order`-händelse (OrderEntry + quantityAfter). */
export const orderEntrySchema = z.object({
  id: z.string().min(1, "Köpet saknar id.").max(80),
  startedMs: z.number().int().min(0).max(4_102_444_800_000),
  timestampMs: z.number().int().min(0).max(4_102_444_800_000),
  slotCode: slotCode,
  name: z.string().max(200).default(""),
  priceOre: z.number().int().min(0).max(MAX_ORE),
  result: z.enum(ORDER_RESULTS, { message: "Okänt utfall." }),
  fault: z.string().max(300).nullable().optional(),
  mode: z.enum(["SIMULATOR", "REAL"], { message: "Okänt läge." }),
  units: z.number().int().min(0).max(999).nullable().optional(),
  items: z.array(orderItemSchema).max(50).nullable().optional(),
  paidOre: ore.nullable().optional(),
  deliveredOre: ore.nullable().optional(),
  refundOre: ore.nullable().optional(),
  decidedMs: z.number().int().min(0).max(4_102_444_800_000).nullable().optional(),
  /** Nayax transaktions-id, om appen har det (för avstämningen mot Nayax). */
  nayaxTransactionId: z.string().trim().min(1).max(100).nullable().optional(),
  quantityAfter: z.record(z.string(), z.number().int().min(0).max(999)).optional(),
});

export type OrderEntry = z.infer<typeof orderEntrySchema>;

/** Referensen som kunden ser (samma som appens OrderEntry.referenceOf). */
export function referenceOf(id: string): string {
  const r = id
    .replace(/[^\p{L}\p{N}]/gu, "")
    .slice(0, 6)
    .toUpperCase();
  return r || "?";
}

/** Testköp: simulatorn eller ett testutfall. */
export function isTestEntry(e: Pick<OrderEntry, "mode" | "result">): boolean {
  return e.mode === "SIMULATOR" || e.result === "TEST_OK" || e.result === "TEST_FAILED";
}

/** Slutligt utfall (PENDING och APPROVED är det inte). */
export function isFinal(result: OrderResult): result is FinalOrderResult {
  return result !== "PENDING" && result !== "APPROVED";
}

/** Utfall där packen som lämnade automaten (eller kanske gjorde det) blir order. */
const SOLD_RESULTS: ReadonlySet<OrderResult> = new Set([
  "OK",
  "NEEDS_REVIEW",
  "REFUND_APPROVED",
  "NO_REFUND",
]);

/** Packets utfall som räknas som sålt. */
const SOLD_ITEMS: ReadonlySet<string> = new Set(["DELIVERED", "UNCERTAIN"]);

export interface OrderUnit {
  /** Packets plats i köpet (0 för ett köp med ett pack). */
  readonly index: number;
  /** Ordernumret: "<köpets id>:<plats>" (stabilt: samma köp igen ger samma order). */
  readonly externalId: string;
  readonly slotCode: string;
  readonly name: string;
  readonly priceOre: number;
  readonly amountOre: number;
  /** Packet kom kanske inte ut (UNCERTAIN). */
  readonly uncertain: boolean;
}

/** Ordernumret för ett pack i köpet. */
export function unitExternalId(orderRef: string, index: number): string {
  return `${orderRef}:${index}`;
}

/** Packen som blir order (tomt för testköp och köp utan utlämnat pack). */
export function unitsToOrder(e: OrderEntry): OrderUnit[] {
  if (isTestEntry(e) || !SOLD_RESULTS.has(e.result)) return [];
  const items = e.items ?? [];
  if (items.length === 0) {
    return [
      {
        index: 0,
        externalId: unitExternalId(e.id, 0),
        slotCode: e.slotCode,
        name: e.name,
        priceOre: e.priceOre,
        amountOre:
          e.paidOre !== null && e.paidOre !== undefined && e.result === "OK"
            ? e.paidOre
            : e.priceOre,
        uncertain: e.result !== "OK",
      },
    ];
  }
  const shares =
    e.paidOre !== null && e.paidOre !== undefined
      ? splitOre(
          e.paidOre,
          items.map((i) => i.priceOre),
        )
      : items.map((i) => i.priceOre);
  const out: OrderUnit[] = [];
  items.forEach((item, index) => {
    if (!SOLD_ITEMS.has(item.result)) return;
    out.push({
      index,
      externalId: unitExternalId(e.id, index),
      slotCode: item.code,
      name: item.name,
      priceOre: item.priceOre,
      amountOre: shares[index] ?? item.priceOre,
      uncertain: item.result === "UNCERTAIN",
    });
  });
  return out;
}

/** "2 av 3 levererade" (bara säkert levererade räknas som levererade). */
export function deliveredText(items: readonly { result: string }[]): string {
  const delivered = items.filter((i) => i.result === "DELIVERED").length;
  return `${delivered} av ${items.length} levererade`;
}

/** Att återbetala om ägaren godkänner: refundOre, annars de osäkra och ej levererade packen. */
export function suggestedRefundOre(e: {
  readonly refundOre: number | null;
  readonly paidOre: number | null;
  readonly deliveredOre: number | null;
  readonly items: readonly { priceOre: number; result: string }[];
}): number {
  if (e.refundOre !== null) return e.refundOre;
  if (e.paidOre !== null && e.deliveredOre !== null) return Math.max(0, e.paidOre - e.deliveredOre);
  return e.items.filter((i) => i.result !== "DELIVERED").reduce((sum, i) => sum + i.priceOre, 0);
}
