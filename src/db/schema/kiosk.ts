/**
 * Drizzle-schema för Binderlab Automat, "Egen app" (20270110000100_automat_enheter.sql).
 * Re-exporteras från src/db/schema.ts. Enhetens API skriver med systemrollen
 * (src/server/kiosk); utkasten (fack, priser, stopp) skrivs av ägare och admin under RLS.
 */

import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

const stamps = () => ({
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export type KioskMode = "SIMULATOR" | "REAL";
export type KioskCountStatus = "raknat" | "uppskattat" | "behover_raknas";
export type KioskCountReason = "manuell" | "inventering" | "granskning";
export type KioskCategory = "booster" | "box" | "graded";
export type KioskConfigReason = "planogram" | "stop" | "command" | "decision" | "theme" | "pairing";
export type KioskCommandKind = "refill" | "count" | "waste";
export type KioskCommandStatus = "pending" | "applied" | "conflict" | "cancelled";
export type KioskActionKind =
  | "pair_code"
  | "pair"
  | "confirm"
  | "revoke"
  | "publish"
  | "stop_machine"
  | "start_machine"
  | "stop_slot"
  | "start_slot"
  | "stock_command"
  | "review_decision"
  | "theme"
  | "event_conflict"
  | "orders_from"
  | "device_command"
  | "device_command_cancel"
  | "app_rollout"
  | "app_rollout_cancel";
export type KioskEventKind =
  | "order"
  | "refill"
  | "count"
  | "waste"
  | "slot_stop"
  | "slot_start"
  | "machine_stop"
  | "machine_start"
  | "fault"
  | "review_local"
  | "command_result"
  | "boot"
  | "price_changed"
  | "product_changed"
  | "ota_downloaded"
  | "ota_installing"
  | "ota_installed"
  | "ota_rolled_back"
  | "ota_failed";

/** En kopplad enhet (Android-appen i automaten). */
export const kioskDevices = pgTable("kiosk_devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  sourceMachineId: uuid("source_machine_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  /** SPKI DER (EC P-256). */
  publicKey: bytea("public_key").notNull(),
  keyFingerprint: text("key_fingerprint").notNull(),
  label: text("label"),
  pairedAt: ts("paired_at").notNull().defaultNow(),
  pairedBy: uuid("paired_by"),
  confirmedAt: ts("confirmed_at"),
  confirmedBy: uuid("confirmed_by"),
  ordersFrom: ts("orders_from"),
  /** Satt vid spärren: det sista inräknade köpets tid (Nayax-fönstrets slut). */
  ordersUntil: ts("orders_until"),
  revokedAt: ts("revoked_at"),
  revokedBy: uuid("revoked_by"),
  lastSeenAt: ts("last_seen_at"),
  appVersion: text("app_version"),
  mode: text("mode").$type<KioskMode>(),
  latch: jsonb("latch").$type<{ vend: string | null; payment: string | null }>(),
  lastFault: text("last_fault"),
  outboxLen: integer("outbox_len"),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  appliedRevision: integer("applied_revision"),
  /** Synk del B (20270112000000_automat_halsa.sql): livstecknets version och hälsa. */
  versionCode: integer("version_code"),
  versionName: text("version_name"),
  health: jsonb("health").$type<Record<string, unknown>>(),
  healthAt: ts("health_at"),
  ...stamps(),
});

/** Ett stickprov av livstecknet var 5:e minut per enhet (30 dagar). */
export const kioskHeartbeats = pgTable("kiosk_heartbeats", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  at: ts("at").notNull(),
  versionCode: integer("version_code"),
  latch: jsonb("latch").$type<{ vend: string | null; payment: string | null }>(),
  outboxLen: integer("outbox_len"),
  health: jsonb("health").$type<Record<string, unknown>>(),
  ...stamps(),
});

