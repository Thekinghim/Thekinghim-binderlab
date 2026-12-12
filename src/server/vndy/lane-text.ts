/**
 * Texterna för facken i en Vndy-automat (automatens sida, Fyll på, Att göra). Rena
 * funktioner (lane-text.test.ts). Priser skrivs bara när `showPrices` är sant (ägare, admin).
 */

import { formatInt, formatSek, NBSP } from "@/lib/format";

import type { LaneEventKind, LaneEventSource, VndyCountStatus } from "./lane-model";

export const COUNT_STATUS_LABEL: Record<VndyCountStatus, string> = {
  raknat: "Räknat",
  uppskattat: "Uppskattat",
  behover_raknas: "Behöver räknas",
};

export const LANE_SOURCE_LABEL: Record<LaneEventSource, string> = {
  binderlab: "Binderlab",
  kop: "Köp",
  utanfor: "Utanför Binderlab",
};

export interface LaneEventTextInput {
  readonly kind: LaneEventKind;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly oldPriceOre: number | null;
  readonly newPriceOre: number | null;
  readonly oldFlag: boolean | null;
  readonly newFlag: boolean | null;
  readonly oldQuantity: number | null;
  readonly newQuantity: number | null;
  readonly tradeNo: string | null;
}

/** Ett pris i öre som text: "149 kr", "149,50 kr", "1 299 kr" (öre visas bara när de finns). */
export function priceKrText(ore: number): string {
  const whole = Math.trunc(Math.abs(ore) / 100);
  const rest = Math.abs(ore) % 100;
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
  return `${ore < 0 ? "−" : ""}${grouped}${rest ? `,${String(rest).padStart(2, "0")}` : ""}\u00a0kr`;
}

const kr = (ore: number | null) => (ore === null ? "inget pris" : formatSek(ore / 100));
const name = (n: string | null) => (n && n.trim() !== "" ? n.trim() : "ingen vara");
const packs = (n: number | null) => (n === null ? "?" : `${formatInt(n)}${NBSP}st`);

/** "Pris 799 kr → 29 kr", "Vara Pokémon 151 → Toploader" … */
export function laneEventText(e: LaneEventTextInput, showPrices: boolean): string {
  switch (e.kind) {
    case "vara": {
      const base = `Vara ${name(e.oldName)} → ${name(e.newName)}`;
      return showPrices && e.oldPriceOre !== e.newPriceOre
        ? `${base} (pris ${kr(e.oldPriceOre)} → ${kr(e.newPriceOre)})`
        : base;
    }
    case "pris":
      return showPrices ? `Pris ${kr(e.oldPriceOre)} → ${kr(e.newPriceOre)}` : "Priset ändrades";
    case "dold":
      return e.newFlag ? "Dolt i Vndy" : "Visas igen i Vndy";
    case "tillganglig":
      return e.newFlag ? "Tillgängligt igen" : "Inte tillgängligt";
    case "antal":
      return `Antal ${packs(e.oldQuantity)} → ${packs(e.newQuantity)}`;
    case "nytt":
      return `Nytt fack: ${name(e.newName)}${showPrices && e.newPriceOre !== null ? `, ${kr(e.newPriceOre)}` : ""}`;
    case "borttaget":
      return `Facket togs bort (${name(e.oldName)})`;
    case "kop_avbrutet":
      return `Köpet ${e.tradeNo ?? ""} blev inte helt utlämnat – räkna facket`.replace("  ", " ");
  }
}

/** "Räkna fack 51 i BL-007", "Räkna fack 51, 52 och 53 i BL-007". */
export function countTodoTitle(code: string, slotNos: readonly number[]): string {
  const list = [...slotNos].sort((a, b) => a - b).map((n) => formatInt(n));
  const joined =
    list.length <= 1
      ? (list[0] ?? "")
      : `${list.slice(0, -1).join(", ")} och ${list[list.length - 1]}`;
  return `Räkna fack ${joined} i ${code}`;
}

/**
 * Prisvaktens märke på automatens sida (bara ägare och admin får beloppen):
 * "Under inköpspris (kostar 600 kr)", "Långt under vanligt pris (brukar vara 799 kr)".
 */
export function priceFlagText(flag: {
  readonly rule: "under_inkop" | "langt_under";
  readonly unitCostOre: number | null;
  readonly refPriceOre: number | null;
}): string {
  if (flag.rule === "under_inkop") {
    return flag.unitCostOre === null
      ? "Under inköpspris"
      : `Under inköpspris (kostar ${formatSek(flag.unitCostOre / 100)})`;
  }
  return flag.refPriceOre === null
    ? "Långt under vanligt pris"
    : `Långt under vanligt pris (brukar vara ${formatSek(flag.refPriceOre / 100)})`;
}
