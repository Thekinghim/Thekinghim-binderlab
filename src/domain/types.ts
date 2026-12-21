/**
 * Typer för beräkningslagret.
 *
 * Konventioner (gäller alla moduler i src/domain):
 * - Belopp anges i öre som heltal (`number`, alltid `Number.isSafeInteger`).
 *   Flyttal förekommer aldrig för pengar.
 * - Procentsatser anges i baspunkter (bp): 10 000 bp = 100 %, 2 500 bp = 25 %.
 * - Affärsdatum är strängar 'ÅÅÅÅ-MM-DD' (svensk kalenderdag, utan klockslag
 *   och utan tidszon). Månader är 'ÅÅÅÅ-MM'. Ingen funktion i lagret använder
 *   `Date`, så resultatet är detsamma oavsett processens tidszon.
 * - Alla intervall (perioder, avtal, placeringar) är inklusive i båda ändar:
 *   `to`/`validTo`/`end` är den sista dag som ingår. `null` betyder tills vidare.
 */

/** Affärsdatum 'ÅÅÅÅ-MM-DD' (svensk kalenderdag). */
export type IsoDate = string;

/** Kalendermånad 'ÅÅÅÅ-MM'. */
export type IsoMonth = string;

/** Belopp i öre (heltal). */
export type Ore = number;

/** Baspunkter (heltal), 10 000 = 100 %. */
export type Bp = number;

/** En order (alltid ett pack). Belopp inklusive eventuell moms, så som kunden betalade. */
export interface OrderLine {
  readonly id: string;
  /** Ordernumret i källan (Awish "Order No."). */
  readonly externalId: string;
  readonly titleId: string;
  /** Automaten. `null` om källans automat ännu inte är kopplad. */
  readonly machineId: string | null;
  /** Affärsdatum i Europe/Stockholm. */
  readonly businessDate: IsoDate;
  /** Betalt belopp inklusive moms, i öre. */
  readonly amountOre: Ore;
}

/** Inköpspris per order (= per pack) för en titel, giltigt från och med `validFrom`. */
export interface PurchasePrice {
  readonly titleId: string;
  readonly unitCostOre: Ore;
  readonly validFrom: IsoDate;
  /**
   * Pris mot kund per pack (leverantörens högre listpris), samma prisperiod. Läses BARA av
   * butikens andel vid vinstdelning från `CUSTOMER_PRICE_SHARE_FROM` (profit-split.ts):
   * andelen räknas då på detta pris i stället för vårt inköpspris. Saknas/null = inget pris
   * mot kund (andelen räknas på `unitCostOre`).
   */
  readonly customerPriceOre?: Ore | null;
}

/**
 * Avtal med en butik. Minst en av provision och hyra är normalt satt; `null` räknas som 0.
 * `validTo` är sista giltiga dag (inklusive), `null` = tills vidare.
 */
export interface StoreAgreement {
  readonly storeId: string;
  readonly validFrom: IsoDate;
  readonly validTo: IsoDate | null;
  /**
   * Andel i bp. Med `commissionBase` 'net_excl_vat' (standard när fältet saknas): provision
   * på nettointäkten per order. Med 'profit_after_costs': butikens andel av vinsten efter
   * kostnader, räknad per butik och månad (profit-split.ts).
   */
  readonly commissionBp: Bp | null;
  /** Månadshyra i öre. Delmånad räknas per dag. */
  readonly monthlyRentOre: Ore | null;
  /** Vad andelen räknas på. Saknas = 'net_excl_vat'. */
  readonly commissionBase?: CommissionBase;
  /** Vinstdelning med förlust: 'zero' (butiken får 0, standard) eller 'proportional'. */
  readonly lossTreatment?: LossTreatment;
  /**
   * Vinstdelning: dra av VMB-moms från vinsten före delningen (profit-split.ts). Saknas =
   * falskt: utan VMB som standard, valet slås på per avtal.
   */
  readonly vmbBeforeSplit?: boolean;
}

/** Underlaget för butikens andel. */
export type CommissionBase = "net_excl_vat" | "profit_after_costs";

/** Vinstdelning när vinsten är negativ. */
export type LossTreatment = "zero" | "proportional";

/** Var en automat stod. `to` är sista dagen (inklusive), `null` = står kvar. */
export interface Placement {
  readonly machineId: string;
  readonly storeId: string;
  readonly from: IsoDate;
  readonly to: IsoDate | null;
}

/** Kortavgiften från och med en dag. */
export interface CardFeeRate {
  readonly validFrom: IsoDate;
  readonly cardFeeBp: Bp;
}

