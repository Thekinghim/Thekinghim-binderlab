/**
 * Saknade köp från saldot (Awish missar order). Ren funktion, testas i stock-gap.test.ts.
 *
 * Awish har slutat registrera en del köp: kortläsaren drog pengarna och automaten lämnade ut
 * packet (Awish saldo i facket sjönk), men ordern kom aldrig i Awish orderlista. Synken läser
 * orderna först och facken sedan (sync.ts), så efter orderna ska vårt väntade saldo vara lika
 * med Awish. Är Awish lägre är skillnaden köp som Awish saknar, och synken skapar en
 * preliminär order per saknat pack (./stock.ts) innan saldot inventeras. Se
 * docs/berakningar.md ("Saknade köp från saldot").
 *
 * Ett pack räknas som ett saknat köp bara när allt detta gäller:
 *
 * - Orderna lästes färdigt i samma körning (annars kan en vanlig order bara vara sen) och
 *   organisationen är inte en demo (avgörs av anroparen: `enabled`).
 * - Automaten har lästs förut och titeln har ett räknat saldo där (inte första läsningen).
 * - Titeln står kvar i automaten med kapacitet > 0 (en borttagen vara eller ett tömt fack är
 *   ingen försäljning).
 * - Titeln är inte del av ett produktbyte eller namnbyte i läsningen, och automaten väntar
 *   inte på en sändning (unsentRefillTitles, uppskjutna byten).
 * - Titeln är inte ny i läsningen (okänt varunamn).
 * - Minskningen är högst MAX_GAP_PER_READ pack (fler på fem minuter är inte troligt: hellre en
 *   vanlig inventering än påhittade köp).
 * - Priset i automaten är känt (Awish varupris i samma läsning, annars machine_sale_prices).
 * - Titeln har inte tappat ett fack sedan förra läsningen (`lostChannelTitles`: ett borttaget
 *   fack är ingen försäljning, även om titeln finns kvar i ett annat fack).
 * - Saldot för titeln har inte ändrats i appen sedan förra läsningen (påfyllning, justering,
 *   inventering, flytt: Awish kanske inte visar det än), utom när en sändning till Awish gick
 *   fram efteråt och hela saldot ryms i facken. Avgörs av anroparen (`excluded`).
 * - Awish har inte lämnat ut något i automaten utan försäljning sedan förra läsningen
 *   (`nonSaleVendSince`: testköp, hämtkod, gratisköp; de importeras inte som order men sänker
 *   saldot). Då räknas ingenting i automaten i den läsningen (inventering som förut).
 */

import { statusKind } from "@/import/adapters/awish-grpc";

/** Högst så många saknade köp per titel och läsning; större minskningar blir en inventering. */
export const MAX_GAP_PER_READ = 3;

/** Prefix för de preliminära ordernas ordernummer (orders.external_id). */
export const STOCK_GAP_EXTERNAL_PREFIX = "saldo:";

/** Namnet på datakällan med de preliminära orderna. */
export const STOCK_GAP_SOURCE_NAME = "Saknade köp (från saldot)";

/** Etiketten i Order för en preliminär order som väntar på Awish. */
export const STOCK_GAP_LABEL = "Från saldot - Awish saknar ordern";

export interface GapTitle {
  readonly titleId: string;
  /** Pack enligt Awish nu (alla fack med titeln). */
  readonly units: number;
  /** Kapacitet enligt Awish nu (alla fack med titeln). */
  readonly capacity: number;
  /** Priset i automaten (öre), eller null när det är okänt. */
  readonly priceOre: number | null;
}

export interface GapLevel {
  /** Väntat saldo på automatens plats före läsningen (efter orderna). */
  readonly quantity: number;
  /** Platsen har ett räknat saldo för titeln (last_counted_at är satt). */
  readonly counted: boolean;
}

export interface DetectGapsInput {
  /** Orderna lästes färdigt i körningen och organisationen är ingen demo. */
  readonly enabled: boolean;
  /** Automaten har lästs från Awish förut (stock_locations.awish_synced_at). */
  readonly syncedBefore: boolean;
  /** Titlarna som Awish listar i automaten nu. */
  readonly titles: readonly GapTitle[];
  /** Saldot per titel på automatens plats före läsningen. */
  readonly levels: ReadonlyMap<string, GapLevel>;
  /** Titlar som inte får räknas: byten, namnbyten, väntande sändningar, nya titlar. */
  readonly excluded: ReadonlySet<string>;
  /** Ett fack väntar på en sändning till Awish (uppskjutet byte): inget räknas i automaten. */
  readonly machineWaiting?: boolean;
}

