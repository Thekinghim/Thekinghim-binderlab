/**
 * Drizzle-schema för Värde (migreringen 20261111000000_varde.sql). Re-exporteras från
 * src/db/schema.ts. automation_log skrivs bara av servern; ägare och admin läser.
 */

import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/**
 * awish_push: fack satta i Awish. awish_push_failed / awish_push_cleared: se 20261201000000.
 * awish_push_retry: automatiskt nytt försök per organisation (20261229100000_awish_push_ko.sql).
 * awish_undo / awish_undo_cleared / awish_push_manual: 20270105001100_b1_awish_angra.sql.
 */
export type AutomationLogKind =
  | "awish_push"
  | "awish_push_failed"
  | "awish_push_cleared"
  | "awish_push_retry"
  | "awish_undo"
  | "awish_undo_cleared"
  | "awish_push_manual";

/** Arbete som Binderlab gjort automatiskt (append-only). */
export const automationLog = pgTable("automation_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  kind: text("kind").$type<AutomationLogKind>().notNull(),
  machineId: uuid("machine_id"),
  /** Titeln för awish_undo och awish_undo_cleared. */
  titleId: uuid("title_id"),
  units: integer("units").notNull().default(0),
  occurredAt: ts("occurred_at").notNull().defaultNow(),
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
});