/** Organisationens inställningar. */
export interface Settings {
  /** Momssats i bp (0 i dag). Beloppen i orderna antas inkludera momsen. */
  readonly vatRateBp: Bp;
  /**
   * Kortavgift i bp på beloppet inklusive moms: satsen som gäller i dag, och den enda
   * satsen när `cardFeeRates` saknas eller är tom.
   */
  readonly cardFeeBp: Bp;
  /**
   * Kortavgiften med startdatum, stigande. En order får satsen på den sista raden med
   * `validFrom` <= orderns dag; före första raden gäller den första (grundsatsen). Saknas
   * listan gäller `cardFeeBp` alla datum. Se `cardFeeBpOn` i economics.ts.
   */
  readonly cardFeeRates?: readonly CardFeeRate[];
  /**
   * Vinstmarginalbeskattning (VMB): vår vinst bär VMB-moms (ledger.ts). Gäller bara när
   * momssatsen är 0 (annars är momsen redan dragen från intäkten). Standard: av. Sätts av
   * vyknappen "Med VMB" (?vmb=1, loadDomainInputFor `vmb`), inte av organisationen; bokföringen
   * följer "VMB i bokföringen" (standard av) oberoende av den.
   */
  readonly vmb?: boolean;
  /**
   * Om butikernas andel (provision, vinstdelning och hyra, `compensationOre`) dras från vår
   * vinst. Sätts av vyn (loadDomainInputFor `storeShare`): i panelen är vår vinst och
   * marginal FÖRE butikernas andel, och andelen dras bara med knappen "Visa butikernas andel"
   * eller när en butik är vald. Utelämnad = dras (`storeShareDeducted`), så avräkningar,
   * rapporter, bokföring och portalen, som bygger inställningarna själva, räknar som förut.
   * Andelen i sig (per butik och avtal, ledger.ts) räknas alltid likadant.
   */
  readonly deductStoreShare?: boolean;
}

/** Period av hela affärsdagar, båda ändar inräknade. */
export interface Period {
  readonly start: IsoDate;
  readonly end: IsoDate;
}

/** Investering i en automat (inköp, installation …). */
export interface MachineInvestment {
  readonly machineId: string;
  readonly kind: "purchase" | "installation" | "other";
  readonly amountOre: Ore;
  readonly date: IsoDate;
  /** Linjär avskrivningstid i månader. `null` eller 0 = skrivs inte av. */
  readonly depreciationMonths: number | null;
}

/** Ägarandel i bp. Andelarna ska summera till 10 000. */
export interface OwnerShare {
  readonly id: string;
  readonly shareBp: Bp;
}

/** Hur lönsamheten grupperas. */
export type GroupBy = "title" | "machine" | "store" | "day" | "week" | "month";

/** Allt som behövs för att räkna ekonomin för en order. */
export interface EconomicsSources {
  readonly prices: readonly PurchasePrice[];
  readonly agreements: readonly StoreAgreement[];
  readonly placements: readonly Placement[];
  readonly settings: Settings;
  /**
   * Återbetalningar till kunder (kundärenden). Används bara av vinstdelningen: de dras från
   * butikens försäljning i den månad de betalades tillbaka (placeringen den dagen).
   * Saknas = inga återbetalningar.
   */
  readonly refunds?: readonly SourceRefund[];
}

/** En återbetalning som vinstdelningen drar från försäljningen (se refunds.ts). */
export interface SourceRefund {
  readonly machineId: string | null;
  readonly refundedOn: IsoDate;
  readonly amountOre: Ore;
}

/**
 * Köp som inte levererades: betalsystemets levererade belopp var lägre än våra order för
 * köpen där varan kanske inte kom ut (src/reports/undelivered.ts), per automat och dag.
 * Bara butiksrapporten och avräkningen: vinstdelningen drar beloppet som en återbetalning på
 * dagen (placeringen och avtalet den dagen). Bokföringen och panelen har dem aldrig.
 */
export interface SourceUndelivered {
  readonly machineId: string;
  readonly date: IsoDate;
  /** Inkl. moms. */
  readonly amountOre: Ore;
  /**
   * Skuld till kunder samma dag (dragen från kunden, ska betalas tillbaka). Resten av
   * `amountOre` drogs aldrig: ingen kortavgift. Saknas = 0.
   */
  readonly owedOre?: Ore;
  /**
   * Orderna från köpen där varan kanske inte kom ut (inköp och kortavgifter för det som inte
   * levererades räknas på dem). Saknas = automatens order den dagen.
   */
  readonly orderIds?: readonly string[];
}

/** Indata till lönsamhetsberäkningen. */
export interface ProfitabilityInput extends EconomicsSources {
  readonly orders: readonly OrderLine[];
  readonly period: Period;
  /**
   * Köp som inte levererades (bara butiksrapporten och avräkningen, se `SourceUndelivered`).
   * Saknas = inga.
   */
  readonly undelivered?: readonly SourceUndelivered[];
  /**
   * Filtrerad vy med VMB: orderns del av hela organisationens VMB-moms (order-id → öre, från
   * den ofiltrerade liggaren). Saknas = VMB-momsen räknas på urvalets egen marginal.
   */
  readonly vmbByOrder?: ReadonlyMap<string, number>;
}