export interface StockGap {
  readonly titleId: string;
  /** Saknade köp (pack), 1 … MAX_GAP_PER_READ. */
  readonly missing: number;
  readonly priceOre: number;
}

/** Saknade köp per titel i en automat. Sorterade på titel-id. */
export function detectStockGaps(input: DetectGapsInput): StockGap[] {
  if (!input.enabled || !input.syncedBefore || input.machineWaiting) return [];
  const out: StockGap[] = [];
  for (const t of input.titles) {
    if (input.excluded.has(t.titleId)) continue;
    if (t.capacity <= 0 || t.units < 0) continue;
    const level = input.levels.get(t.titleId);
    if (!level || !level.counted) continue;
    const missing = level.quantity - t.units;
    if (missing < 1 || missing > MAX_GAP_PER_READ) continue;
    if (t.priceOre === null || !Number.isSafeInteger(t.priceOre) || t.priceOre <= 0) continue;
    out.push({ titleId: t.titleId, missing, priceOre: t.priceOre });
  }
  return out.sort((a, b) => (a.titleId < b.titleId ? -1 : a.titleId > b.titleId ? 1 : 0));
}

/**
 * Ordernumret för ett saknat köp: samma läsning ger samma nummer, så en omkörning skapar inga
 * dubbletter (orders är unik per datakälla och ordernummer).
 */
export function stockGapExternalId(
  locationId: string,
  titleId: string,
  readAt: string,
  index: number,
): string {
  return `${STOCK_GAP_EXTERNAL_PREFIX}${locationId}:${titleId}:${readAt}:${index}`;
}

/**
 * Titlar som tappat ett fack sedan förra läsningen: ett fack som stod på titeln förut och inte
 * gör det nu (borttaget eller bytt till en annan vara). Minskningen där är ingen försäljning.
 */
export function lostChannelTitles(
  previous: ReadonlyMap<string, readonly string[]>,
  current: ReadonlyArray<{ readonly channel: string; readonly titleId: string }>,
): Set<string> {
  const now = new Set(current.map((c) => `${c.titleId}\u0000${c.channel.trim()}`));
  const out = new Set<string>();
  for (const [titleId, channels] of previous) {
    for (const channel of channels) {
      if (channel.trim() !== "" && !now.has(`${titleId}\u0000${channel.trim()}`)) {
        out.add(titleId);
        break;
      }
    }
  }
  return out;
}

/** En order i Awish som lämnade ut en vara utan att vara en importerad försäljning. */
export interface AwishVend {
  /** Awishs automat-id (source_machines.external_id). */
  readonly machineId: string;
  /** Orderns senaste möjliga tid (UTC), eller null när den är okänd. */
  readonly at: Date | null;
}

/**
 * Lämnade Awish ut en vara utan försäljning? Testköp (PAY_TEST), hämtkod (PAY_PICK_UP_CODE),
 * en betald order som är gratis och okända statusar (försiktigt). Sådana order importeras
 * aldrig (sync.ts), men automaten sänker saldot. Obetalda och misslyckade order lämnar inte ut
 * något; en återbetald order är redan importerad (eller aldrig utlämnad).
 */
export function isNonSaleVend(order: {
  readonly status: string;
  readonly isFree: boolean;
}): boolean {
  const kind = statusKind(order.status);
  if (kind === "paid") return order.isFree;
  return kind === "test" || kind === "pickup" || kind === "unknown";
}

/** Marginal för klockor (Awishs ordertid mot läsningens tid). */
export const VEND_CLOCK_MARGIN_MS = 10 * 60_000;

/**
 * Har automaten en utlämning utan försäljning sedan förra läsningen (med marginal)? En
 * utlämning utan känd tid räknas alltid (försiktigt).
 */
export function nonSaleVendSince(
  vends: readonly AwishVend[],
  machineId: string,
  syncedAt: Date | null,
): boolean {
  return vends.some(
    (v) =>
      v.machineId === machineId &&
      (v.at === null ||
        syncedAt === null ||
        !Number.isFinite(syncedAt.getTime()) ||
        v.at.getTime() >= syncedAt.getTime() - VEND_CLOCK_MARGIN_MS),
  );
}
