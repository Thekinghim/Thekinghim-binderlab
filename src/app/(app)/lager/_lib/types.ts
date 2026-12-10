/**
 * Vymodellen för Lager. Allt här skickas till klienten och innehåller därför bara
 * antal, datum och namn: inga belopp, priser eller avtal, för någon roll.
 * Testet i test/db/lager-data.test.ts kontrollerar det för påfyllaren.
 */

import type { IsoDate } from "@/domain";

/** Sortimentets perioder (lager_slot_periods); regeln för utgångna titlar är @/analytics/todos/assortment. */
export type { SlotPeriod } from "@/analytics/todos/assortment";

/** Status i en cell. Alltid med text i vyn (Kritisk, Låg, OK). */
export type StockStatus = "critical" | "low" | "ok";

export interface LagerMachine {
  readonly id: string;
  /** "BL-002" */
  readonly code: string;
  readonly name: string;
  /** Butikens namn i dag, eller null. */
  readonly storeName: string | null;
  /** Senaste läsningen av facken från Awish (ISO 8601), eller null. */
  readonly awishSyncedAt: string | null;
  /** Läses från Vndy: inventeringen kan märkas "Uppskattat" (räknestatus per fack). */
  readonly vndy?: boolean;
}

export interface LagerTitle {
  readonly id: string;
  readonly name: string;
}

/** En cell i matrisen: en titel i en automat. */
export interface StockCell {
  readonly machineId: string;
  readonly titleId: string;
  /**
   * false = titeln finns inte i automaten: ingen saldorad (aldrig påfylld, inventerad
   * eller såld där) och ingen försäljning i fönstret. En saldorad med 0 pack räknas
   * alltid som lagerförd, och ett tomt fack är alltid Kritisk.
   */
  readonly stocked: boolean;
  /**
   * false = "Saldo okänt": platsen har bara försäljning, ingen inventering, påfyllning
   * eller läsning från Awish. Visas aldrig som tom; status är då "ok" och onHand 0.
   */
  readonly known: boolean;
  /** Pack i automaten nu (aldrig under 0 i vyn). */
  readonly onHand: number;
  /** Försäljningstakt i pack per dag, tiondelar (23 = 2,3), eller null utan försäljning. */
  readonly perDayTenths: number | null;
  /** Hela dagar lagret räcker (domain.daysOfStockLeft), eller null när takten är 0. */
  readonly daysLeft: number | null;
  /** Beräknat slutdatum, eller null. */
  readonly stockoutDate: IsoDate | null;
  readonly status: StockStatus;
  /** Pack att ta med enligt påfyllningslistan (besök i dag). */
  readonly suggested: number;
  /** Senaste påfyllning eller inventering (ISO 8601), eller null. */
  readonly lastRestockedAt: string | null;
  /**
   * Titeln har gått ur sortimentet i automaten: sista perioden i sortimentet
   * (machine_slots) slutade före i dag och ingen ny är planerad. Platsen fylls inte på,
   * så den räknas inte som Kritisk eller Låg och står inte i rubriken. `status` är då "ok".
   */
  readonly retired: boolean;
  /** Larmgräns (pack): saldo högst gränsen gör cellen Låg. null = ingen gräns. */
  readonly alertAt: number | null;
  /**
   * TILLFÄLLIGT (Preliminärt saldo): köp som Awish inte registrerat. `onHand` är då saldot
   * minus köpen. Utelämnat = inget preliminärt.
   */
  readonly unregistered?: number;
}

/** En rad i centrallagret. */
export interface WarehouseRow {
  readonly titleId: string;
  readonly onHand: number;
  /** Alla automaters takt tillsammans (tiondelar pack per dag), eller null. */
  readonly perDayTenths: number | null;
  /** Hela dagar centrallagret räcker vid den takten, eller null. */
  readonly daysLeft: number | null;
  /** Pack som besöken den kommande veckan behöver (besöksplanen). */
  readonly weekNeed: number;
  /** Pack som saknas för veckans besök. */
  readonly shortBy: number;
  readonly status: StockStatus;
  readonly lastCountedAt: string | null;
  /**
   * Dagar tills det SISTA facket med titeln är slutsålt: det största "N d" bland automaternas
   * celler här på Lager (samma sellOut, med veckoform). null = inget fack har pack, eller
   * något fack saknar takt. Vårt lager och Inköp visar det när inget ligger hemma, så att
   * de säger samma dag som Lager för samma fack.
   */
  readonly machinesDaysLeft?: number | null;
}

/** En rad i påfyllningslistan (alltid minst 1 pack att ta med). */
export interface PackListLine {
  readonly titleId: string;
  readonly titleName: string;
  /** Pack att ta med. */
  readonly quantity: number;
  readonly onHand: number;
  /** Mål efter påfyllning. */
  readonly target: number;
  /** Pack som saknas i centrallagret för att nå målet. */
  readonly shortBy: number;
  /** Kapaciteten från Awish (målet är då kapaciteten), annars null. */
  readonly capacity?: number | null;
  /** Facken titeln står i enligt Awish, annars tom. */
  readonly channels?: readonly string[];
}

