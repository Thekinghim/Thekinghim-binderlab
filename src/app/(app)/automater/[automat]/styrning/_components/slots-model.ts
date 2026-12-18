/**
 * Fackeditorns rena regler (slots-model.test.ts): utkastet per fack, kronor ↔ öre, vad som
 * ändrats och fackets läge.
 */

import type { PendingSlotChange } from "@/server/kiosk/config-model";
import type { KioskCountStatus, KioskSlotView } from "@/server/kiosk/load";

export const COUNT_TEXT: Record<KioskCountStatus, string> = {
  raknat: "Räknat",
  uppskattat: "Uppskattat",
  behover_raknas: "Behöver räknas",
};

export interface SlotDraft {
  titleId: string;
  displayName: string;
  /** Kronor som text ("69", "69,50"); tom = inget pris. */
  price: string;
  capacity: string;
  hidden: boolean;
}

/** "69" → 6900, "69,5" → 6950, "" → null, ogiltigt → NaN. */
export function parseKr(text: string): number | null {
  const t = text
    .trim()
    .replace(/\s|\u00a0/g, "")
    .replace(",", ".");
  if (t === "") return null;
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(t)) return Number.NaN;
  const [whole, frac = ""] = t.split(".");
  return Number(whole) * 100 + Number((frac + "00").slice(0, 2));
}

/** 6900 → "69", 6950 → "69,50". */
export function oreToKrText(ore: number | null | undefined): string {
  if (ore === null || ore === undefined) return "";
  const kr = Math.floor(ore / 100);
  const rest = ore % 100;
  return rest === 0 ? String(kr) : `${kr},${String(rest).padStart(2, "0")}`;
}

export function initialDraft(s: KioskSlotView): SlotDraft {
  return {
    titleId: s.titleId ?? "",
    displayName: s.displayName ?? "",
    // 0 kr = inte till salu: fältet visas tomt ("–"), inte "0".
    price: s.priceOre === 0 ? "" : oreToKrText(s.priceOre),
    capacity: s.capacity === null ? "" : String(s.capacity),
    hidden: s.hidden,
  };
}

export type SlotRowPayload = {
  slotId: string;
  titleId: string | null;
  displayName: string | null;
  priceOre?: number;
  capacity: number | null;
  hidden: boolean;
};

/** Ett problem med utkastet för facket, eller null. */
export function draftProblem(d: SlotDraft, showPrices: boolean): string | null {
  if (showPrices) {
    const p = parseKr(d.price);
    if (p !== null && (!Number.isFinite(p) || p > 9_999_900))
      return "Priset skrivs i kronor, t.ex. 69 eller 69,50.";
  }
  const c = d.capacity.trim();
  if (c !== "" && !/^\d{1,3}$/.test(c)) return "Kapaciteten är ett antal pack (1–999).";
  if (c !== "" && Number(c) < 1) return "Kapaciteten är minst 1.";
  if (d.displayName.trim().length > 80) return "Namnet får vara högst 80 tecken.";
  return null;
}

/** Facken som har ändrats, som de skickas till servern (priset bara när det ändrats). */
export function changedRows(
  slots: readonly KioskSlotView[],
  drafts: Readonly<Record<string, SlotDraft>>,
  showPrices: boolean,
): SlotRowPayload[] {
  const out: SlotRowPayload[] = [];
  for (const s of slots) {
    const d = drafts[s.id];
    if (!d) continue;
    const i = initialDraft(s);
    const priceChanged = showPrices && d.price.trim() !== i.price;
    const same =
      d.titleId === i.titleId &&
      d.displayName.trim() === i.displayName &&
      !priceChanged &&
      d.capacity.trim() === i.capacity &&
      d.hidden === i.hidden;
    if (same) continue;
    const price = parseKr(d.price);
    out.push({
      slotId: s.id,
      titleId: d.titleId || null,
      displayName: d.displayName.trim() || null,
      ...(priceChanged ? { priceOre: price ?? 0 } : {}),
      capacity: d.capacity.trim() === "" ? null : Number(d.capacity.trim()),
      hidden: d.hidden,
    });
  }
  return out;
}

export type SlotState = "i_forsaljning" | "dold" | "stoppad" | "tom" | "ej_till_salu";

export const SLOT_STATE_TEXT: Record<SlotState, string> = {
  i_forsaljning: "I försäljning",
  dold: "Dold",
  stoppad: "Stoppad",
  tom: "Tom",
  ej_till_salu: "Ej i försäljning",
};

/** Fackets läge som det står i tabellen (stopp före dold före tom). */
export function slotState(
  s: Pick<
    KioskSlotView,
    "stopped" | "hidden" | "quantity" | "titleId" | "displayName" | "priceOre"
  >,
): SlotState {
  if (s.stopped) return "stoppad";
  if (s.hidden) return "dold";
  if (s.titleId === null && s.displayName === null) return "ej_till_salu";
  if (s.priceOre === 0) return "ej_till_salu";
  if (s.quantity === 0) return "tom";
  return "i_forsaljning";
}

/**
 * Ett tomt fack: ingen titel (i utkastet) och inget pris. Det har inget pris att skriva och
 * inget att stoppa. Ett fack med automatens eget namn och ett pris räknas inte som tomt.
 */
export function isEmptySlot(
  s: Pick<KioskSlotView, "titleId" | "priceOre">,
  d: Pick<SlotDraft, "titleId" | "price">,
): boolean {
  if (d.titleId) return false;
  const draftPrice = parseKr(d.price);
  return (s.priceOre ?? 0) === 0 && (draftPrice === null || draftPrice === 0);
}

const PENDING_TEXT: Record<PendingSlotChange, string> = {
  nytt: "facket",
  titel: "ny titel",
  pris: "nytt pris",
  kapacitet: "ny kapacitet",
  bild: "ny bild",
  dold: "döljs",
  visas: "visas",
  stopp: "stopp",
  start: "start",
};

/** "Väntar på automaten: nytt pris, stopp", eller null när inget väntar. */
export function pendingText(changes: readonly PendingSlotChange[]): string | null {
  if (changes.length === 0) return null;
  return `Väntar på automaten: ${changes.map((c) => PENDING_TEXT[c]).join(", ")}`;
}
