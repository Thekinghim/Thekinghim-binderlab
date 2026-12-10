/**
 * Fackvakt för Vndy, rena funktioner (testas i lane-model.test.ts):
 *
 * - Kapacitet per titel (`vndyTitleCapacity`): summan av fackens kapacitet, men bara när
 *   varje fack med titeln har en kapacitet. Saknas den för ett fack är kapaciteten okänd (0),
 *   så att Fyll på aldrig säger "fullt" på halva uppgifter.
 * - Räknestatus för en titel (`worstCountStatus`): den sämsta av fackens (behöver räknas före
 *   uppskattat före räknat).
 * - Historik per fack (`diffLanes`): förra läsningen mot den nya. En rad per ändring:
 *   vara, pris, dold, tillgänglig, nytt fack, borttaget fack och antal. Binderlab skriver bara
 *   antal till Vndy, så vara, pris, dold och tillgänglig är alltid ändrade utanför Binderlab.
 *   Antalet: köpen och våra sändningar förklarar ändringen. Vanliga köp ger ingen rad. Vår
 *   sändning ger en rad med källan 'binderlab'. Ett oförklarat hopp på minst VNDY_JUMP_MIN
 *   pack (till exempel att någon nollar facket i Vndy eller fyller på där) ger en rad med
 *   källan 'utanfor'. Inget larm och ingen Att göra-punkt kommer från historiken.
 */

export type VndyCountStatus = "raknat" | "uppskattat" | "behover_raknas";

export const VNDY_COUNT_STATUSES: readonly VndyCountStatus[] = [
  "raknat",
  "uppskattat",
  "behover_raknas",
];

/** Minsta oförklarade ändring i antalet som sparas i historiken. */
export const VNDY_JUMP_MIN = 3;
/** Hur långt före förra läsningen en sändning till Vndy kan förklara ett nytt antal. */
export const VNDY_PUSH_LOOKBACK_MS = 15 * 60_000;
/**
 * Ett NEEDS_REFUND-köp gör facket "Behöver räknas" bara om köpet är högst så här gammalt
 * (den första läsningen av en automat läser hela historiken).
 */
export const VNDY_NEEDS_REFUND_MAX_AGE_MS = 48 * 3_600_000;
/** Historiken sparas så här länge. */
export const VNDY_HISTORY_DAYS = 400;
/** Högst så här många rader per läsning (skydd mot ett trasigt svar). */
export const VNDY_EVENTS_MAX = 200;
/** Kapacitet per fack: Vndy tar högst 999 pack i ett fack. */
export const VNDY_CAPACITY_MAX = 999;

export function isVndyCountStatus(v: unknown): v is VndyCountStatus {
  return typeof v === "string" && (VNDY_COUNT_STATUSES as readonly string[]).includes(v);
}

/** Titelns kapacitet: summan över facken, 0 (okänd) om något fack saknar kapacitet. */
export function vndyTitleCapacity(
  slotNos: readonly number[],
  capacityBySlot: ReadonlyMap<number, number | null>,
): number {
  if (slotNos.length === 0) return 0;
  let sum = 0;
  for (const n of slotNos) {
    const c = capacityBySlot.get(n);
    if (c === null || c === undefined || !Number.isInteger(c) || c <= 0) return 0;
    sum += c;
  }
  return sum;
}

const RANK: Record<VndyCountStatus, number> = { raknat: 1, uppskattat: 2, behover_raknas: 3 };

/** Den sämsta räknestatusen (null = ingen status alls). */
export function worstCountStatus(
  statuses: Iterable<VndyCountStatus | null | undefined>,
): VndyCountStatus | null {
  let worst: VndyCountStatus | null = null;
  for (const s of statuses) {
    if (!s) continue;
    if (worst === null || RANK[s] > RANK[worst]) worst = s;
  }
  return worst;
}

/** Ett fack i vndy_lanes (förra läsningen). */
export interface LaneBefore {
  readonly slotNo: number;
  readonly productId: string | null;
  readonly name: string | null;
  readonly quantity: number;
  readonly priceOre: number | null;
  readonly hidden: boolean;
  readonly available: boolean;
}

/** Ett fack i den nya läsningen. */
export interface LaneAfter extends LaneBefore {
  /** Falskt: Vndy skickade inget antal (förra raden står kvar, inget jämförs). */
  readonly quantityKnown: boolean;
}

/** Vår skrivning av antal till ett fack (en sändning till Vndy). */
export interface LanePushWrite {
  readonly pushId: string;
  readonly slotNo: number;
  /** to − from. */
  readonly delta: number;
}

