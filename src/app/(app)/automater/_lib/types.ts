/**
 * Vymodeller för Automater (lista och detaljvy). Rena data, säkra att skicka till
 * klienten: belopp i öre, affärsdatum 'ÅÅÅÅ-MM-DD', tidpunkter ISO 8601 (Z).
 * Sidan är bara till för roller som ser ekonomi (ägare, admin, läsare); påfyllaren
 * skickas vidare av requireRoute innan något av detta byggs.
 */

import type { StoreContractState } from "@/analytics/contracts/signed";
import type { HealthStatus } from "@/analytics/health";
import type { IsoDate, StoreAgreement } from "@/domain";
import type { MachineLook } from "@/lib/machine-look";
import type { CardProvider } from "@/lib/card-provider";

/**
 * Automatens läge i registret (active_from / active_to mot i dag). "test" = testmaskin
 * (machines.is_test): står i listan men är aldrig i drift, larmar inte och har inget omdöme.
 */
export type MachineLifecycle = "active" | "planned" | "decommissioned" | "test";

/** Statusetikettens form (samma som StatusTag). */
export type TagStatus = "ok" | "warning" | "critical" | "offline" | "neutral";

/** Status att visa: form, text och om den kräver åtgärd. */
export interface MachineStatusView {
  readonly status: TagStatus;
  readonly label: string;
  /** Kräver åtgärd (räknas i signalbudgeten). */
  readonly flagged: boolean;
  /** Hälsans status från @/analytics/health, eller null om automaten inte är i drift. */
  readonly health: HealthStatus | null;
  /** En mening om varför, t.ex. "Black Bolt är slut." eller hälsans detaljtext. */
  readonly reason: string | null;
}

/** En rad i listan över automater. */
export interface MachineListRow {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly href: string;
  readonly lifecycle: MachineLifecycle;
  readonly activeFrom: IsoDate | null;
  readonly activeTo: IsoDate | null;
  readonly storeId: string | null;
  readonly storeName: string | null;
  /** Första dagen i nuvarande placering. */
  readonly storeSince: IsoDate | null;
  readonly status: MachineStatusView;
  /** Nettointäkt, alla order (även utan inköpspris). */
  readonly revenueOre: number;
  /** Vinst för prissatta order (beräkningslagret). */
  readonly profitOre: number;
  readonly marginBp: number | null;
  readonly orders: number;
  /** Intäktens förändring mot jämförelseperioden som andel (0,12 = +12 %), eller null. */
  readonly revenueChange: number | null;
  /** Andel av periodens totala intäkt (0–1). */
  readonly revenueShare: number;
  readonly topTitle: { readonly name: string; readonly orders: number } | null;
  /** Titlar som behöver fyllas på nu / snart (Att göra-regeln). */
  readonly refillNow: number;
  readonly refillSoon: number;
  /**
   * Intäkt i risk de närmaste 7 dagarna (öre): automatens påfyllningspunkter och "har slutat
   * sälja", samma belopp som Att göra. Utelämnad = 0.
   */
  readonly atStakeOre?: number;
  /** Pack i automaten just nu. */
  readonly packsOnHand: number;
  /** Senaste ordern (ISO 8601), oavsett period. */
  readonly lastOrderAt: string | null;
}

/** En rad utanför automaterna i listans summa (ej fördelad hyra, order utan automat). */
export interface OtherRow {
  readonly key: string;
  readonly label: string;
  readonly revenueOre: number;
  readonly profitOre: number;
  readonly orders: number;
}

/** Order utan inköpspris: står utanför vinsten (berakningar.md avsnitt 5). */
export interface UnpricedView {
  readonly orders: number;
  /** Nettointäkt för orderna utan pris. */
  readonly revenueOre: number;
  /** Andel av intäkten i bp. */
  readonly shareBp: number;
  /** Titlarna, störst intäkt först. */
  readonly titles: string[];
  /** Dit inköpspriset läggs in. */
  readonly href: string;
  /**
   * Butikshyran på orderna (för en automat): dras från organisationens vinst som ej
   * fördelad hyra, inte från automatens. 0 när den inte är aktuell.
   */
  readonly rentOre: number;
}

/** Rubrik och nyckeltal för listan. */
export interface MachinesOverview {
  readonly rows: MachineListRow[];
  /** Rader utanför automaterna; raderna + dessa = totals. */
  readonly others: OtherRow[];
  readonly unpriced: UnpricedView | null;
  readonly totals: {
    readonly revenueOre: number;
    readonly profitOre: number;
    readonly marginBp: number | null;
    readonly orders: number;
    /** Intäkt per automatdag (dagar i butik med data), i öre. */
    readonly revenuePerMachineDayOre: number | null;
    readonly revenueChange: number | null;
    readonly profitChange: number | null;
    readonly ordersChange: number | null;
    /** Jämförelseperiodens marginal (för marginalens förändring), eller null. */
    readonly previousMarginBp: number | null;
    /** I drift enligt livscykeln (driftstart passerad, inte avvecklad). */
    readonly activeMachines: number;
    /** Av dem: ur drift enligt hälsan (kan inte sälja). Utelämnad = 0. */
    readonly offlineMachines?: number;
    /**
     * Vinsten är efter butikernas andel (vyknappen eller vald butik). Utelämnad = före
     * andelen ("Vår vinst"); på: "Vår del".
     */
    readonly storeShareDeducted?: boolean;
    /**
     * Butikens/butikernas andel som dragits (vinst före andel − vår del), bara när den är
     * dragen. Andelen + `profitOre` = vår vinst före andelen.
     */
    readonly storeShareOre?: number;
    /** Etiketten: "Butikernas andel", eller vald butiks namn och villkor. */
    readonly storeShareLabel?: string;
  };
  readonly headline: { readonly title: string; readonly aside: string };
  /** Antal rader som kräver åtgärd. */
  readonly flagged: number;
}