/** En titel som behövs men saknas helt i centrallagret (inget att ta med). */
export interface PackListMissing {
  readonly titleId: string;
  readonly titleName: string;
  readonly onHand: number;
  readonly target: number;
  /** Pack som skulle behövts för att nå målet. */
  readonly shortBy: number;
}

/** Påfyllningslistan för en automat, för ett besök i dag. */
export interface PackList {
  readonly machineId: string;
  /** Det som ska med, bara rader med minst 1 pack. */
  readonly lines: PackListLine[];
  /** Titlar som behövs men inte finns i centrallagret. */
  readonly missing: PackListMissing[];
  readonly totalPacks: number;
  /** Pack som saknas i centrallagret, för raderna och de saknade titlarna tillsammans. */
  readonly shortBy: number;
  /** Senaste dag för nästa besök enligt veckoplanen, eller null om inget behövs. */
  readonly needBy: IsoDate | null;
  /** Planerad besöksdag i veckoplanen, eller null. */
  readonly plannedDay: IsoDate | null;
  /** Sant om automaten ska besökas i dag: planerad i dag eller senast i dag (eller passerat). */
  readonly dueToday: boolean;
  /**
   * Orsakerna ur besöksplanen för besöket i dag, t.ex. "Black bolt tar slut tor 5 nov.
   * (3 kvar, 1,2 pack/dag)". Samma takt och slutdatum som matrisen (fönstret t.o.m. i går).
   * Underskottet i centrallagret står i `missing` och på raderna, inte här.
   */
  readonly reasons: string[];
}

export type HistoryKind =
  "refill" | "count" | "waste" | "adjustment" | "transfer_in" | "transfer_out" | "receipt";

/** En rad i historiken. */
export interface HistoryEntry {
  readonly id: string;
  readonly kind: HistoryKind;
  /** Förändring, eller räknat antal vid inventering. */
  readonly quantity: number;
  readonly occurredAt: string;
  readonly titleId: string;
  readonly titleName: string;
  /** Automaten, eller null för centrallagret. */
  readonly machineId: string | null;
  /** Automatens kod ("BL-002"), eller null för centrallagret. */
  readonly machineCode: string | null;
  /** Namnet på den som registrerade, eller null om okänt. */
  readonly performer: string | null;
  /** Sant om det var den inloggade användaren. */
  readonly isSelf: boolean;
  /** Påfyllning som drogs ur centrallagret. */
  readonly fromWarehouse: boolean;
}

/** Allt sidan visar. */
export interface LagerView {
  readonly today: IsoDate;
  readonly now: string;
  readonly timeZone: string;
  /** Takten räknas över de här dagarna (t.o.m. i går). */
  readonly window: { readonly start: IsoDate; readonly end: IsoDate; readonly days: number };
  /** Gränsen för Låg i tiondelar dagar (25 = 2,5 dagar). */
  readonly lowThresholdTenths: number;
  readonly machines: LagerMachine[];
  readonly titles: LagerTitle[];
  /** cells[i][j] = titles[i] i machines[j]. */
  readonly cells: StockCell[][];
  readonly hasWarehouse: boolean;
  readonly warehouse: WarehouseRow[];
  readonly packLists: PackList[];
  readonly history: HistoryEntry[];
  /** Antal händelser i perioden (historiken visar högst HISTORY_LIMIT). */
  readonly historyTotal: number;
  readonly counts: { readonly critical: number; readonly low: number; readonly ok: number };
  /** Platser med okänt saldo (räknas inte i counts). */
  readonly unknownCount: number;
  /**
   * Titlar som har gått ur sortimentet i alla automater i urvalet och inte finns kvar
   * någonstans (0 pack i automaterna och i centrallagret). De visas inte i matrisen;
   * sidan nämner dem under den.
   */
  readonly retiredTitles: LagerTitle[];
  /** Rättigheter: påfyllning, inventering och svinn (ägare, admin, påfyllare). */
  readonly canRegister: boolean;
  /** Rättigheter: ändra larmgränsen (ägare, admin). */
  readonly canSetAlert: boolean;
  /**
   * Visa påfyllningslistan först: för påfyllaren och när en automat är vald (?automat=).
   * Vid automaten är listan det man behöver, matrisen kommer efter.
   */
  readonly packListFirst: boolean;
}

export const HISTORY_LIMIT = 30;

/** Centrallagret är Låg när det räcker kortare än veckoplanen (7 dagar) vid alla automaters takt. */
export const WAREHOUSE_LOW_DAYS = 7;
