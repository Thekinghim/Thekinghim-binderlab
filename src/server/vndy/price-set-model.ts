/**
 * Försäljningspriset för en vara i en Vndy-automat: rena regler (price-set-model.test.ts).
 * Servern läser facken i Vndy, skriver och loggar i ./price-set.ts.
 *
 * Priset sätts per vara (Vndys productId) per automat: alla synliga fack med varan i
 * automaten får samma pris. Dolda fack ändras inte (de visas i förhandsvisningen).
 *
 *   - Upp till 1000 kr (100000 öre): fackets pris, ett anrop per fack ("slot").
 *   - Över 1000 kr: planogrammets utkast ("planogram"), bara när utkastet är tomt.
 *
 * Förhandsvisningen ger ett fingeravtryck av planen (facken, gammalt och nytt pris och vägen).
 * "Skicka till Vndy" läser facken igen och skickar inget om fingeravtrycket inte är samma.
 *
 * Varningar (stoppar inte): samma regler som prisvakten (./price-guard-model.ts), med det nya
 * priset i varans fack: under inköpspris eller högst hälften av det vanliga priset.
 */

import { createHash } from "node:crypto";

import { VNDY_MAX_PLANOGRAM_PRICE_ORE, VNDY_MAX_SLOT_PRICE_ORE } from "./client";
import { priceKrText } from "./lane-text";
import { priceFlags, type GuardLane, type PriceGuardRule } from "./price-guard-model";

export { priceKrText };

/** Ett fack som det lästes i Vndy (det som behövs för priset). */
export interface PriceLane {
  readonly slotNo: number;
  readonly productId: string | null;
  readonly name: string | null;
  readonly priceOre: number | null;
  readonly hidden: boolean;
}

export type PriceRoute = "slot" | "planogram";

export interface PriceLaneChange {
  readonly slotNo: number;
  /** Priset i facket nu (öre), null = inget pris. */
  readonly fromOre: number | null;
  readonly toOre: number;
}

export interface PriceWarning {
  readonly rule: PriceGuardRule;
  readonly severity: "critical" | "warning";
  readonly text: string;
}

export interface PricePlan {
  readonly productId: string;
  readonly productName: string | null;
  readonly priceOre: number;
  readonly route: PriceRoute;
  /** Alla synliga fack med varan (också de som redan har priset). */
  readonly lanes: readonly PriceLaneChange[];
  /** Facken som ändras (priset skiljer sig). */
  readonly changes: readonly PriceLaneChange[];
  /** Dolda fack med varan: ändras inte. */
  readonly hiddenSlots: readonly number[];
  /** Inköpspriset (öre), null = saknas. */
  readonly unitCostOre: number | null;
  /** Kvar per pack med det nya priset (öre), null utan inköpspris. */
  readonly marginOre: number | null;
  /** Marginalen i procent av det nya priset (0–100, kan vara negativ). */
  readonly marginPct: number | null;
  readonly warnings: readonly PriceWarning[];
}

export class PricePlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PricePlanError";
  }
}

/** Högst så många fack ändras på en gång (Vndy tar 30 skrivningar per minut). */
export const MAX_PRICE_LANES = 20;

/**
 * Ett pris i kronor som det skrivs ("149", "149,50", "1 299 kr") till öre, eller null när det
 * inte är ett belopp över 0 med högst två decimaler.
 */
export function parsePriceKr(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const t = raw
    .replace(/kr/gi, "")
    .replace(/[\s  ]/g, "")
    .replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [whole = "0", frac = ""] = t.split(".");
  const ore = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return Number.isSafeInteger(ore) && ore > 0 ? ore : null;
}

/** Vägen till Vndy för priset. */
export function priceRoute(priceOre: number): PriceRoute {
  return priceOre <= VNDY_MAX_SLOT_PRICE_ORE ? "slot" : "planogram";
}

const kr = priceKrText;

/**
 * Planen för ett nytt pris på varan i automaten. `unitCostOre`: titelns inköpspris (öre),
 * `otherPrices`: titelns priser i organisationens andra automater (för "långt under vanligt
 * pris"). Kastar PricePlanError när priset inte går att sätta.
 */
