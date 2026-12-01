/**
 * Målandel för butikerna: vad som ska göras per titel (ren logik, utan databas). Uträkningen
 * av priset står i @/domain/customer-price-target; här väljs priset i automaten och avtalets
 * andel per titel, och det avgörs om pris mot kund ska ändras i dag.
 *
 * Vad som räknas (docs/berakningar.md, "Målandel"):
 *  - Titlar som står i en automat (machine_sale_prices) eller finns i vårt lager.
 *  - Bara automater i en butik med vinstdelning i dag (profit_after_costs, andel över 0,
 *    utan VMB före delningen). Priset är det flest av de automaterna har, andelen likaså.
 *  - Inköpspriset som gäller i dag. Pris mot kund jämförs i hela kronor med det som gäller.
 *  - Är dagens prisperiod daterad i dag skrivs pris mot kund på den; annars läggs en ny
 *    prisperiod i dag med samma inköpspris. Äldre perioder ändras aldrig.
 */

import { commonSalePrice, targetCustomerPrice, targetText, type Bp, type IsoDate } from "@/domain";

export interface TitleTargetInput {
  readonly titleId: string;
  readonly name: string;
  /** Prisperioden som gäller i dag, eller null utan inköpspris. */
  readonly current: {
    readonly id: string;
    readonly validFrom: IsoDate;
    readonly unitCostOre: number;
    readonly customerPriceOre: number | null;
  } | null;
  /** Priset i varje automat där titeln står, med butikens avtal i dag. */
  readonly machines: readonly {
    readonly machineId: string;
    readonly priceOre: number;
    /** Avtalets andel när butiken har vinstdelning (utan VMB före), annars null. */
    readonly commissionBp: number | null;
  }[];
  /** Titeln finns i vårt lager (inte bara i automaterna). */
  readonly inStock: boolean;
}

export type TargetSkip =
  "no_sale_price" | "no_purchase_price" | "no_profit_split" | "target_too_high" | "bad_input";

export interface TitleTarget {
  readonly titleId: string;
  readonly name: string;
  /** ok = pris mot kund räknat; loss = säljs med förlust (butikens del 0); skip = hoppas över. */
  readonly kind: "ok" | "loss" | "skip";
  readonly skip: TargetSkip | null;
  readonly salePriceOre: number | null;
  readonly commissionBp: number | null;
  /** Pris mot kund som ger målandelen (öre, hela kronor). */
  readonly targetOre: number | null;
  /** Pris mot kund som gäller i dag. */
  readonly currentOre: number | null;
  /** Vad som ska göras i dag. */
  readonly action: "none" | "update" | "insert";
  /** Prisperioden som ändras (update) eller som inköpspriset kommer från (insert). */
  readonly priceId: string | null;
  readonly unitCostOre: number | null;
  /** Olika pris i automaterna / olika andel i butikerna. */
  readonly mixedPrices: boolean;
  readonly mixedCommissions: boolean;
}

/** Planen för titlarna (en rad per titel, sorterad på namnet). */
export function planTargets(
  titles: readonly TitleTargetInput[],
  settings: { readonly targetBp: Bp; readonly cardFeeBp: Bp },
  today: IsoDate,
): TitleTarget[] {
  return titles
    .map((t) => planTitle(t, settings, today))
    .sort((a, b) => a.name.localeCompare(b.name, "sv"));
}

function planTitle(
  t: TitleTargetInput,
  settings: { readonly targetBp: Bp; readonly cardFeeBp: Bp },
  today: IsoDate,
): TitleTarget {
  const splitMachines = t.machines.filter((m) => m.commissionBp !== null && m.commissionBp > 0);
  const price = commonSalePrice(splitMachines.map((m) => m.priceOre));
  const commission = commonSalePrice(splitMachines.map((m) => m.commissionBp!));
  const base = {
    titleId: t.titleId,
    name: t.name,
    salePriceOre:
      price?.priceOre ?? commonSalePrice(t.machines.map((m) => m.priceOre))?.priceOre ?? null,
    commissionBp: commission?.priceOre ?? null,
    currentOre: t.current?.customerPriceOre ?? null,
    unitCostOre: t.current?.unitCostOre ?? null,
    mixedPrices: price?.mixed ?? false,
    mixedCommissions: commission?.mixed ?? false,
  };
  const skip = (reason: TargetSkip): TitleTarget => ({
    ...base,
    kind: "skip",
    skip: reason,
    targetOre: null,
    action: "none",
    priceId: null,
  });
  if (t.machines.length === 0) return skip("no_sale_price");
  if (!t.current) return skip("no_purchase_price");
  if (!price || !commission) return skip("no_profit_split");
  const result = targetCustomerPrice({
    salePriceOre: price.priceOre,
    unitCostOre: t.current.unitCostOre,
    cardFeeBp: settings.cardFeeBp,
    commissionBp: commission.priceOre,
    targetBp: settings.targetBp,
  });
  if (result.kind === "skip") {
    return skip(result.reason === "no_commission" ? "no_profit_split" : result.reason);
  }
  const target = result.customerPriceOre;
  const same = t.current.customerPriceOre === target;
  return {
    ...base,
    kind: result.kind,
    skip: null,
    targetOre: target,
    action: same ? "none" : t.current.validFrom === today ? "update" : "insert",
    priceId: t.current.id,
  };
}

/** Kort text för Inköpspriser om varför en titel inte följer målet. */
export const TARGET_SKIP_TEXT: Record<TargetSkip, string> = {
  no_sale_price: "Står inte i någon automat",
  no_purchase_price: "Saknar inköpspris",
  no_profit_split: "Ingen vinstdelning i butiken",
  target_too_high: "Målet måste vara lägre än avtalets andel",
  bad_input: "Priset går inte att räkna",
};

/** Raden på Inköpspriser för en titel: "Butiken får 33 %" eller en varning. */
export function targetLine(
  t: TitleTarget,
  targetBp: Bp,
  enabled: boolean,
): { tone: "ok" | "warning" | "muted"; text: string } {
  if (t.kind === "skip") {
    return {
      tone: t.skip === "no_sale_price" || t.skip === "no_profit_split" ? "muted" : "warning",
      text: TARGET_SKIP_TEXT[t.skip!],
    };
  }
  if (t.action !== "none") {
    return {
      tone: "warning",
      text: enabled
        ? "Pris mot kund uppdateras vid nästa synk"
        : `Pris mot kund ger inte butiken ${targetText(targetBp)}`,
    };
  }
  if (t.kind === "loss") return { tone: "warning", text: "Säljs med förlust: butiken får 0 kr" };
  // Olika andel i avtalen: butiker med en annan andel får inte målet.
  if (t.mixedCommissions && t.commissionBp !== null) {
    return {
      tone: "warning",
      text: `Olika andel i butikerna, räknat på ${targetText(t.commissionBp)}`,
    };
  }
  const extra = t.mixedPrices ? " (olika pris i automaterna)" : "";
  return { tone: "ok", text: `Butiken får ${targetText(targetBp)}${extra}` };
}