export type LaneEventKind =
  "vara" | "pris" | "dold" | "tillganglig" | "antal" | "nytt" | "borttaget" | "kop_avbrutet";

export type LaneEventSource = "binderlab" | "kop" | "utanfor";

export interface LaneEvent {
  readonly slotNo: number;
  readonly kind: LaneEventKind;
  readonly source: LaneEventSource;
  readonly oldProductId: string | null;
  readonly newProductId: string | null;
  readonly oldName: string | null;
  readonly newName: string | null;
  readonly oldPriceOre: number | null;
  readonly newPriceOre: number | null;
  readonly oldFlag: boolean | null;
  readonly newFlag: boolean | null;
  readonly oldQuantity: number | null;
  readonly newQuantity: number | null;
  readonly explainedUnits: number | null;
  readonly pushId: string | null;
}

const blank = {
  oldProductId: null,
  newProductId: null,
  oldName: null,
  newName: null,
  oldPriceOre: null,
  newPriceOre: null,
  oldFlag: null,
  newFlag: null,
  oldQuantity: null,
  newQuantity: null,
  explainedUnits: null,
  pushId: null,
} as const;

/** Det som förklarar ändringar i antalet mellan två läsningar. */
export interface LaneDiffContext {
  /** Pack per fack enligt köpen sedan förra läsningen. */
  readonly sold?: ReadonlyMap<number, number>;
  /** Fack med ett NEEDS_REFUND-köp vars utlämnade del är okänd. */
  readonly uncertain?: ReadonlySet<number>;
  /** Våra skrivningar som inte redan finns i historiken. */
  readonly pushes?: readonly LanePushWrite[];
  /** Falskt: köpen kan saknas (läsningen av köpen blev inte klar). Inga rader för antal. */
  readonly salesComplete?: boolean;
}

/**
 * Ändringarna mellan två läsningar. `sold`: pack per fack enligt köpen sedan förra läsningen.
 * `pushes`: våra skrivningar sedan förra läsningen som inte redan finns i historiken.
 * Ingen förra läsning (automatens första) ger inga rader.
 */
export function diffLanes(
  before: readonly LaneBefore[],
  after: readonly LaneAfter[],
  ctx: LaneDiffContext = {},
): LaneEvent[] {
  if (before.length === 0 || after.length === 0) return [];
  const prev = new Map(before.map((l) => [l.slotNo, l]));
  const seen = new Set(after.map((l) => l.slotNo));
  const out: LaneEvent[] = [];
  for (const l of [...after].sort((a, b) => a.slotNo - b.slotNo)) {
    // Utan antal jämförs inget i facket, inte heller vara och pris. Det går bara för att
    // vndy_lanes då behåller förra raden (./stock.ts), så nästa hela läsning ser ändringen.
    // Ändras det (pris sparas utan antal) måste den här regeln ändras också.
    if (!l.quantityKnown) continue;
    const p = prev.get(l.slotNo);
    if (!p) {
      out.push({
        ...blank,
        slotNo: l.slotNo,
        kind: "nytt",
        source: "utanfor",
        newProductId: l.productId,
        newName: l.name,
        newPriceOre: l.priceOre,
        newQuantity: l.quantity,
      });
      continue;
    }
    if (p.productId !== l.productId) {
      out.push({
        ...blank,
        slotNo: l.slotNo,
        kind: "vara",
        source: "utanfor",
        oldProductId: p.productId,
        newProductId: l.productId,
        oldName: p.name,
        newName: l.name,
        oldPriceOre: p.priceOre,
        newPriceOre: l.priceOre,
        oldQuantity: p.quantity,
        newQuantity: l.quantity,
      });
    } else if (p.priceOre !== l.priceOre) {
      out.push({
        ...blank,
        slotNo: l.slotNo,
        kind: "pris",
        source: "utanfor",
        oldProductId: p.productId,
        newProductId: l.productId,
        oldName: p.name,
        newName: l.name,
        oldPriceOre: p.priceOre,
        newPriceOre: l.priceOre,
      });
    }
    if (p.hidden !== l.hidden) {
      out.push({
        ...blank,
        slotNo: l.slotNo,
        kind: "dold",
        source: "utanfor",
        newProductId: l.productId,
        newName: l.name,
        oldFlag: p.hidden,
        newFlag: l.hidden,
      });
    }
    // Vndy kan själv sätta facket otillgängligt när det säljs slut (och tillgängligt igen vid
    // påfyllning); det står inte i dokumentationen. En sådan växling samtidigt som antalet
    // går till eller från 0 sparas inte, så att varje slutförsäljning inte ger två rader.
    const followsEmpty =
      (!l.available && l.quantity === 0 && p.quantity > 0) ||
      (l.available && p.quantity === 0 && l.quantity > 0);
    if (p.available !== l.available && !followsEmpty) {
      out.push({
        ...blank,
        slotNo: l.slotNo,
        kind: "tillganglig",
        source: "utanfor",
        newProductId: l.productId,
        newName: l.name,
        oldFlag: p.available,
        newFlag: l.available,
      });
    }
    out.push(...quantityEvents(p, l, ctx));
  }
  for (const p of before) {
    if (seen.has(p.slotNo)) continue;
    out.push({
      ...blank,
      slotNo: p.slotNo,
      kind: "borttaget",
      source: "utanfor",
      oldProductId: p.productId,
      oldName: p.name,
      oldPriceOre: p.priceOre,
      oldQuantity: p.quantity,
    });
  }
  return out.slice(0, VNDY_EVENTS_MAX);
}

