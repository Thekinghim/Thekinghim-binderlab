/**
 * Drizzle-schema för kamerans smarta funktioner (20270124000000_kamera_smart.sql). Re-exporteras
 * från src/db/schema.ts. Skrivs bara av servern (src/server/kamera/smart.ts).
 */

import { boolean, integer, jsonb, pgTable, text, time, timestamp, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

const stamps = () => ({
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Kameravakten, hyllorna och rörelsenotisen per automat. Inga bilder, bara 64 x 36 gråvärden. */
export const cameraSmart = pgTable("camera_smart", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  watchOn: boolean("watch_on").notNull().default(false),
  shelfOn: boolean("shelf_on").notNull().default(false),
  motionOn: boolean("motion_on").notNull().default(false),
  motionFrom: time("motion_from").notNull().default("22:00"),
  motionTo: time("motion_to").notNull().default("07:00"),
  motionUserIds: uuid("motion_user_ids").array().notNull().default([]),
  areas: jsonb("areas").$type<Record<string, unknown>>(),
  reference: text("reference"),
  candidate: text("candidate"),
  state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
  checkAt: ts("check_at"),
  motionAt: ts("motion_at"),
  version: integer("version").notNull().default(0),
  ...stamps(),
});

/** När kameran såg en rörelse: tid och sort. Sparas i 30 dagar. */
export const cameraEvents = pgTable("camera_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  organizationId: uuid("organization_id").notNull(),
  machineId: uuid("machine_id").notNull(),
  kind: text("kind").$type<"person" | "motion">().notNull(),
  at: ts("at").notNull(),
  ...stamps(),
});