/** Ett fack i planogrammet (utan kronor). */
export const kioskSlots = pgTable("kiosk_slots", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotCode: text("slot_code").notNull(),
  motorAddr: integer("motor_addr").notNull(),
  motorSlot: integer("motor_slot").notNull(),
  titleId: uuid("title_id"),
  displayName: text("display_name"),
  category: text("category").$type<KioskCategory>(),
  isPopular: boolean("is_popular").notNull().default(false),
  isNew: boolean("is_new").notNull().default(false),
  capacity: integer("capacity"),
  hidden: boolean("hidden").notNull().default(false),
  stoppedAt: ts("stopped_at"),
  stoppedReason: text("stopped_reason"),
  archivedAt: ts("archived_at"),
  quantity: integer("quantity"),
  quantityAt: ts("quantity_at"),
  countStatus: text("count_status").$type<KioskCountStatus>(),
  countReason: text("count_reason").$type<KioskCountReason>(),
  /** Senaste ändringen av namn, dold, kapacitet, kategori, populär eller nyhet, och var. */
  productChangedAt: ts("product_changed_at"),
  productSource: text("product_source").$type<"panel" | "device">().notNull().default("panel"),
  ...stamps(),
});

/** Priset per fack (öre). */
export const kioskSlotPrices = pgTable("kiosk_slot_prices", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotId: uuid("slot_id").notNull(),
  priceOre: bigint("price_ore", { mode: "number" }).notNull(),
  /** Senaste prisändringen och var (webben eller automaten): senaste ändringen vinner. */
  priceChangedAt: ts("price_changed_at"),
  priceSource: text("price_source").$type<"panel" | "device">().notNull().default("panel"),
  /** Automatens senaste pris när webbens pris var nyare. */
  devicePriceOre: bigint("device_price_ore", { mode: "number" }),
  devicePriceAt: ts("device_price_at"),
  ...stamps(),
});

/** Prisvakten: ett pris i ett fack som ägaren godkänt ("OK, avsiktligt"), per titel och pris. */
export const kioskPriceAcks = pgTable("kiosk_price_acks", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotCode: text("slot_code").notNull(),
  titleId: uuid("title_id").notNull(),
  priceOre: bigint("price_ore", { mode: "number" }).notNull(),
  note: text("note"),
  ...stamps(),
});

/** Automatens stopp (och tema från steg 4). */
export const kioskMachineControls = pgTable("kiosk_machine_controls", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  stoppedAt: ts("stopped_at"),
  stoppedReason: text("stopped_reason"),
  themeId: uuid("theme_id"),
  ...stamps(),
});

/** En publicerad version av inställningarna (det automaten hämtar). */
export const kioskConfigs = pgTable("kiosk_configs", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  revision: integer("revision").notNull(),
  body: jsonb("body").$type<Record<string, unknown>>().notNull(),
  fingerprint: text("fingerprint").notNull(),
  reason: text("reason").$type<KioskConfigReason>().notNull(),
  publishedAt: ts("published_at").notNull().defaultNow(),
  publishedBy: uuid("published_by"),
  ackedAt: ts("acked_at"),
  ackStatus: text("ack_status").$type<"applied" | "rejected">(),
  ackDetail: jsonb("ack_detail").$type<Record<string, unknown>>(),
  ...stamps(),
});

/** Antal från webben till automaten. */
export const kioskStockCommands = pgTable("kiosk_stock_commands", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotId: uuid("slot_id").notNull(),
  kind: text("kind").$type<KioskCommandKind>().notNull(),
  quantity: integer("quantity").notNull(),
  expectedQuantity: integer("expected_quantity"),
  origin: text("origin").$type<"panel" | "lager" | "fyll_pa">().notNull().default("panel"),
  expiresAt: ts("expires_at").notNull(),
  fromLocationId: uuid("from_location_id"),
  note: text("note"),
  status: text("status").$type<KioskCommandStatus>().notNull().default("pending"),
  configRevision: integer("config_revision"),
  appliedAt: ts("applied_at"),
  deviceQuantity: integer("device_quantity"),
  stockEventId: uuid("stock_event_id"),
  idempotencyKey: text("idempotency_key").notNull(),
  actorId: uuid("actor_id"),
  ...stamps(),
});

