/**
 * Antal från webben till automaten (kiosk_stock_commands): rena regler. Ett kommando är alltid
 * typat (påfyllning, inventering eller svinn) och blir en lagerhändelse först när automaten
 * kvitterat att det utförts. Inget härleds någonsin ur att antalet gick upp eller ner.
 *
 * - Påfyllning och svinn är ändringar (n pack) och kräver automatens antal som webben såg
 *   (expectedQuantity): automaten jämför (CAS) och svarar 'conflict' om antalet hunnit ändras.
 * - Inventering är ett absolut antal.
 * - Ett kommando från Lager (origin 'lager') har redan sin lagerhändelse: kvittensen skriver
 *   ingen till.
 * - En konflikt skriver ingen lagerhändelse (automatens antal sparas i facket; nästa
 *   räkning stämmer av).
 */

import { z } from "zod";

export const STOCK_COMMAND_KINDS = ["refill", "count", "waste"] as const;
export type StockCommandKind = (typeof STOCK_COMMAND_KINDS)[number];
export type StockCommandOrigin = "panel" | "lager" | "fyll_pa";

export const COMMAND_KIND_LABEL: Record<StockCommandKind, string> = {
  refill: "Påfyllning",
  count: "Inventering",
  waste: "Svinn",
};

/** Ett väntande kommando gäller så här länge; sedan avbryts det och används aldrig sent. */
export const COMMAND_TTL_MS = 24 * 3_600_000;

export const stockCommandSchema = z
  .object({
    machineId: z.string().uuid("Automaten saknas."),
    slotId: z.string().uuid("Välj ett fack."),
    kind: z.enum(STOCK_COMMAND_KINDS, { message: "Välj påfyllning, inventering eller svinn." }),
    quantity: z
      .number({ message: "Ange ett antal." })
      .int("Ange ett helt antal.")
      .min(0, "Antalet kan inte vara negativt.")
      .max(999, "Högst 999 pack."),
    expectedQuantity: z.number().int().min(0).max(999).nullable().optional(),
    fromLocationId: z.string().uuid().nullable().optional(),
    note: z.string().trim().max(200, "Högst 200 tecken.").nullable().optional(),
    origin: z.enum(["panel", "fyll_pa"]).default("panel"),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "Ladda om sidan och försök igen."),
  })
  .superRefine((v, ctx) => {
    if (v.kind !== "count" && v.quantity < 1) {
      ctx.addIssue({ code: "custom", path: ["quantity"], message: "Ange minst 1 pack." });
    }
    if (v.kind !== "count" && (v.expectedQuantity === null || v.expectedQuantity === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["expectedQuantity"],
        message: "Automatens antal saknas. Vänta tills automaten har räknat facket.",
      });
    }
    if (v.kind === "waste" && v.expectedQuantity != null && v.quantity > v.expectedQuantity) {
      ctx.addIssue({
        code: "custom",
        path: ["quantity"],
        message: "Svinnet kan inte vara större än antalet i facket.",
      });
    }
  });

export type StockCommandInput = z.infer<typeof stockCommandSchema>;

/** Kan kommandot skickas? Samma regler som schemat ovan, för formuläret (stock-sheet.tsx). */
export function stockCommandProblem(
  kind: StockCommandKind,
  n: number,
  current: number | null,
): string | null {
  if (!Number.isInteger(n) || n < 0 || n > 999) return "Ange ett antal mellan 0 och 999.";
  if (kind !== "count" && n < 1) return "Ange minst 1 pack.";
  if (kind !== "count" && current === null) {
    return "Automaten har inte rapporterat antalet i facket. Gör en inventering först.";
  }
  if (kind === "waste" && current !== null && n > current)
    return "Svinnet kan inte vara större än antalet i facket.";
  return null;
}

/** Antalet i facket efter kommandot, räknat från antalet webben såg. */
export function quantityAfter(
  kind: StockCommandKind,
  quantity: number,
  current: number | null,
): number {
  if (kind === "count") return quantity;
  const base = current ?? 0;
  return Math.min(999, Math.max(0, kind === "refill" ? base + quantity : base - quantity));
}

