/**
 * Prisvakten för Vndy-fack: rena regler (price-guard-model.test.ts). Servern läser facken,
 * inköpspriserna och godkännandena i ./price-guard.ts.
 *
 * Ett fack granskas när det inte är dolt, har en vara och ett pris, och varan är kopplad till
 * en titel. Antalet spelar ingen roll: ett nollat eller påfyllt fack ändrar aldrig vakten.
 *
 *   under_inkop   priset < titelns inköpspris (öre mot öre). Kritiskt när priset är under
 *                 halva inköpspriset, annars en varning.
 *   langt_under   bara när regel 1 inte gäller: priset är högst hälften av titelns vanliga
 *                 pris (det vanligaste priset i organisationens andra automater och i
 *                 automatens andra fack med samma titel). Varning.
 *
 * Saknas både inköpspris och vanligt pris larmar vakten inte. Ett fack som ägaren har godkänt
 * ("OK, avsiktligt") med samma vara och samma pris hoppas över; byts varan eller priset
 * granskas facket igen. Vndy visar inte kampanjpriser i facken, så kampanjer kan inte
 * räknas bort här: godkänn priset i stället.
 */

import {
  guardAckMatches,
  guardFlags,
  type GuardAck,
  type GuardRule,
  type GuardSlot,
} from "@/domain/price-guard";

export type PriceGuardRule = GuardRule;

export interface GuardLane {
  readonly slotNo: number;
  readonly productId: string | null;
  readonly titleId: string | null;
  readonly priceOre: number | null;
  readonly hidden: boolean;
}

export interface PriceAck {
  readonly slotNo: number;
  readonly productId: string;
  readonly priceOre: number;
}

export interface PriceFlag {
  readonly slotNo: number;
  readonly productId: string;
  readonly titleId: string;
  readonly priceOre: number;
  readonly rule: PriceGuardRule;
  readonly severity: "critical" | "warning";
  /** Inköpspriset (öre), null = saknas. */
  readonly unitCostOre: number | null;
  /** Det vanliga priset (öre), null = saknas. */
  readonly refPriceOre: number | null;
}

/** Facket som det gemensamma regelverket ser det (src/domain/price-guard.ts). */
function toGuardSlot(l: GuardLane): GuardSlot {
  return {
    slotKey: String(l.slotNo),
    productKey: l.productId,
    titleId: l.titleId,
    priceOre: l.priceOre,
    hidden: l.hidden,
  };
}

/** Godkänt för exakt den här varan och det här priset? */
export function ackMatches(lane: GuardLane, ack: PriceAck | undefined): boolean {
  return guardAckMatches(
    toGuardSlot(lane),
    ack ? { slotKey: String(ack.slotNo), productKey: ack.productId, priceOre: ack.priceOre } : undefined,
  );
}

/**
 * Facken som säljer under inköpspriset eller långt under det vanliga priset (reglerna i
 * src/domain/price-guard.ts, med facknumret som nyckel).
 * `otherPrices`: titelns priser i organisationens andra automater (öre).
 */
export function priceFlags(
  lanes: readonly GuardLane[],
  unitCostByTitle: ReadonlyMap<string, number>,
  otherPrices: ReadonlyMap<string, readonly number[]>,
  acks: ReadonlyMap<number, PriceAck>,
): PriceFlag[] {
  const slotNoByKey = new Map(lanes.map((l) => [String(l.slotNo), l.slotNo]));
  const guardAcks = new Map<string, GuardAck>(
    [...acks.values()].map((a) => [
      String(a.slotNo),
      { slotKey: String(a.slotNo), productKey: a.productId, priceOre: a.priceOre },
    ]),
  );
  return guardFlags(lanes.map(toGuardSlot), unitCostByTitle, otherPrices, guardAcks)
    .map(
      (f): PriceFlag => ({
        slotNo: slotNoByKey.get(f.slotKey) ?? Number(f.slotKey),
        productId: f.productKey,
        titleId: f.titleId,
        priceOre: f.priceOre,
        rule: f.rule,
        severity: f.severity,
        unitCostOre: f.unitCostOre,
        refPriceOre: f.refPriceOre,
      }),
    )
    .sort((a, b) => a.slotNo - b.slotNo);
}

/** Larmets nyckel: en per fack i automaten. */
export function priceGuardKey(machineId: string, slotNo: number): string {
  return `price_guard:${machineId}:${slotNo}`;
}

/** Automatens sida, fliken Lager, vid facket (sidan byter id:t mot automatens kod). */
export function priceGuardLink(machineId: string, slotNo: number): string {
  return `/automater/${encodeURIComponent(machineId)}?vy=lager#fack-${slotNo}`;
}

/**
 * Larmets rubrik. Läsaren ser systemlarmen, så rubriken och texten säger bara att priset
 * avviker: inga belopp och inget om inköpspriset. Varför (under inköpspris eller långt under
 * vanligt pris) står bara på automatens sida, för ägare och admin. Regeln ger bara
 * allvarlighetsgraden.
 */
export function priceGuardTitle(code: string, slotNo: number): string {
  return `Fack ${slotNo} i ${code}: priset i Vndy avviker – kontrollera`;
}

export function priceGuardDetail(): string {
  return "Priset i Vndy avviker. Kontrollera facket på automatens sida: ändra priset där (Priser i Vndy) eller tryck OK, avsiktligt.";
}

export const PRICE_GUARD_RULE =
  "Prisvakten: priset i ett Vndy-fack avviker. Stängs när priset eller varan ändras, eller när ägaren trycker OK, avsiktligt.";
