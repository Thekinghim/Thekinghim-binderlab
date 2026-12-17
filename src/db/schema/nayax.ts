/**
 * Drizzle-schema för köpen från Nayax (migreringen 20270105000100_nayax.sql). Re-exporteras
 * från src/db/schema.ts. Skrivs bara av servern (src/server/nayax/reconcile.ts).
 */

import { bigint, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const nayaxTransactions = pgTable("nayax_transactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  dataSourceId: uuid("data_source_id").notNull(),
  /** Nayax transaktions-id (unikt per datakälla). */
  transactionId: text("transaction_id").notNull(),
  sourceMachineId: uuid("source_machine_id").notNull(),
  machineId: uuid("machine_id"),
  paidAt: ts("paid_at").notNull(),
  amountOre: bigint("amount_ore", { mode: "number" }).notNull(),
  currency: text("currency"),
  product: text("product"),
  paymentMethod: text("payment_method"),
  /** pending, unmapped, matched_awish, replaced_gap, created, refunded, kiosk (Egen app sålde, ingen order). */
  status: text("status").notNull().default("pending"),
  orderId: uuid("order_id"),
  /** awish, gap, product, price, drop, none. */
  titleSource: text("title_source"),
  refundedAt: ts("refunded_at"),
  importId: uuid("import_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
