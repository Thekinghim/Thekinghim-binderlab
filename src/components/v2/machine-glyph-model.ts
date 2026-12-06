/**
 * Ren logik för MachineGlyph (bilden av automaten): storlekar, status och vad skärmen visar.
 * Ingen React här, så att reglerna kan testas.
 *
 * Våra automater är smala kiosker med en stor stående pekskärm. Packen syns inte utifrån,
 * så lagret visas PÅ skärmen: ett litet rutnät med automatens packbilder (Awish-facken) och
 * en fyllnadsstapel under varje. Tomt fack = grå bild med röd kant. Offline = släckt skärm.
 * I de minsta storlekarna (≤ 40 px) är skärmen bara en färg.
 *
 * Vndy-automaten (look "vndy") är bred (196 : 280) med glasfront: packen syns i facken bakom
 * glaset (6 hyllor × 10 fack), så där visas lagret i facken och skärmen visar bara läget.
 */

import type { AwishFillRow, FleetStatus } from "@/analytics/fleet-status";
import { DEFAULT_MACHINE_LOOK, MACHINE_LOOK_LABEL, type MachineLook } from "@/lib/machine-look";

/** Höjd i px. Bredden följer automatens form (kioskerna 100 : 280, Vndy 196 : 280). */
export const GLYPH_HEIGHT = { xs: 28, s: 40, m: 96, l: 160, xl: 240 } as const;
export type GlyphSize = keyof typeof GLYPH_HEIGHT;

/** Ritytans mått (viewBox) för kioskerna. Höjden är densamma för alla utseenden. */
export const GLYPH_VIEW_W = 100;
export const GLYPH_VIEW_H = 280;

/** Vndy-automaten: 770 × 1100 i fotot → 196 × 280. */
export const VNDY_VIEW_W = 196;

/** Ritytans bredd för utseendet (höjden är alltid GLYPH_VIEW_H). */
export function glyphViewWidth(look: MachineLook = DEFAULT_MACHINE_LOOK): number {
  return look === "vndy" ? VNDY_VIEW_W : GLYPH_VIEW_W;
}

/** Bildens bredd i px för storleken och utseendet. */
export function glyphWidth(size: GlyphSize, look: MachineLook = DEFAULT_MACHINE_LOOK): number {
  return Math.round((GLYPH_HEIGHT[size] * glyphViewWidth(look)) / GLYPH_VIEW_H);
}

/** Så små att skärmen bara är en färg (inga packbilder, inget ordmärke). */
export function isTinyGlyph(size: GlyphSize): boolean {
  return GLYPH_HEIGHT[size] <= 40;
}

export type GlyphStatus = "ok" | "refill" | "empty" | "offline";

/** Ett fack (eller en titel) på skärmen. */
export interface GlyphSlot {
  /** Titelns namn (packbilden hittas via packKey). */
  readonly title: string;
  /** Fyllnad 0–1. null = okänd. */
  readonly fill: number | null;
  /** Minst ett tomt fack för titeln. */
  readonly empty?: boolean;
  /** Antal fack (kanaler) titeln står i. Saknas = ett. Bara Vndy-bilden ritar facken. */
  readonly lanes?: number;
  /** Tomma fack av dem. Saknas = ett om titeln är tom (alla om fyllnaden är 0). */
  readonly emptyLanes?: number;
  /** Facknummer (1–60) när de är kända: titeln ritas i just de facken (Vndy). */
  readonly slotNos?: readonly number[];
  /** De tomma facken av slotNos (Vndy). Saknas = de sista `emptyLanes` av dem. */
  readonly emptySlotNos?: readonly number[];
}

/**
 * Facknummer ur awish_fill (Vndy skriver slot_nos och empty_slot_nos): heltal 1–60, sorterade
 * och unika. Inget giltigt = undefined (Awish skriver inga facknummer).
 */
export function slotNosOf(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const nos = [
    ...new Set(
      value
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= VNDY_LANE_COUNT),
    ),
  ].sort((a, b) => a - b);
  return nos.length > 0 ? nos : undefined;
}

/** Facknumren som GlyphSlot-fält (utelämnas när de inte är kända). */
export function slotNoFields(
  slotNos: unknown,
  emptySlotNos: unknown,
): Pick<GlyphSlot, "slotNos" | "emptySlotNos"> {
  const nos = slotNosOf(slotNos);
  if (!nos) return {};
  const empties = (slotNosOf(emptySlotNos) ?? []).filter((n) => nos.includes(n));
  return { slotNos: nos, emptySlotNos: empties };
}

