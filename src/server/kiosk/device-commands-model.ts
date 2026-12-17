/**
 * Fjärrkommandon till automaten (kiosk_device_commands, docs/automat-api.md B.3): rena regler.
 *
 * - Typerna, deras argument, hur länge de gäller och gränserna per automat.
 * - Livscykeln: queued → delivered → deferred ⇄ running → succeeded | failed | unsupported.
 *   Servern tar bara emot steg framåt; ett avslutat läge är slutgiltigt. Undantag: ett avslutat
 *   svar från automaten för ett kommando som gått ut eller avbrutits sparas ändå (automaten
 *   gjorde något, t.ex. föll ett pack ut vid ett test).
 * - Inget kommando lämnar ut varor för ett köp, och betalspärren släpps aldrig härifrån.
 */

import { z } from "zod";

export const DEVICE_COMMAND_KINDS = [
  "sync_now",
  "restart_app",
  "reboot",
  "test_vend",
  "resume_after_fault",
  "read_diagnostics",
  "upload_logs",
  "screenshot",
] as const;
export type DeviceCommandKind = (typeof DEVICE_COMMAND_KINDS)[number];

export const OPEN_STATUSES = ["queued", "delivered", "deferred", "running"] as const;
export const DEVICE_RESULT_STATUSES = [
  "running",
  "deferred",
  "succeeded",
  "failed",
  "unsupported",
] as const;
export const TERMINAL_STATUSES = [
  "succeeded",
  "failed",
  "unsupported",
  "expired",
  "cancelled",
] as const;
export type DeviceCommandStatus =
  (typeof OPEN_STATUSES)[number] | (typeof TERMINAL_STATUSES)[number];
export type DeviceResultStatus = (typeof DEVICE_RESULT_STATUSES)[number];

export const DEVICE_COMMAND_LABEL: Record<DeviceCommandKind, string> = {
  sync_now: "Synka nu",
  restart_app: "Starta om appen",
  reboot: "Starta om automaten",
  test_vend: "Testa fack",
  resume_after_fault: "Återuppta efter fel",
  read_diagnostics: "Läs diagnostik",
  upload_logs: "Hämta loggar",
  screenshot: "Skärmbild",
};

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Hur länge ett kommando gäller (serverns standard, B.3). */
export const COMMAND_EXPIRY_MS: Record<DeviceCommandKind, number> = {
  sync_now: 10 * MIN,
  read_diagnostics: 15 * MIN,
  screenshot: 15 * MIN,
  upload_logs: HOUR,
  restart_app: 2 * HOUR,
  reboot: 2 * HOUR,
  test_vend: 2 * HOUR,
  resume_after_fault: 2 * HOUR,
};

/** Högst så många kommandon av typen per automat och fönster (test_vend: per fack). */
export const COMMAND_RATE: Partial<Record<DeviceCommandKind, { max: number; windowMs: number }>> = {
  reboot: { max: 3, windowMs: HOUR },
  restart_app: { max: 6, windowMs: HOUR },
  test_vend: { max: 1, windowMs: 10 * MIN },
  screenshot: { max: 10, windowMs: HOUR },
  upload_logs: { max: 6, windowMs: HOUR },
};

/** Uppladdningarna: filtyp och största storlek. */
export const UPLOAD_SPEC = {
  upload_logs: { ext: "zip", contentType: "application/zip", maxBytes: 20 * 1024 * 1024 },
  screenshot: { ext: "png", contentType: "image/png", maxBytes: 5 * 1024 * 1024 },
} as const;
export type UploadKind = keyof typeof UPLOAD_SPEC;

export function isUploadKind(kind: string): kind is UploadKind {
  return kind === "upload_logs" || kind === "screenshot";
}

const slotCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][0-9]{1,2}$/, "Välj ett fack.");

/** Det webben skickar (rollen kontrolleras i tjänsten, ./device-commands.ts). */
export const createDeviceCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sync_now") }),
  z.object({ kind: z.literal("restart_app") }),
  z.object({
    kind: z.literal("reboot"),
    confirmed: z.literal(true, { message: "Bekräfta först." }),
  }),
  z.object({
    kind: z.literal("test_vend"),
    slot: slotCode,
    confirmed: z.literal(true, { message: "Bekräfta först." }),
  }),
  z.object({ kind: z.literal("resume_after_fault") }),
  z.object({ kind: z.literal("read_diagnostics") }),
  z.object({
    kind: z.literal("upload_logs"),
    sinceHours: z.number().int().min(1).max(168).default(24),
  }),
  z.object({ kind: z.literal("screenshot") }),
]);