/** Granskningsloggen: allt som webben gör mot automaten. */
export const kioskActions = pgTable("kiosk_actions", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  actorId: uuid("actor_id"),
  actorRole: text("actor_role"),
  kind: text("kind").$type<KioskActionKind>().notNull(),
  request: jsonb("request").$type<Record<string, unknown>>().notNull().default({}),
  idempotencyKey: text("idempotency_key").notNull(),
  status: text("status").$type<"ok" | "failed" | "blocked">().notNull(),
  error: text("error"),
  configRevision: integer("config_revision"),
  ...stamps(),
});

/** Rådata från automaten, en rad per händelse (seq). */
export const kioskEvents = pgTable("kiosk_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  eventId: uuid("event_id").notNull(),
  kind: text("kind").$type<KioskEventKind>().notNull(),
  occurredAt: ts("occurred_at").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  clockShiftMs: bigint("clock_shift_ms", { mode: "number" }).notNull().default(0),
  receivedAt: ts("received_at").notNull().defaultNow(),
  projectedAt: ts("projected_at"),
  projectionError: text("projection_error"),
  projectionAttempts: integer("projection_attempts").notNull().default(0),
  // Påfyllning i automaten som kvittades mot en påfyllning i appen (20270110000210).
  stockTitleId: uuid("stock_title_id"),
  appRefillNetted: integer("app_refill_netted").notNull().default(0),
  ...stamps(),
});

export type KioskVendResult =
  | "OK"
  | "FAILED"
  | "CANCELLED"
  | "TEST_OK"
  | "TEST_FAILED"
  | "VOIDED"
  | "NEEDS_REVIEW"
  | "REFUND_APPROVED"
  | "NO_REFUND";
export type KioskDecision = "REFUND_APPROVED" | "NO_REFUND";

/** Köpen från automaten (steg 3, 20270110000300_automat_forsaljning.sql). Skrivs av servern. */
export const kioskVendAttempts = pgTable("kiosk_vend_attempts", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  orderRef: text("order_ref").notNull(),
  reference: text("reference").notNull(),
  startedAt: ts("started_at").notNull(),
  finishedAt: ts("finished_at").notNull(),
  result: text("result").$type<KioskVendResult>().notNull(),
  mode: text("mode").$type<KioskMode>().notNull(),
  isTest: boolean("is_test").generatedAlwaysAs(sql`mode = 'SIMULATOR' or result in ('TEST_OK', 'TEST_FAILED')`),
  paidOre: bigint("paid_ore", { mode: "number" }),
  deliveredOre: bigint("delivered_ore", { mode: "number" }),
  refundOre: bigint("refund_ore", { mode: "number" }),
  items: jsonb("items")
    .$type<{ code: string; name: string; priceOre: number; result: string }[]>()
    .notNull()
    .default([]),
  fault: text("fault"),
  nayaxTransactionId: text("nayax_transaction_id"),
  decision: text("decision").$type<KioskDecision>(),
  decidedAt: ts("decided_at"),
  decidedBy: uuid("decided_by"),
  decisionNote: text("decision_note"),
  decisionOrigin: text("decision_origin").$type<"web" | "device">(),
  decisionRefundOre: bigint("decision_refund_ore", { mode: "number" }),
  incidentId: uuid("incident_id"),
  decisionRevision: integer("decision_revision"),
  decisionAckedAt: ts("decision_acked_at"),
  eventId: uuid("event_id"),
  importId: uuid("import_id"),
  orders: integer("orders").notNull().default(0),
  ...stamps(),
});

/** Vilket fack och vilken vara i köpet varje order kom från. */
export const kioskOrderSlots = pgTable(
  "kiosk_order_slots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    orderId: uuid("order_id").notNull(),
    vendAttemptId: uuid("vend_attempt_id").notNull(),
    slotCode: text("slot_code").notNull(),
    itemIndex: integer("item_index").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: uuid("created_by"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [unique().on(t.organizationId, t.orderId)],
);

/**
 * Skärmens tema per automat (steg 4, 20270110000400_automat_tema.sql). ScreenTheme-JSON
 * (src/server/kiosk/theme-model.ts). Ägare och admin skriver under RLS.
 */
export const kioskThemes = pgTable("kiosk_themes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  name: text("name").notNull(),
  theme: jsonb("theme").$type<Record<string, unknown>>().notNull(),
  archivedAt: ts("archived_at"),
  ...stamps(),
});

