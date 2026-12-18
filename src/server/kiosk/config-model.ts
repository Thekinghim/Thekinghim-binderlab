/**
 * Inställningarna som automaten hämtar (GET /api/automat/v1/config), schema 1. Ren kod:
 * bygger kroppen ur utkastet och räknar fingeravtrycket. Se docs/automat-api.md.
 *
 * Regler som enheten följer:
 * - priceOre 0 = "Ej i försäljning" (PlanogramSlot.forSale).
 * - En tom `slots` ändrar aldrig automatens planogram: enheten behåller sitt eget tills en
 *   version med minst ett fack kommer (vid kopplingen och för en obekräftad enhet).
 * - imageUrl och imageSha256: titelns bild (kiosk_media) när den finns; annars null och
 *   enheten använder sina egna bilder.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import type { ConfigTheme } from "./theme-model";

export const CONFIG_SCHEMA = 1;

export interface ConfigSlot {
  readonly code: string;
  readonly motorAddr: number;
  readonly motorSlot: number;
  readonly titleId: string | null;
  readonly title: string | null;
  readonly name: string;
  readonly priceOre: number;
  readonly capacity: number | null;
  readonly hidden: boolean;
  readonly stopped: boolean;
  readonly category: "booster" | "box" | "graded" | null;
  readonly isPopular: boolean;
  readonly isNew: boolean;
  readonly imageUrl: string | null;
  /** sha256 (gemener) av bilden; finns bara när imageUrl finns (B.8, media.sha256). */
  readonly imageSha256?: string;
}

export interface ConfigCommand {
  readonly id: string;
  readonly slot: string;
  readonly kind: "refill" | "count" | "waste";
  readonly quantity: number;
  readonly expectedQuantity: number | null;
}

export interface ConfigDecision {
  readonly orderRef: string;
  readonly decision: "REFUND_APPROVED" | "NO_REFUND";
  readonly decidedAt: string;
}

export interface ConfigBody {
  readonly schema: typeof CONFIG_SCHEMA;
  readonly revision: number;
  readonly publishedAt: string;
  readonly machine: {
    readonly code: string;
    readonly name: string;
    readonly stopped: boolean;
    readonly stoppedReason: string | null;
  };
  readonly slots: readonly ConfigSlot[];
  readonly commands: readonly ConfigCommand[];
  readonly decisions: readonly ConfigDecision[];
  readonly theme: ConfigTheme | null;
}

/** Utkastet som publiceringen läser (./publish.ts). */
export interface ConfigDraft {
  readonly machine: { code: string; name: string };
  readonly controls: { stoppedAt: Date | string | null; stoppedReason: string | null } | null;
  readonly slots: ReadonlyArray<{
    readonly code: string;
    readonly motorAddr: number;
    readonly motorSlot: number;
    readonly titleId: string | null;
    readonly titleName: string | null;
    readonly displayName: string | null;
    readonly priceOre: number | null;
    readonly capacity: number | null;
    readonly hidden: boolean;
    readonly stoppedAt: Date | string | null;
    readonly category: "booster" | "box" | "graded" | null;
    readonly isPopular: boolean;
    readonly isNew: boolean;
    /** Titelns bild (kiosk_media), eller null. */
    readonly image?: { readonly url: string; readonly sha256: string } | null;
  }>;
  readonly commands: readonly ConfigCommand[];
  readonly decisions: readonly ConfigDecision[];
  readonly theme: ConfigTheme | null;
}

/** Fack sorterade som på automaten: bokstav, sedan nummer (A2 före A10). */
export function compareSlotCodes(a: string, b: string): number {
  const ra = /^([A-Z])(\d+)$/.exec(a);
  const rb = /^([A-Z])(\d+)$/.exec(b);
  if (!ra || !rb) return a < b ? -1 : a > b ? 1 : 0;
  if (ra[1] !== rb[1]) return ra[1]! < rb[1]! ? -1 : 1;
  return Number(ra[2]) - Number(rb[2]);
}

/** Kroppen för en version. */
export function buildConfigBody(
  draft: ConfigDraft,
  meta: { revision: number; publishedAt: string },
): ConfigBody {
  const slots = [...draft.slots]
    .sort((a, b) => compareSlotCodes(a.code, b.code))
    .map((s): ConfigSlot => ({
      code: s.code,
      motorAddr: s.motorAddr,
      motorSlot: s.motorSlot,
      titleId: s.titleId,
      title: s.titleName,
      // Binderlabs titel går före automatens eget namn (det som kom med automatens planogram).
      name: s.titleName ?? s.displayName ?? `Fack ${s.code}`,
      // Inget pris eller ingen titel = inte till salu.
      priceOre: s.titleId === null && s.displayName === null ? 0 : (s.priceOre ?? 0),
      capacity: s.capacity,
      hidden: s.hidden,
      stopped: s.stoppedAt !== null,
      category: s.category,
      isPopular: s.isPopular,
      isNew: s.isNew,
      imageUrl: s.image?.url ?? null,
      // Bara med en bild, så att fingeravtrycket för fack utan bild inte ändras.
      ...(s.image ? { imageSha256: s.image.sha256 } : {}),
    }));
  return {
    schema: CONFIG_SCHEMA,
    revision: meta.revision,
    publishedAt: meta.publishedAt,
    machine: {
      code: draft.machine.code,
      name: draft.machine.name,
      stopped: draft.controls?.stoppedAt != null,
      stoppedReason:
        draft.controls?.stoppedAt != null ? (draft.controls.stoppedReason ?? null) : null,
    },
    slots,
    commands: [...draft.commands].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    decisions: [...draft.decisions].sort((a, b) =>
      a.orderRef < b.orderRef ? -1 : a.orderRef > b.orderRef ? 1 : 0,
    ),
    theme: draft.theme,
  };
}

