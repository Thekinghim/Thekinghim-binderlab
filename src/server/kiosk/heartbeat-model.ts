/**
 * Livstecknet från automaten (POST /api/automat/v1/heartbeat): fälten i synk del B och svaret
 * (docs/automat-api.md B.0–B.2). Ren kod.
 *
 * - `features`: det servern kan, så att automaten bara använder nya vägar och händelsetyper
 *   som finns. En typ listas under events.* först när den finns i EVENT_KINDS och i databasens
 *   kontroll (20270112000300_automat_handelser_validera.sql).
 * - `updateWindow`: nattfönstret för appbyten (ägarens beslut: 03–05 svensk tid, bara ledig).
 * - Hälsan sparas som JSON i kiosk_devices.health (högst 8 kB, okända fält tas bort).
 */

import { z } from "zod";

export const SERVER_FEATURES = [
  "commands.v1",
  "release.v1",
  "events.price_changed",
  "events.ota",
  "media.sha256",
  "errors.code",
  "ping.v1",
] as const;

export const UPDATE_WINDOW = { from: "03:00", to: "05:00", tz: "Europe/Stockholm" } as const;

/**
 * Testmaskiner (machines.is_test) får installera en ny appversion när som helst på dygnet
 * (utom minuten 23:59), så att en version kan provas direkt på kontoret. Appen installerar
 * ändå bara när automaten är ledig.
 */
export const TEST_UPDATE_WINDOW = { from: "00:00", to: "23:59", tz: "Europe/Stockholm" } as const;

/** Uppdateringsfönstret för en automat. */
export function updateWindowFor(isTest: boolean) {
  return isTest ? TEST_UPDATE_WINDOW : UPDATE_WINDOW;
}

/** Stickprov av livstecknet sparas högst så här ofta per enhet. */
export const HEARTBEAT_SAMPLE_MS = 5 * 60_000;

const reasonSv = z.string().trim().max(200).nullable().optional();
const optInt = (min: number, max: number) =>
  z.number().int().min(min).max(max).nullable().optional();

export const SCREENS = [
  "selling",
  "attract",
  "cart",
  "payment",
  "vending",
  "service",
  "out_of_order",
  "safe_mode",
  "pairing",
] as const;
export const BUSY_REASONS = [
  "reader_session",
  "unfinished_order",
  "cart",
  "recent_touch",
  "service_menu",
  "motor_running",
] as const;
export const OTA_STATES = [
  "idle",
  "downloading",
  "downloaded",
  "waiting_window",
  "waiting_idle",
  "installing",
  "failed",
] as const;

/**
 * Ett okänt värde i ett nytt fält ska aldrig stoppa livstecknet (det är automatens enda väg
 * till webben): ett fält som inte stämmer blir null i stället för 400.
 */
function lenient<T extends z.ZodTypeAny>(schema: T) {
  return z
    .unknown()
    .transform((v): z.infer<T> | null | undefined => {
      if (v === undefined) return undefined;
      const r = schema.safeParse(v);
      return r.success ? (r.data as z.infer<T>) : null;
    })
    .optional();
}

export const heartbeatSchema = z.object({
  appVersion: z.string().trim().min(1).max(40).optional(),
  mode: z.enum(["SIMULATOR", "REAL"]).optional(),
  latch: z.object({ vend: reasonSv, payment: reasonSv }).nullable().optional(),
  lastFault: z.string().max(200).nullable().optional(),
  outboxLen: z.number().int().min(0).max(10_000_000).optional(),
  lastSeq: z.number().int().min(0).optional(),
  appliedRevision: z.number().int().min(0).max(2_000_000_000).nullable().optional(),
  uptimeS: z.number().int().min(0).optional(),
  // B.1
  versionCode: lenient(z.number().int().min(0).max(2_100_000_000)),
  versionName: lenient(z.string().trim().min(1).max(40)),
  androidVersion: lenient(z.string().trim().max(20)),
  sdkInt: lenient(z.number().int().min(0).max(1000)),
  boardFirmware: lenient(z.string().trim().max(80).nullable()),
  temperatureC: lenient(z.number().min(-100).max(200).nullable()),
  wifiRssi: lenient(z.number().int().min(-200).max(0).nullable()),
  wifiLinkMbps: lenient(z.number().int().min(0).max(100_000).nullable()),
  freeStorageMb: lenient(z.number().int().min(0).max(100_000_000)),
  screen: lenient(z.enum(SCREENS)),
  idle: lenient(z.boolean()),
  busyReason: lenient(z.enum(BUSY_REASONS).nullable()),
  deferredEvents: lenient(z.number().int().min(0).max(10_000_000)),
  configRevision: lenient(z.number().int().min(0).max(2_000_000_000)),
  otaState: lenient(
    z
      .object({
        state: z.enum(OTA_STATES),
        releaseId: z.string().uuid().nullable().optional(),
        versionCode: z.number().int().min(0).max(2_100_000_000).nullable().optional(),
        progressPct: z.number().min(0).max(100).nullable().optional(),
        reason: z.string().max(200).nullable().optional(),
      })
      .nullable(),
  ),
  clockTrusted: lenient(z.boolean()),
  clockOffsetMs: lenient(optInt(-10_000_000_000_000, 10_000_000_000_000)),
  safeMode: lenient(z.boolean()),
  capabilities: lenient(z.array(z.string().max(40)).max(40)),
  readerState: lenient(z.string().trim().max(40).nullable()),
});

export type HeartbeatInput = z.infer<typeof heartbeatSchema>;

const HEALTH_KEYS = [
  "androidVersion",
  "sdkInt",
  "boardFirmware",
  "temperatureC",
  "wifiRssi",
  "wifiLinkMbps",
  "freeStorageMb",
  "screen",
  "idle",
  "busyReason",
  "deferredEvents",
  "configRevision",
  "otaState",
  "clockTrusted",
  "clockOffsetMs",
  "safeMode",
  "capabilities",
  "readerState",
  "uptimeS",
] as const;

/** Hälsan som sparas (bara fälten som kom), eller null om inget nytt fält kom. */
export function healthOf(input: HeartbeatInput): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let any = false;
  for (const k of HEALTH_KEYS) {
    const v = input[k];
    if (v === undefined) continue;
    out[k] = v;
    if (k !== "uptimeS") any = true;
  }
  return any ? out : null;
}

export type DeviceHealth = Partial<{
  androidVersion: string | null;
  sdkInt: number | null;
  boardFirmware: string | null;
  temperatureC: number | null;
  wifiRssi: number | null;
  wifiLinkMbps: number | null;
  freeStorageMb: number | null;
  screen: (typeof SCREENS)[number] | null;
  idle: boolean | null;
  busyReason: (typeof BUSY_REASONS)[number] | null;
  deferredEvents: number | null;
  configRevision: number | null;
  otaState: {
    state: (typeof OTA_STATES)[number];
    releaseId?: string | null;
    versionCode?: number | null;
    progressPct?: number | null;
    reason?: string | null;
  } | null;
  clockTrusted: boolean | null;
  clockOffsetMs: number | null;
  safeMode: boolean | null;
  capabilities: string[] | null;
  readerState: string | null;
  uptimeS: number | null;
}>;

export const SCREEN_TEXT: Record<(typeof SCREENS)[number], string> = {
  selling: "Säljer",
  attract: "Vilar (lockbild)",
  cart: "Någon handlar",
  payment: "Betalning pågår",
  vending: "Matar ut",
  service: "Servicemenyn",
  out_of_order: "Tillfälligt ur funktion",
  safe_mode: "Felsäkert läge",
  pairing: "Koppling",
};
