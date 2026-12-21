/**
 * Drizzle-schema för Vndy (migreringen 20270105005100_vndy.sql). Re-exporteras från
 * src/db/schema.ts. Skrivs bara av servern (src/server/vndy).
 */

import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

const stamps = () => ({
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Vndys varor (product id) och titeln de räknas som. */
export const vndyProducts = pgTable("vndy_products", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  productId: text("product_id").notNull(),
  name: text("name"),
  category: text("category"),
  priceOre: bigint("price_ore", { mode: "number" }),
  titleId: uuid("title_id"),
  /** auto (samma namn som en titel/alias) eller manual (vald av ägaren); null = ingen titel. */
  match: text("match").$type<"auto" | "manual" | "none">(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  ...stamps(),
});

/** Ett köp från Vndy (tradeNo), en gång per datakälla. */
export const vndyTransactions = pgTable("vndy_transactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  tradeNo: text("trade_no").notNull(),
  sourceMachineId: uuid("source_machine_id").notNull(),
  vndyStatus: text("vndy_status").notNull(),
  paymentMethod: text("payment_method"),
  createdAtSource: ts("created_at_source").notNull(),
  completedAt: ts("completed_at"),
  totalOre: bigint("total_ore", { mode: "number" }).notNull(),
  items: jsonb("items").$type<unknown[]>().notNull().default([]),
  outcome: text("outcome")
    .$type<"pending" | "imported" | "skipped" | "refunded" | "stale">()
    .notNull(),
  orders: integer("orders").notNull().default(0),
  /** NEEDS_REFUND: pack som lämnades ut (orderna gäller bara dem). null = hela köpet. */
  deliveredUnits: integer("delivered_units"),
  refundedAt: ts("refunded_at"),
  refundOpen: boolean("refund_open").notNull().default(false),
  /** När köpet senast fick status NEEDS_REFUND (triggern i 20270118000000_kop_att_betala_tillbaka.sql). */
  needsRefundAt: ts("needs_refund_at"),
  importId: uuid("import_id"),
  ...stamps(),
});

/** Varan och facket för varje order från Vndy (en order per pack). */
export const vndyOrderProducts = pgTable("vndy_order_products", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  orderId: uuid("order_id").notNull(),
  transactionId: uuid("transaction_id").notNull(),
  productId: text("product_id"),
  slotNo: integer("slot_no"),
  ...stamps(),
});

/** Vndys fack vid senaste läsningen. */
export const vndyLanes = pgTable("vndy_lanes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  sourceMachineId: uuid("source_machine_id").notNull(),
  slotNo: integer("slot_no").notNull(),
  productId: text("product_id"),
  name: text("name"),
  quantity: integer("quantity").notNull(),
  priceOre: bigint("price_ore", { mode: "number" }),
  hidden: boolean("hidden").notNull().default(false),
  available: boolean("available").notNull().default(true),
  readAt: ts("read_at").notNull(),
  ...stamps(),
});

/** Varje sändning av antal till Vndy (per automat). */
export const vndyPushes = pgTable("vndy_pushes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  status: text("status").$type<"ok" | "nothing" | "failed">().notNull(),
  lanes: jsonb("lanes").$type<unknown[]>().notNull().default([]),
  slotsUpdated: integer("slots_updated").notNull().default(0),
  errorKind: text("error_kind"),
  error: text("error"),
  attempt: integer("attempt").notNull().default(1),
  nextAttemptAt: ts("next_attempt_at"),
  actorId: uuid("actor_id"),
  /** Högsta händelsen i automatens lager när planen lästes (20270106000200_vndy_push_sakerhet.sql). */
  plannedSeq: bigint("planned_seq", { mode: "number" }),
  ...stamps(),
});