export function planVndyPrice(input: {
  readonly lanes: readonly PriceLane[];
  readonly productId: string;
  readonly priceOre: number;
  readonly titleId: string | null;
  readonly unitCostOre: number | null;
  readonly otherPrices: readonly number[];
}): PricePlan {
  const { priceOre, productId } = input;
  if (!Number.isSafeInteger(priceOre) || priceOre < 1) {
    throw new PricePlanError("Skriv ett pris över 0 kr.");
  }
  if (priceOre > VNDY_MAX_PLANOGRAM_PRICE_ORE) {
    throw new PricePlanError(`Priset får vara högst ${kr(VNDY_MAX_PLANOGRAM_PRICE_ORE)}.`);
  }
  const withProduct = input.lanes.filter((l) => l.productId === productId);
  const visible = withProduct.filter((l) => !l.hidden).sort((a, b) => a.slotNo - b.slotNo);
  if (visible.length === 0) {
    throw new PricePlanError("Varan finns inte i något synligt fack i automaten.");
  }
  if (visible.length > MAX_PRICE_LANES) {
    throw new PricePlanError(`Varan finns i fler än ${MAX_PRICE_LANES} fack. Ändra priset i Vndy.`);
  }
  const lanes = visible.map((l) => ({ slotNo: l.slotNo, fromOre: l.priceOre, toOre: priceOre }));
  const cost =
    input.unitCostOre !== null && Number.isSafeInteger(input.unitCostOre) && input.unitCostOre > 0
      ? input.unitCostOre
      : null;
  const warnings: PriceWarning[] = [];
  if (input.titleId !== null) {
    // Prisvaktens regler med det nya priset i varans fack (och de andra facken som de är).
    const guardLanes: GuardLane[] = input.lanes.map((l) => ({
      slotNo: l.slotNo,
      productId: l.productId,
      titleId: l.productId === productId ? input.titleId : null,
      priceOre: l.productId === productId && !l.hidden ? priceOre : l.priceOre,
      hidden: l.hidden,
    }));
    const flags = priceFlags(
      guardLanes,
      cost !== null ? new Map([[input.titleId, cost]]) : new Map(),
      new Map([[input.titleId, input.otherPrices]]),
      new Map(),
    );
    const flag = flags.find((f) => f.productId === productId);
    if (flag?.rule === "under_inkop") {
      warnings.push({
        rule: "under_inkop",
        severity: flag.severity,
        text:
          flag.severity === "critical"
            ? `Under halva inköpspriset (${kr(flag.unitCostOre ?? 0)}). Prisvakten larmar.`
            : `Under inköpspriset (${kr(flag.unitCostOre ?? 0)}). Prisvakten larmar.`,
      });
    } else if (flag?.rule === "langt_under") {
      warnings.push({
        rule: "langt_under",
        severity: "warning",
        text: `Högst hälften av det vanliga priset (${kr(flag.refPriceOre ?? 0)}). Prisvakten larmar.`,
      });
    }
  }
  const marginOre = cost !== null ? priceOre - cost : null;
  return {
    productId,
    productName: visible[0]?.name ?? null,
    priceOre,
    route: priceRoute(priceOre),
    lanes,
    changes: lanes.filter((l) => l.fromOre !== priceOre),
    hiddenSlots: withProduct.filter((l) => l.hidden).map((l) => l.slotNo),
    unitCostOre: cost,
    marginOre,
    marginPct: marginOre !== null ? Math.round((marginOre / priceOre) * 1000) / 10 : null,
    warnings,
  };
}

/**
 * Fingeravtrycket av planen: automaten, varan, vägen och facken med gammalt och nytt pris.
 * Ändras något i Vndy efter förhandsvisningen blir det ett annat.
 */
export function pricePlanFingerprint(machineId: string, plan: PricePlan): string {
  const stable = {
    machineId,
    productId: plan.productId,
    priceOre: plan.priceOre,
    route: plan.route,
    lanes: plan.lanes.map((l) => [l.slotNo, l.fromOre, l.toOre]),
    hidden: plan.hiddenSlots,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 32);
}

/** Idempotency-Key för ett fack: ändringens id, facket och priset (8–128 tecken). */
export function vndyPriceKey(changeId: string, slotNo: number, priceOre: number): string {
  return `bp_${changeId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32)}_${slotNo}_${priceOre}`;
}

/** Idempotency-Key för planogrammets utkast ("stage" eller "apply"). */
export function vndyDraftKey(changeId: string, step: "stage" | "apply"): string {
  return `bpd_${changeId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32)}_${step}`;
}