/** Våra egna packbilder till automatens bannrar (bucketen kiosk-media), en levande per titel. */
export const kioskMedia = pgTable("kiosk_media", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  titleId: uuid("title_id").notNull(),
  contentType: text("content_type").$type<"image/png" | "image/jpeg" | "image/webp">().notNull(),
  byteSize: integer("byte_size").notNull(),
  sha256: text("sha256").notNull(),
  storagePath: text("storage_path").notNull(),
  archivedAt: ts("archived_at"),
  ...stamps(),
});

export type KioskDeviceCommandKind =
  | "sync_now"
  | "restart_app"
  | "reboot"
  | "test_vend"
  | "resume_after_fault"
  | "read_diagnostics"
  | "upload_logs"
  | "screenshot";
export type KioskDeviceCommandStatus =
  | "queued"
  | "delivered"
  | "deferred"
  | "running"
  | "succeeded"
  | "failed"
  | "unsupported"
  | "expired"
  | "cancelled";

/** Fjärrkommandon till automaten (20270112000100_automat_kommandon.sql). Bara servern skriver. */
export const kioskDeviceCommands = pgTable("kiosk_device_commands", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  kind: text("kind").$type<KioskDeviceCommandKind>().notNull(),
  args: jsonb("args").$type<Record<string, unknown>>().notNull().default({}),
  slotCode: text("slot_code"),
  status: text("status").$type<KioskDeviceCommandStatus>().notNull().default("queued"),
  expiresAt: ts("expires_at").notNull(),
  deliveredAt: ts("delivered_at"),
  startedAt: ts("started_at"),
  doneAt: ts("done_at"),
  cancelledAt: ts("cancelled_at"),
  result: jsonb("result").$type<Record<string, unknown>>(),
  reasonCode: text("reason_code"),
  detail: text("detail"),
  uploadPath: text("upload_path"),
  idempotencyKey: text("idempotency_key").notNull(),
  actorId: uuid("actor_id"),
  ...stamps(),
});

/** Uppladdade appversioner (20270112000200_automat_appversioner.sql). Bara servern skriver. */
export const kioskAppReleases = pgTable("kiosk_app_releases", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  versionCode: integer("version_code").notNull(),
  versionName: text("version_name").notNull(),
  packageName: text("package_name").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  signerSha256: text("signer_sha256").notNull(),
  storagePath: text("storage_path").notNull(),
  notes: text("notes"),
  signerChangeConfirmed: boolean("signer_change_confirmed").notNull().default(false),
  uploadedBy: uuid("uploaded_by"),
  pausedAt: ts("paused_at"),
  pausedReason: text("paused_reason"),
  yankedAt: ts("yanked_at"),
  ...stamps(),
});

export type KioskRolloutStatus =
  | "approved"
  | "downloaded"
  | "installing"
  | "installed"
  | "rolled_back"
  | "failed"
  | "cancelled";

/** En godkänd appversion per automat och läget (ota_*-händelser). Bara servern skriver. */
export const kioskAppRollouts = pgTable("kiosk_app_rollouts", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  releaseId: uuid("release_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  status: text("status").$type<KioskRolloutStatus>().notNull().default("approved"),
  approvedAt: ts("approved_at").notNull().defaultNow(),
  approvedBy: uuid("approved_by"),
  downloadedAt: ts("downloaded_at"),
  installingAt: ts("installing_at"),
  installedAt: ts("installed_at"),
  failedAt: ts("failed_at"),
  cancelledAt: ts("cancelled_at"),
  cancelledBy: uuid("cancelled_by"),
  fromVersionCode: integer("from_version_code"),
  reason: text("reason"),
  stage: text("stage"),
  detail: text("detail"),
  idempotencyKey: text("idempotency_key").notNull(),
  ...stamps(),
});