/** "Påfyllning +3 i A1", "Inventering 6 i A1", "Svinn −1 i A1". */
export function commandLine(kind: StockCommandKind, quantity: number, slotCode: string): string {
  const amount =
    kind === "count" ? `${quantity}` : kind === "refill" ? `+${quantity}` : `−${quantity}`;
  return `${COMMAND_KIND_LABEL[kind]} ${amount} i ${slotCode}`;
}

/**
 * Lagerhändelsen som ett kvitterat kommando ger, eller null: bara ett utfört kommando som inte
 * kom från Lager (där händelsen redan finns).
 */
export function commandStockEffect(
  command: { kind: StockCommandKind; quantity: number; origin: StockCommandOrigin },
  ackStatus: "applied" | "conflict",
): { kind: StockCommandKind; n: number } | null {
  if (ackStatus !== "applied") return null;
  if (command.origin === "lager") return null;
  if (command.kind !== "count" && command.quantity <= 0) return null;
  return { kind: command.kind, n: command.quantity };
}

/**
 * Lager registrerar per titel, ett kommando gäller ett fack: kommandot skapas bara när titeln
 * ligger i exakt ett levande fack i automaten och facket har ett känt antal.
 */
export function lagerCommandSlot<
  S extends { id: string; titleId: string | null; quantity: number | null },
>(slots: readonly S[], titleId: string): S | null {
  const holding = slots.filter((s) => s.titleId === titleId);
  if (holding.length !== 1) return null;
  const only = holding[0]!;
  return only.quantity === null ? null : only;
}

export const LAGER_MULTI_SLOT_TEXT =
  "Fyll på per fack under Fyll på → Fack så att automaten får rätt antal.";

/** Automatens jämförelse för ett kommando: inventeringen är absolut och jämförs aldrig. */
export function commandExpectedQuantity(
  kind: StockCommandKind,
  expected: number | null | undefined,
): number | null {
  return kind === "count" ? null : (expected ?? null);
}

/** En rad i kvittningen mellan påfyllningar i appen och uttag som automaten (eller Awish) visat. */
export interface RefillLedgerRow {
  /** stock_events.seq (ordningen register_refill går igenom raderna i). */
  readonly seq: number;
  readonly atMs: number;
  /** Uttagets antal pack (positivt) eller påfyllningens antal. */
  readonly quantity: number;
  /** 'withdrawal': uttag (Automat-/Awish-påfyllning); 'app': påfyllning i appen. */
  readonly kind: "withdrawal" | "app";
  /** Påfyllningens stock_events.id ('app'). */
  readonly id?: string;
}

const NET_BEFORE_MS = 30 * 60_000;
const NET_AFTER_MS = 2 * 3_600_000;

/**
 * Hur mycket av varje påfyllning i appen som register_refill kvittade mot ett uttag som
 * automaten redan visat (samma genomgång som i 20270110000210: raderna i seq-ordning, ett
 * uttag används bara en gång, fönstret 30 minuter före till 2 timmar efter påfyllningen).
 * Den kvittade delen finns redan i automaten och blir inget kommando.
 */
export function appRefillOffsets(rows: readonly RefillLedgerRow[]): Map<string, number> {
  const out = new Map<string, number>();
  const withdrawals: { atMs: number; left: number }[] = [];
  for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
    if (r.kind === "withdrawal") {
      withdrawals.push({ atMs: r.atMs, left: r.quantity });
      continue;
    }
    let need = r.quantity;
    for (const w of withdrawals) {
      if (need === 0) break;
      if (w.left > 0 && w.atMs >= r.atMs - NET_BEFORE_MS && w.atMs <= r.atMs + NET_AFTER_MS) {
        const take = Math.min(need, w.left);
        w.left -= take;
        need -= take;
      }
    }
    if (r.id) out.set(r.id, r.quantity - need);
  }
  return out;
}