function quantityEvents(p: LaneBefore, l: LaneAfter, ctx: LaneDiffContext): LaneEvent[] {
  const sold = Math.max(0, ctx.sold?.get(l.slotNo) ?? 0);
  const pushes = (ctx.pushes ?? []).filter((w) => w.slotNo === l.slotNo);
  const pushDelta = pushes.reduce((sum, w) => sum + w.delta, 0);
  const unexplained = l.quantity - p.quantity + sold - pushDelta;
  const base = {
    ...blank,
    slotNo: l.slotNo,
    kind: "antal" as const,
    newProductId: l.productId,
    newName: l.name,
    oldQuantity: p.quantity,
    newQuantity: l.quantity,
  };
  const out: LaneEvent[] = [];
  // En rad per sändning (så att samma sändning aldrig räknas två gånger).
  const byPush = new Map<string, number>();
  for (const w of pushes) byPush.set(w.pushId, (byPush.get(w.pushId) ?? 0) + w.delta);
  for (const [pushId, delta] of byPush) {
    out.push({ ...base, source: "binderlab", pushId, explainedUnits: delta });
  }
  // Ett oförklarat hopp sparas bara när köpen är kända: inte när läsningen av köpen inte blev
  // klar, och inte för ett fack med ett NEEDS_REFUND vars utlämnade del är okänd.
  if (
    Math.abs(unexplained) >= VNDY_JUMP_MIN &&
    ctx.salesComplete !== false &&
    !ctx.uncertain?.has(l.slotNo)
  ) {
    out.push({ ...base, source: "utanfor", explainedUnits: pushDelta - sold });
  }
  return out;
}

/** Ett köp (vndy_transactions) för historikens räkning av sålda pack. */
export interface LaneSoldTx {
  readonly cls: string;
  readonly items: unknown;
  /** NEEDS_REFUND: pack som lämnades ut (delivered_units; null = okänt). */
  readonly deliveredUnits?: number | null;
}

/**
 * Pack per fack i köpen (Vndys items). Levererade köp räknas helt. NEEDS_REFUND räknas bara
 * med den utlämnade delen (de första `deliveredUnits` packen, i köpets ordning); är den okänd
 * räknas inget och facket hamnar i `uncertain` (antalet kan ha minskat eller inte, så ett hopp
 * i facket blir ingen rad 'utanfor': raden 'kop_avbrutet' förklarar det redan).
 */
export function soldBySlot(txs: readonly LaneSoldTx[]): Map<number, number> {
  return soldAndUncertain(txs).sold;
}

export function soldAndUncertain(txs: readonly LaneSoldTx[]): {
  sold: Map<number, number>;
  uncertain: Set<number>;
} {
  const sold = new Map<number, number>();
  const uncertain = new Set<number>();
  for (const t of txs) {
    if (t.cls !== "sale" && t.cls !== "free" && t.cls !== "needs_refund") continue;
    if (!Array.isArray(t.items)) continue;
    const partial = t.cls === "needs_refund";
    const known =
      typeof t.deliveredUnits === "number" && Number.isFinite(t.deliveredUnits)
        ? Math.max(0, t.deliveredUnits)
        : null;
    let left = partial ? (known ?? 0) : Infinity;
    for (const raw of t.items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { slotNo?: unknown; quantity?: unknown };
      if (typeof item.slotNo !== "number") continue;
      const q = typeof item.quantity === "number" ? item.quantity : 1;
      if (!(q > 0)) continue;
      if (partial && known === null) {
        uncertain.add(item.slotNo);
        continue;
      }
      const n = Math.min(q, left);
      left -= n;
      if (n > 0) sold.set(item.slotNo, (sold.get(item.slotNo) ?? 0) + n);
    }
  }
  return { sold, uncertain };
}
