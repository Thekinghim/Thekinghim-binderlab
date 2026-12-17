/**
 * Raderna i Att göra utanför reglerna (Awish-kontot, ny automat, bokföringen) som Hem visar dem. Ren
 * funktion: texterna kommer från Att göras extraTodos, så att Hem och Att göra säger samma.
 */

import { extraTodos, vndyCountHref } from "../att-gora/_lib/model";
import { monthText } from "../ekonomi/_lib/view";
import type { HomeExtraTodo } from "./model";

/** Vart raderna utanför reglerna leder (samma knappar som överst på Att göra). */
const EXTRA_HREF: Record<string, string> = {
  "awish-expiry": "/datakallor",
  "new-machines": "/att-gora",
  bokforing: "/ekonomi?vy=bokforing",
  // Awish saknar köp: läs in köpen från Nayax (Datakällor → Nayax).
  "stock-gap": "/datakallor#nayax",
  // Vndy-varor utan titel: välj titeln under Datakällor → Vndy (Varor och titlar).
  "vndy-products": "/datakallor#vndy-varor",
  // Titlar utan packbild: raden står på Att göra.
  "title-images": "/att-gora",
  // Köp i automater med Egen app att granska: listan står på Att göra.
  "kiosk-review": "/att-gora#att-granska",
};

/** Raderna utanför reglerna som Hem visar dem, med samma texter som Att göra. */
export function homeExtraTodos(input: {
  bokforingMonth: string | null;
  newMachines: number;
  awishExpiry?: { text: string; level: "now" | "soon" } | null;
  /** Startklar-raden (readinessTodo): texten och formuläret för nästa steg. */
  startklar?: { title: string; href: string } | null;
  /** Köp i dag som Awish saknar, räknade från saldot. */
  missingSales?: number;
  /** Varor utan titel i facken i kopplade Vndy-automater. */
  vndyUnmatched?: number;
  /** Aktiva titlar utan packbild. */
  titlesWithoutImage?: readonly string[];
  /** Vndy-fack som behöver räknas, per automat. */
  vndyToCount?: readonly { machineId: string; code: string; slotNos: readonly number[] }[];
  /** Köp i automater med Egen app att granska (ägare och admin). */
  kioskReview?: number;
}): HomeExtraTodo[] {
  return extraTodos({
    bokforingMonth: input.bokforingMonth ? monthText(input.bokforingMonth) : null,
    newMachines: input.newMachines,
    awishExpiry: input.awishExpiry ?? null,
    startklar: input.startklar ?? null,
    missingSales: input.missingSales ?? 0,
    vndyUnmatched: input.vndyUnmatched ?? 0,
    titlesWithoutImage: input.titlesWithoutImage ?? [],
    vndyToCount: input.vndyToCount ?? [],
    kioskReview: input.kioskReview ?? 0,
  }).map((e) => ({
    ...e,
    href:
      e.key === "startklar" && input.startklar
        ? input.startklar.href
        : (vndyCountHref(e.key) ?? EXTRA_HREF[e.key] ?? "/att-gora"),
  }));
}