export const createDeviceCommandInput = z.object({
  machineId: z.string().uuid(),
  command: createDeviceCommandSchema,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/, "Ladda om sidan och försök igen."),
});

export type CreateDeviceCommand = z.infer<typeof createDeviceCommandSchema>;

/** Argumenten som sparas och skickas till automaten (upload läggs till vid hämtningen). */
export function commandArgs(
  c: CreateDeviceCommand,
  ctx: { now: number; vendLatch: string | null },
): Record<string, unknown> {
  switch (c.kind) {
    case "test_vend":
      return { slot: c.slot };
    case "resume_after_fault":
      return ctx.vendLatch ? { expectedFault: ctx.vendLatch } : {};
    case "upload_logs":
      return { sinceMs: ctx.now - c.sinceHours * HOUR };
    default:
      return {};
  }
}

const RANK: Record<DeviceCommandStatus, number> = {
  queued: 0,
  delivered: 1,
  deferred: 2,
  running: 3,
  succeeded: 4,
  failed: 4,
  unsupported: 4,
  expired: 4,
  cancelled: 4,
};

export function isTerminal(s: DeviceCommandStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(s);
}

export type TransitionOutcome =
  | { kind: "apply"; status: DeviceCommandStatus }
  | { kind: "noop" }
  /** Ett annat avslutat läge för ett redan avslutat kommando: ignoreras och loggas. */
  | { kind: "conflict" };

/** Vad ett svar från automaten gör med ett sparat läge. */
export function transition(
  stored: DeviceCommandStatus,
  next: DeviceResultStatus,
): TransitionOutcome {
  if (stored === next) return { kind: "noop" };
  if (stored === "expired" || stored === "cancelled") {
    // Automaten gjorde något ändå: ett avslutat svar sparas; running/deferred ignoreras.
    return isTerminal(next) ? { kind: "apply", status: next } : { kind: "noop" };
  }
  if (isTerminal(stored)) return isTerminal(next) ? { kind: "conflict" } : { kind: "noop" };
  // deferred ⇄ running: running → deferred är tillåtet bara innan den startat (ingen sådan väg).
  if (RANK[next] > RANK[stored]) return { kind: "apply", status: next };
  return { kind: "noop" };
}

export const commandResultSchema = z.object({
  id: z.string().uuid("Ogiltigt id."),
  status: z.enum(DEVICE_RESULT_STATUSES, { message: "Okänt läge." }),
  at: z.number().int().min(0).max(4_102_444_800_000).optional(),
  reasonCode: z
    .string()
    .regex(/^[a-z_]{1,40}$/, "Ogiltig orsak.")
    .nullable()
    .optional(),
  detail: z.string().max(300).nullable().optional(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const commandResultsSchema = z.object({
  results: z.array(commandResultSchema).max(50, "Högst 50 svar per anrop."),
});

/** Största svar (JSON, byte). Större sparas förkortat. */
export const MAX_RESULT_BYTES = 32 * 1024;

export function boundedResult(
  r: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!r) return null;
  const text = JSON.stringify(r);
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes <= MAX_RESULT_BYTES ? r : { truncated: true, bytes };
}

/** Panelens text för läget. */
export function commandStatusText(s: DeviceCommandStatus): string {
  switch (s) {
    case "queued":
      return "Väntar på automaten";
    case "delivered":
      return "Hämtat av automaten";
    case "deferred":
      return "Väntar tills automaten är ledig";
    case "running":
      return "Pågår";
    case "succeeded":
      return "Klart";
    case "failed":
      return "Misslyckades";
    case "unsupported":
      return "Appen kan inte det än";
    case "expired":
      return "Gick ut";
    case "cancelled":
      return "Avbrutet";
  }
}

/** Automatens orsaker (busyReason och felkoder) på svenska. */
export const REASON_TEXT: Record<string, string> = {
  reader_session: "kortläsaren är upptagen",
  unfinished_order: "ett köp pågår",
  cart: "någon handlar",
  recent_touch: "någon rörde skärmen nyss",
  service_menu: "servicemenyn är öppen",
  motor_running: "en motor går",
  payment_latch: "beslut i Att granska först",
  latch_changed: "felet har ändrats sedan du tryckte",
  empty: "facket är tomt",
  rate_limited: "för tätt inpå förra gången",
  interrupted: "avbröts av en omstart",
  too_large: "filen blev för stor",
};
