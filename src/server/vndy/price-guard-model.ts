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

import { commonSalePrice } from "@/domain";

export type PriceGuardRule = "under_inkop" | "langt_under";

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

/** Godkänt för exakt den här varan och det här priset? */
export function ackMatches(lane: GuardLane, ack: PriceAck | undefined): boolean {
  return (
    ack !== undefined &&
    lane.productId !== null &&
    lane.priceOre !== null &&
    ack.productId === lane.productId &&
    ack.priceOre === lane.priceOre
  );
}

const validPrice = (p: number | null | undefined): p is number =>
  typeof p === "number" && Number.isSafeInteger(p) && p >= 0;

/**
 * Facken som säljer under inköpspriset eller långt under det vanliga priset.
 * `otherPrices`: titelns priser i organisationens andra automater (öre).
 */
export function priceFlags(
  lanes: readonly GuardLane[],
  unitCostByTitle: ReadonlyMap<string, number>,
  otherPrices: ReadonlyMap<string, readonly number[]>,
  acks: ReadonlyMap<number, PriceAck>,
): PriceFlag[] {
  const out: PriceFlag[] = [];
  const priced = lanes.filter(
    (l): l is GuardLane & { productId: string; titleId: string; priceOre: number } =>
      !l.hidden && l.productId !== null && l.titleId !== null && validPrice(l.priceOre),
  );
  for (const lane of priced) {
    if (ackMatches(lane, acks.get(lane.slotNo))) continue;
    const costRaw = unitCostByTitle.get(lane.titleId);
    const cost = validPrice(costRaw) && costRaw > 0 ? costRaw : null;
    const sameMachine = priced
      .filter((o) => o.slotNo !== lane.slotNo && o.titleId === lane.titleId)
      .map((o) => o.priceOre);
    const ref =
      commonSalePrice([...(otherPrices.get(lane.titleId) ?? []), ...sameMachine])?.priceOre ?? null;
    const base = {
      slotNo: lane.slotNo,
      productId: lane.productId,
      titleId: lane.titleId,
      priceOre: lane.priceOre,
      unitCostOre: cost,
      refPriceOre: ref,
    };
    if (cost !== null && lane.priceOre < cost) {
      out.push({
        ...base,
        rule: "under_inkop",
        severity: lane.priceOre * 2 < cost ? "critical" : "warning",
      });
    } else if (ref !== null && lane.priceOre * 2 <= ref) {
      out.push({ ...base, rule: "langt_under", severity: "warning" });
    }
  }
  return out.sort((a, b) => a.slotNo - b.slotNo);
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