/** Ett nyckeltal i detaljvyn (formateras på klienten efter `kind`). */
export interface KpiView {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly kind: "sek" | "int" | "percent" | "months";
  /** Förändring som andel (relativ) eller i procentenheter (absolut, för marginal). */
  readonly delta: { readonly value: number; readonly kind: "relative" | "absolute" } | null;
  readonly primary?: boolean;
  readonly trend?: readonly number[];
}

/** Dagsserie för diagrammet. */
export interface DailyPoint {
  readonly date: IsoDate;
  /** Nettointäkt i kronor (diagrammet ritar kronor). */
  readonly value: number;
}

export interface TitleShare {
  readonly titleId: string;
  readonly name: string;
  readonly orders: number;
  readonly revenueOre: number;
  /** Andel av automatens intäkt (0–1). */
  readonly share: number;
}

export interface HeatmapView {
  /** values[veckodag 0 = mån][kolumn] = antal köp. */
  readonly values: number[][];
  /** Heltalsgränser för stegen (heatThresholds). */
  readonly thresholds: number[];
  readonly rowLabels: string[];
  /** Klockslag "08", "09" … */
  readonly colLabels: string[];
  /** Första timmen i kolumnerna (0–23). */
  readonly firstHour: number;
  readonly total: number;
  readonly peak: { readonly weekday: number; readonly hour: number; readonly count: number } | null;
}

/** En titel i automatens lager. */
export interface StockLine {
  readonly titleId: string;
  readonly name: string;
  readonly onHand: number;
  /** Sålda pack per dag (14 hela dagar t.o.m. i går), eller null utan försäljning. */
  readonly perDay: number | null;
  /** Hela dagar lagret räcker, eller null när takten är 0. */
  readonly daysLeft: number | null;
  readonly stockoutDate: IsoDate | null;
  readonly lastRestockedAt: string | null;
  /** Påfyllningsregelns nivå: nu (< 1 dag), snart (< 2,5 dagar) eller ingen. */
  readonly level: "now" | "soon" | null;
  /**
   * TILLFÄLLIGT (Preliminärt saldo): köp som Awish inte registrerat; `onHand` är då saldot
   * minus köpen. Utelämnat = inget preliminärt.
   */
  readonly unregistered?: number;
}

export interface RecentOrder {
  readonly id: string;
  readonly externalId: string;
  readonly orderedAt: string;
  readonly titleName: string;
  readonly amountOre: number;
  readonly paymentMethod: string | null;
}

export interface PlacementLine {
  readonly id: string;
  readonly storeId: string;
  readonly storeName: string;
  readonly from: IsoDate;
  readonly to: IsoDate | null;
  readonly current: boolean;
  /** Dagar i butiken (t.o.m. i dag eller slutdagen). */
  readonly days: number;
}

/** Enhetsekonomi (fas 6b): investering, avskrivning och återbetalning. */
export interface UnitEconomicsView {
  readonly investmentOre: number;
  readonly bookValueOre: number;
  readonly monthlyDepreciationOre: number;
  readonly profitPerMonthOre: number | null;
  readonly profitPerMonthAfterDepreciationOre: number | null;
  readonly paybackMonths: number | null;
  readonly activeDays: number;
}

export interface StoreOption {
  readonly id: string;
  readonly name: string;
  /**
   * Butikens avtal (för varningen "inget avtal – räknas som 0 %" när automaten placeras),
   * eller utelämnat när de inte är kända (då ingen varning).
   */
  readonly agreements?: readonly StoreAgreement[];
  /**
   * Butikens kontrakt (signerat, osignerat, saknas) för raden "Kontraktet är inte signerat"
   * när automaten placeras, eller utelämnat när det inte är känt (då ingen rad).
   */
  readonly contract?: StoreContractState;
}

/** Det som formulären behöver om automaten. */
export interface MachineEditable {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly serial: string | null;
  /** Utseende (machines.appearance): "Utseende" i Redigera. */
  readonly appearance: MachineLook;
  /** Kortsystemet i automaten (machines.payment_provider): "Kortsystem" i Redigera. */
  readonly paymentProvider: CardProvider;
  /** Testmaskin (machines.is_test): "Testmaskin" i Redigera. */
  readonly isTest: boolean;
  /** Kamerans webbsida (machines.camera_url). Bara för ägare och admin, annars null. */
  readonly cameraUrl: string | null;
  readonly activeFrom: IsoDate | null;
  readonly activeTo: IsoDate | null;
  readonly storeId: string | null;
  readonly lifecycle: MachineLifecycle;
  /** Första och sista orderdag (för gränser i formulären). */
  readonly firstOrderDate: IsoDate | null;
  readonly lastOrderDate: IsoDate | null;
  /** Senaste placeringens första dag (en flytt måste ligga efter den). */
  readonly lastPlacementFrom: IsoDate | null;
  /** Första placeringens första dag (driftstarten får inte ligga efter den). */
  readonly firstPlacementFrom: IsoDate | null;
}