/**
 * En version som inte kommer från en redigerare (stopp, antalskommandon, granskningens beslut):
 * utgår från den senast publicerade versionen och byter bara sin egen del. Facken, priserna och
 * temat är de publicerade; utkastet (osparade priser, fack, ett sparat men inte skickat tema)
 * skickas bara med Styrningens eller Temats förhandsvisning. Fackens stopp följer utkastet för
 * fack som finns i den publicerade versionen; stoppen för automaten likaså.
 */
export function carryOverBody(prev: ConfigBody | null, next: ConfigBody): ConfigBody {
  const stopped = new Map(next.slots.map((s) => [s.code, s.stopped]));
  return {
    schema: CONFIG_SCHEMA,
    revision: next.revision,
    publishedAt: next.publishedAt,
    machine: next.machine,
    slots: (prev?.slots ?? []).map((s) => {
      const st = stopped.get(s.code);
      return st === undefined || st === s.stopped ? s : { ...s, stopped: st };
    }),
    commands: next.commands,
    decisions: next.decisions,
    theme: prev?.theme ?? null,
  };
}

/** Det som ändrats i ett fack i en version som automaten inte kvitterat än. */
export type PendingSlotChange =
  "nytt" | "titel" | "pris" | "kapacitet" | "bild" | "dold" | "visas" | "stopp" | "start";

/**
 * Fackets bild som jämförs mellan versioner: bildens sha256 (samma bild på en ny adress är
 * ingen ändring), annars adressen, annars null (ingen bild).
 */
export function slotImageKey(s: Pick<ConfigSlot, "imageUrl" | "imageSha256">): string | null {
  return s.imageSha256 ?? s.imageUrl ?? null;
}

/** Facken i en sparad versions kropp (tål en ofullständig eller gammal kropp). */
export function slotsOfBody(body: unknown): ConfigSlot[] {
  const slots = (body as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) return [];
  return slots.filter(
    (s): s is ConfigSlot =>
      s !== null && typeof s === "object" && typeof (s as { code?: unknown }).code === "string",
  );
}

/**
 * Per fack: vad som skiljer den senast skickade versionen från den som automaten senast
 * tillämpat (applied null = ingen version tillämpad än). Fack utan skillnad saknas i svaret.
 * En tom fackslista i den senaste versionen ändrar aldrig automatens planogram (se ovan) och
 * ger därför inget.
 */
export function pendingSlotChanges(
  latest: readonly ConfigSlot[],
  applied: readonly ConfigSlot[] | null,
): Map<string, PendingSlotChange[]> {
  const out = new Map<string, PendingSlotChange[]>();
  const before = new Map((applied ?? []).map((s) => [s.code, s]));
  for (const s of latest) {
    const a = before.get(s.code);
    const changes: PendingSlotChange[] = [];
    if (!a) changes.push("nytt");
    else {
      if (a.titleId !== s.titleId || a.name !== s.name) changes.push("titel");
      if (a.priceOre !== s.priceOre) changes.push("pris");
      if (a.capacity !== s.capacity) changes.push("kapacitet");
      if (slotImageKey(a) !== slotImageKey(s)) changes.push("bild");
      if (a.hidden !== s.hidden) changes.push(s.hidden ? "dold" : "visas");
      if (a.stopped !== s.stopped) changes.push(s.stopped ? "stopp" : "start");
    }
    if (changes.length > 0) out.set(s.code, changes);
  }
  return out;
}

/** JSON med nycklarna i bokstavsordning på varje nivå (samma innehåll = samma text). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Fingeravtrycket: sha256 av innehållet utan versionsnumret och tiden, så att samma utkast
 * ger samma fingeravtryck (förhandsvisningen i steg 2 jämför det).
 */
export function configFingerprint(body: ConfigBody): string {
  const content: Record<string, unknown> = { ...body };
  delete content.revision;
  delete content.publishedAt;
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

/** Det automaten får när den inte är bekräftad eller ingen version finns: tom planogram. */
export function emptyConfigBody(machine: { code: string; name: string }, now: Date): ConfigBody {
  return buildConfigBody(
    { machine, controls: null, slots: [], commands: [], decisions: [], theme: null },
    { revision: 0, publishedAt: now.toISOString() },
  );
}

// ---------------------------------------------------------------------------
// Kvittensen (POST /config/ack)
// ---------------------------------------------------------------------------

export const ackSchema = z.object({
  revision: z.number().int().min(1, "Ogiltig version.").max(2_000_000_000),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/, "Ogiltigt fingeravtryck."),
  status: z.enum(["applied", "rejected"]),
  reason: z.string().max(300).optional(),
  commands: z
    .array(
      z.object({
        id: z.string().uuid(),
        status: z.enum(["applied", "conflict"]),
        quantityAfter: z.number().int().min(0).max(999).nullable().optional(),
      }),
    )
    .max(500)
    .default([]),
  decisions: z
    .array(z.object({ orderRef: z.string().min(1).max(80), applied: z.literal(true) }))
    .max(500)
    .default([]),
});

export type AckInput = z.infer<typeof ackSchema>;