/** Binderlabs kapacitet och räknestatus per Vndy-fack (20270107000000_fack_vakt.sql). Inga kronor. */
export const vndyLaneSettings = pgTable("vndy_lane_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotNo: integer("slot_no").notNull(),
  /** Pack som får plats (1–999); null = okänd. */
  capacity: integer("capacity"),
  countStatus: text("count_status").$type<"raknat" | "uppskattat" | "behover_raknas">(),
  countStatusAt: ts("count_status_at"),
  countStatusBy: uuid("count_status_by"),
  countReason: text("count_reason").$type<"manuell" | "inventering" | "needs_refund">(),
  countTradeNo: text("count_trade_no"),
  ...stamps(),
});

/** Historik per Vndy-fack (20270107000000_fack_vakt.sql). Har priser: bara ägare och admin. */
export const vndyLaneEvents = pgTable("vndy_lane_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  sourceMachineId: uuid("source_machine_id").notNull(),
  slotNo: integer("slot_no").notNull(),
  kind: text("kind")
    .$type<
      "vara" | "pris" | "dold" | "tillganglig" | "antal" | "nytt" | "borttaget" | "kop_avbrutet"
    >()
    .notNull(),
  source: text("source").$type<"binderlab" | "kop" | "utanfor">().notNull(),
  oldProductId: text("old_product_id"),
  newProductId: text("new_product_id"),
  oldName: text("old_name"),
  newName: text("new_name"),
  oldPriceOre: bigint("old_price_ore", { mode: "number" }),
  newPriceOre: bigint("new_price_ore", { mode: "number" }),
  oldFlag: boolean("old_flag"),
  newFlag: boolean("new_flag"),
  oldQuantity: integer("old_quantity"),
  newQuantity: integer("new_quantity"),
  explainedUnits: integer("explained_units"),
  pushId: uuid("push_id"),
  tradeNo: text("trade_no"),
  prevReadAt: ts("prev_read_at"),
  readAt: ts("read_at").notNull(),
  ...stamps(),
});

/**
 * Prisvakten: "OK, avsiktligt" per Vndy-fack (20270107000100_prisvakt.sql). Larmar inte så
 * länge facket har samma vara och pris. Har priser: bara ägare och admin.
 */
export const vndyPriceAcks = pgTable("vndy_price_acks", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  slotNo: integer("slot_no").notNull(),
  productId: text("product_id").notNull(),
  priceOre: bigint("price_ore", { mode: "number" }).notNull(),
  note: text("note"),
  ...stamps(),
});

/**
 * Prisändringar i en Vndy-automat från Binderlab (20270108000000_vndy_priser.sql). Har priser:
 * bara ägare och admin läser. Skrivs bara av servern (src/server/vndy/price-set.ts).
 */
export const vndyPriceChanges = pgTable("vndy_price_changes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  productId: text("product_id").notNull(),
  productName: text("product_name"),
  priceOre: bigint("price_ore", { mode: "number" }).notNull(),
  route: text("route").$type<"slot" | "planogram">().notNull(),
  lanes: jsonb("lanes").$type<unknown[]>().notNull().default([]),
  status: text("status").$type<"pending" | "ok" | "partial" | "failed">().notNull(),
  error: text("error"),
  actorId: uuid("actor_id"),
  finishedAt: ts("finished_at"),
  ...stamps(),
});

/**
 * Vndys försäljningsrapport per automat och dag (20270119000000_vndy_dagssummor.sql): det som
 * levererades, skulden till kunder och det som drogs tillbaka, i öre. Skrivs av synken
 * (src/server/vndy/sales-report.ts); rapporterna läser via private.report_vndy_delivery_days.
 */
export const vndyDailyTotals = pgTable(
  "vndy_daily_totals",
  {
    id: uuid("id").notNull().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    dataSourceId: uuid("data_source_id").notNull(),
    sourceMachineId: uuid("source_machine_id").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    sales: integer("sales").notNull().default(0),
    deliveredOre: bigint("delivered_ore", { mode: "number" }).notNull().default(0),
    owedOre: bigint("owed_ore", { mode: "number" }).notNull().default(0),
    voidedOre: bigint("voided_ore", { mode: "number" }).notNull().default(0),
    syncedAt: ts("synced_at").notNull().defaultNow(),
    ...stamps(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.dataSourceId, t.sourceMachineId, t.day] })],
);