/** Flottans läge → bildens läge. Startklar, ström av, tom snart och i drift = ok. */
export function glyphStatusOf(status: FleetStatus): GlyphStatus {
  switch (status) {
    case "offline":
      return "offline";
    case "tom":
      return "empty";
    case "fyll-pa":
      return "refill";
    default:
      return "ok";
  }
}

/**
 * Awish-facken (en rad per titel) → skärmens fack. Fyllnad = pack ÷ kapacitet; tom när
 * något fack för titeln är tomt eller inga pack finns. Titeln saknas i namnlistan = hoppas över.
 * Ordningen behålls.
 */
export function slotsFromFill(
  rows: readonly AwishFillRow[] | null | undefined,
  titleName: (titleId: string) => string | null | undefined,
): GlyphSlot[] {
  if (!rows) return [];
  const out: GlyphSlot[] = [];
  for (const r of rows) {
    const title = titleName(r.title_id)?.trim();
    if (!title) continue;
    const fill = r.capacity > 0 ? clamp01(r.units / r.capacity) : null;
    const lanes = Math.max(1, Math.trunc(Number(r.channels) || 1));
    out.push({
      title,
      fill,
      empty: r.empty > 0 || r.units <= 0,
      lanes,
      emptyLanes: r.units <= 0 ? lanes : Math.min(lanes, Math.max(0, Math.trunc(r.empty || 0))),
      ...slotNoFields(r.slot_nos, r.empty_slot_nos),
    });
  }
  return out;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** Fyllnaden som stapelns ton: tom, låg (≤ 25 %, som Fyll på i dag) eller ok. */
export type CellTone = "empty" | "low" | "ok" | "unknown";

export interface ScreenCell {
  readonly title: string;
  /** 0–1, eller null = okänd. */
  readonly fill: number | null;
  readonly empty: boolean;
  readonly tone: CellTone;
}

export interface ScreenGrid {
  readonly cols: number;
  readonly rows: number;
  readonly cells: readonly ScreenCell[];
  /** Fack som inte får plats ("+3" i sista rutan). 0 = alla syns. */
  readonly more: number;
}

const LOW_FILL = 0.25;

export function cellOf(slot: GlyphSlot): ScreenCell {
  const fill = slot.fill === null || slot.fill === undefined ? null : clamp01(slot.fill);
  const empty = slot.empty === true || fill === 0;
  const tone: CellTone = empty
    ? "empty"
    : fill === null
      ? "unknown"
      : fill <= LOW_FILL
        ? "low"
        : "ok";
  return { title: slot.title, fill: empty ? 0 : fill, empty, tone };
}

/** Största rutnät per storlek (kolumner × rader). */
const MAX_GRID: Readonly<Record<GlyphSize, readonly [number, number]>> = {
  xs: [0, 0],
  s: [0, 0],
  m: [2, 2],
  l: [2, 3],
  xl: [3, 4],
};

/**
 * Skärmens rutnät. Få fack = två kolumner (större bilder); fler än fyra i xl = tre. Får inte
 * alla plats blir sista rutan "+N". Tomma fack sorteras inte om: ordningen är automatens.
 */
export function screenGrid(size: GlyphSize, slots: readonly GlyphSlot[] | undefined): ScreenGrid {
  const [maxCols, maxRows] = MAX_GRID[size];
  const all = (slots ?? []).map(cellOf);
  if (maxCols === 0 || all.length === 0) return { cols: 0, rows: 0, cells: [], more: 0 };
  const cols = all.length <= 4 ? Math.min(2, maxCols) : maxCols;
  const capacity = cols * maxRows;
  const fits = all.length <= capacity;
  const shown = fits ? all : all.slice(0, capacity - 1);
  const more = fits ? 0 : all.length - shown.length;
  const rows = Math.max(1, Math.ceil((shown.length + (more > 0 ? 1 : 0)) / cols));
  return { cols, rows, cells: shown, more };
}

/** Vndy-automatens fack: 6 hyllor × 10 fack, numrerade 1–60 uppifrån, vänster till höger. */
export const VNDY_SHELVES = 6;
export const VNDY_LANES_PER_SHELF = 10;
export const VNDY_LANE_COUNT = VNDY_SHELVES * VNDY_LANES_PER_SHELF;

/** Ett fack bakom glaset: titelns pack och fyllnadens ton. */
export interface LaneCell {
  readonly title: string;
  /** Tomt fack: grått med röd kant. */
  readonly empty: boolean;
  readonly tone: CellTone;
}

/**
 * Titlarna → Vndy-automatens 60 fack (index 0 = fack 01). Med facknummer (slotNos) hamnar
 * titeln i just de facken, och emptySlotNos säger vilka av dem som är tomma; annars fylls facken i titlarnas ordning, `lanes` fack per titel
 * (de tomma sist). Fack utan titel (dolda breda fack, oanvända) = null: tom spiral.
 * Titlar som inte får plats ritas inte.
 */
export function vndyLanes(slots: readonly GlyphSlot[] | undefined): (LaneCell | null)[] {
  const out: (LaneCell | null)[] = Array.from({ length: VNDY_LANE_COUNT }, () => null);
  const placed: { slot: GlyphSlot; cell: ScreenCell }[] = [];
  // Först titlarna med kända facknummer, så att resten fyller de lediga facken.
  for (const slot of slots ?? []) {
    const cell = cellOf(slot);
    const nos = (slot.slotNos ?? []).filter(
      (n) => Number.isInteger(n) && n >= 1 && n <= VNDY_LANE_COUNT,
    );
    if (nos.length === 0) {
      placed.push({ slot, cell });
      continue;
    }
    // Tomma fack efter nummer när de är kända, annars de sista av titelns fack.
    const emptySet =
      cell.empty && slot.emptySlotNos && slot.emptySlotNos.length > 0
        ? new Set(slot.emptySlotNos)
        : null;
    const empties = emptyLaneCount(slot, cell, nos.length);
    nos.forEach((n, i) => {
      const empty = emptySet ? emptySet.has(n) || slot.fill === 0 : i >= nos.length - empties;
      out[n - 1] = laneOf(cell, empty);
    });
  }
  let next = 0;
  for (const { slot, cell } of placed) {
    const n = Math.max(1, Math.trunc(slot.lanes ?? 1));
    const empties = emptyLaneCount(slot, cell, n);
    for (let i = 0; i < n; i++) {
      while (next < VNDY_LANE_COUNT && out[next] !== null) next++;
      if (next >= VNDY_LANE_COUNT) return out;
      out[next] = laneOf(cell, i >= n - empties);
    }
  }
  return out;
}

function emptyLaneCount(slot: GlyphSlot, cell: ScreenCell, lanes: number): number {
  if (!cell.empty) return 0;
  if (slot.emptyLanes !== undefined)
    return Math.max(0, Math.min(lanes, Math.trunc(slot.emptyLanes)));
  return slot.fill === 0 ? lanes : 1;
}

function laneOf(cell: ScreenCell, empty: boolean): LaneCell {
  return { title: cell.title, empty, tone: empty ? "empty" : cell.tone };
}

const STATUS_TEXT: Readonly<Record<GlyphStatus, string>> = {
  ok: "I drift",
  refill: "Behöver fyllas på",
  empty: "Tom",
  offline: "Offline",
};

export function glyphStatusText(status: GlyphStatus): string {
  return STATUS_TEXT[status];
}

const LOOK_TEXT: Readonly<Record<MachineLook, string>> = {
  stjarnor: "svart automat med stjärnor",
  gul: "gul automat",
  vndy: "glasfront-automat med 60 fack",
};

/**
 * Skärmläsarens text: "BL-001, gul automat. Behöver fyllas på. 6 fack, 2 tomma."
 * Utan namn: "Automat, svart med stjärnor. I drift."
 */
export function glyphAriaLabel(input: {
  readonly look: MachineLook;
  readonly status: GlyphStatus;
  readonly slots?: readonly GlyphSlot[];
  readonly name?: string | null;
}): string {
  const lookText = LOOK_TEXT[input.look] ?? LOOK_TEXT[DEFAULT_MACHINE_LOOK];
  const head = input.name?.trim() ? `${input.name.trim()}, ${lookText}` : capitalize(lookText);
  const parts = [`${head}.`, `${STATUS_TEXT[input.status]}.`];
  const slots = input.slots ?? [];
  if (slots.length > 0 && input.status !== "offline") {
    const empty = slots.map(cellOf).filter((c) => c.empty).length;
    const n = slots.length;
    const packs = `${n} ${n === 1 ? "titel" : "titlar"}`;
    parts.push(empty > 0 ? `${packs}, ${empty} ${empty === 1 ? "tom" : "tomma"}.` : `${packs}.`);
  }
  return parts.join(" ");
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Etiketten för utseendet ("Svart med stjärnor", "Gul"). */
export function lookLabel(look: MachineLook): string {
  return MACHINE_LOOK_LABEL[look];
}
