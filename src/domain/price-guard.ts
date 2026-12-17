/**
 * Prisvakten: rena regler för ett fack med en vara och ett pris, oberoende av plattform.
 * Facket och varan har strängnycklar (Vndy: facknumret och Vndys vara, src/server/vndy/
 * price-guard-model.ts; Egen app: fackkoden "A1" och titeln, src/server/kiosk/price-guard.ts).
 *
 * Ett fack granskas när det inte är dolt, har en vara och ett pris, och varan är kopplad till
 * en titel. Antalet spelar ingen roll.
 *
 *   under_inkop   priset < titelns inköpspris (öre mot öre). Kritiskt när priset är under
 *                 halva inköpspriset, annars en varning.
 *   langt_under   bara när regel 1 inte gäller: priset är högst hälften av titelns vanliga
 *                 pris (det vanligaste priset i organisationens andra automater och i
 *                 automatens andra fack med samma titel). Varning.
 *
 * Saknas både inköpspris och vanligt pris larmar vakten inte. Ett fack som ägaren har godkänt
 * ("OK, avsiktligt") med samma vara och samma pris hoppas över.
 */

import { commonSalePrice } from "./customer-price-target";

export type GuardRule = "under_inkop" | "langt_under";

export interface GuardSlot {
  readonly slotKey: string;
  readonly productKey: string | null;
  readonly titleId: string | null;
  readonly priceOre: number | null;
  readonly hidden: boolean;
}

export interface GuardAck {
  readonly slotKey: string;
  readonly productKey: string;
  readonly priceOre: number;
}

export interface GuardFlag {
  readonly slotKey: string;
  readonly productKey: string;
  readonly titleId: string;
  readonly priceOre: number;
  readonly rule: GuardRule;
  readonly severity: "critical" | "warning";
  /** Inköpspriset (öre), null = saknas. */
  readonly unitCostOre: number | null;
  /** Det vanliga priset (öre), null = saknas. */
  readonly refPriceOre: number | null;
}

/** Godkänt för exakt den här varan och det här priset? */
export function guardAckMatches(slot: GuardSlot, ack: GuardAck | undefined): boolean {
  return (
    ack !== undefined &&
    slot.productKey !== null &&
    slot.priceOre !== null &&
    ack.productKey === slot.productKey &&
    ack.priceOre === slot.priceOre
  );
}

const validPrice = (p: number | null | undefined): p is number =>
  typeof p === "number" && Number.isSafeInteger(p) && p >= 0;

/**
 * Facken som säljer under inköpspriset eller långt under det vanliga priset, i fackens
 * ordning (`order`, annars strängordning). `otherPrices`: titelns priser i organisationens
 * andra automater (öre).
 */
export function guardFlags(
  slots: readonly GuardSlot[],
  unitCostByTitle: ReadonlyMap<string, number>,
  otherPrices: ReadonlyMap<string, readonly number[]>,
  acks: ReadonlyMap<string, GuardAck>,
): GuardFlag[] {
  const out: GuardFlag[] = [];
  const priced = slots.filter(
    (l): l is GuardSlot & { productKey: string; titleId: string; priceOre: number } =>
      !l.hidden && l.productKey !== null && l.titleId !== null && validPrice(l.priceOre),
  );
  for (const slot of priced) {
    if (guardAckMatches(slot, acks.get(slot.slotKey))) continue;
    const costRaw = unitCostByTitle.get(slot.titleId);
    const cost = validPrice(costRaw) && costRaw > 0 ? costRaw : null;
    const sameMachine = priced
      .filter((o) => o.slotKey !== slot.slotKey && o.titleId === slot.titleId)
      .map((o) => o.priceOre);
    const ref =
      commonSalePrice([...(otherPrices.get(slot.titleId) ?? []), ...sameMachine])?.priceOre ?? null;
    const base = {
      slotKey: slot.slotKey,
      productKey: slot.productKey,
      titleId: slot.titleId,
      priceOre: slot.priceOre,
      unitCostOre: cost,
      refPriceOre: ref,
    };
    if (cost !== null && slot.priceOre < cost) {
      out.push({
        ...base,
        rule: "under_inkop",
        severity: slot.priceOre * 2 < cost ? "critical" : "warning",
      });
    } else if (ref !== null && slot.priceOre * 2 <= ref) {
      out.push({ ...base, rule: "langt_under", severity: "warning" });
    }
  }
  return out;
}
