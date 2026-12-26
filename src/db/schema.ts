/**
 * Drizzle-schema för Binderlab (datamodell v2).
 *
 * Källan till sanningen är SQL-migreringarna i supabase/migrations. Den här
 * filen beskriver samma tabeller, vyer och uppräkningstyper för TypeScript.
 * test/db/catalog.test.ts jämför den mot information_schema (kolumner, typer
 * och null-barhet) så att de inte glider isär.
 *
 * Konventioner:
 * - Belopp i öre: `ore()` (bigint i databasen, säkert heltal i JS).
 * - Procentsatser i baspunkter: `integer`.
 * - Tider: `timestamptz` som `Date` (absolut tidpunkt, oberoende av processens tidszon).
 * - Affärsdatum: `date` som sträng `YYYY-MM-DD` (aldrig `Date`).
 * - Datumintervall (valid_from/valid_to) är inklusiva; valid_to null = tills vidare.
 * - `business_date` räknas fram av databasen (orders: från ordered_at, stock_events:
 *   från occurred_at) i organisationens tidszon. Den är därför valfri vid insert.
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  date,
  doublePrecision,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  pgView,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

import { citext, ore, safeBigint } from "./types";

// ---------------------------------------------------------------------------
// Uppräkningstyper
// ---------------------------------------------------------------------------

/** "store" är butiksportalens roll (fas 10): ingen åtkomst till appen, bara portal_*-RPC:erna. */
export const memberRole = pgEnum("member_role", [
  "owner",
  "admin",
  "refiller",
  "viewer",
  "store",
  "machine_refiller",
]);
export const organizationPlan = pgEnum("organization_plan", ["trial", "standard", "enterprise"]);
export const commissionBase = pgEnum("commission_base", ["net_excl_vat", "profit_after_costs"]);
export const lossTreatment = pgEnum("loss_treatment", ["zero", "proportional"]);
export const rentProration = pgEnum("rent_proration", ["daily"]);
export const machineInvestmentKind = pgEnum("machine_investment_kind", [
  "purchase",
  "installation",
  "other",
]);
export const dataSourceProvider = pgEnum("data_source_provider", [
  "awish_grpc",
  "awish_web",
  "awish_csv",
  // Awish Chrome-tillägget (20261102235500_tillagg_enums.sql).
  "awish_extension",
  // Annan automatplattform, försäljning som CSV (20261111020000_plattform_manuell_csv.sql).
  "manual_csv",
  // Saknade köp räknade från Awish saldo (20270104000000_saknade_kop_kalla.sql).
  "awish_stock_gap",
  // Köp från Nayax (kortläsaren) när Awish saknar dem (20270105000000_nayax_kalla.sql).
  "nayax",
  // Vndys automater, köp och fack (20270105005000_vndy_kalla.sql).
  "vndy",
  // Binderlab Automat, "Egen app" (20270110000000_automat_kalla.sql).
  "kiosk",
]);
export const dataSourceStatus = pgEnum("data_source_status", ["active", "paused", "error"]);
export const importTrigger = pgEnum("import_trigger", [
  "upload",
  "schedule",
  "webhook",
  // En batch från Awish Chrome-tillägget (20261102235500_tillagg_enums.sql).
  "extension",
]);
export const importStatus = pgEnum("import_status", ["pending", "running", "succeeded", "failed"]);
export const importRowStatus = pgEnum("import_row_status", ["new", "conflict", "error"]);
export const stockLocationKind = pgEnum("stock_location_kind", ["warehouse", "machine"]);
export const stockEventKind = pgEnum("stock_event_kind", [
  "refill",
  "count",
  "sale",
  "waste",
  "adjustment",
  "transfer_in",
  "transfer_out",
  "receipt",
]);
export const purchaseOrderStatus = pgEnum("purchase_order_status", [
  "draft",
  "ordered",
  "partially_received",
  "received",
  "cancelled",
]);
export const targetScope = pgEnum("target_scope", ["organization", "store", "machine"]);
export const goalMetric = pgEnum("goal_metric", ["revenue", "profit", "active_machines"]);
export const baselineMetric = pgEnum("baseline_metric", [
  "profit_per_machine_month",
  "stockout_days_month",
  "refill_hours_month",
  "admin_hours_month",
]);
export const baselineUnit = pgEnum("baseline_unit", ["ore", "days", "minutes", "count"]);
export const reportRecipientKind = pgEnum("report_recipient_kind", [
  "store",
  "accountant",
  "partner",
  /** Butiksägarens bolag, för den samlade butiksrapporten (20270105000400). */
  "store_group",
]);
export const reportKind = pgEnum("report_kind", [
  "store_statement",
  "owner_statement",
  "accountant_statement",
  "profitability",
  /** Samlad butiksrapport till en butiksägare (20270105000300). */
  "store_group_statement",
]);
export const reportDeliveryStatus = pgEnum("report_delivery_status", [
  "queued",
  "sent",
  "delivered",
  "failed",
  "bounced",
]);
export const alertSeverity = pgEnum("alert_severity", ["info", "warning", "critical"]);
export const auditAction = pgEnum("audit_action", ["insert", "update", "delete"]);

/** Alla roller i memberships, även butiksportalens "store". */
export type MembershipRole = (typeof memberRole.enumValues)[number];
/** Appens roller. Butiksrollen ("store") når aldrig appen, bara /portal. */
export type MemberRole = Exclude<MembershipRole, "store" | "machine_refiller">;
export type StockEventKind = (typeof stockEventKind.enumValues)[number];

// ---------------------------------------------------------------------------
// Gemensamma kolumner
// ---------------------------------------------------------------------------

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const day = (name: string) => date(name, { mode: "string" });
/** int2[] (katalogen visar typen som "int2[]", inte "smallint[]"). */
const int2Array = customType<{ data: number[]; driverData: number[] }>({
  dataType() {
    return "int2[]";
  },
});

const id = () => uuid("id").primaryKey().defaultRandom();
const orgId = () => uuid("organization_id").notNull();
const created = () => ({
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: uuid("created_by"),
});
const stamps = () => ({
  ...created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
/** Räknas fram av databasen; skickas som null om den inte anges. */
const derivedBusinessDate = () =>
  day("business_date")
    .notNull()
    .$defaultFn(() => sql`null`);

// ---------------------------------------------------------------------------
// 1. Organisation och åtkomst
// ---------------------------------------------------------------------------

export const organizations = pgTable("organizations", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  timezone: text("timezone").notNull().default("Europe/Stockholm"),
  currency: text("currency").notNull().default("SEK"),
  plan: organizationPlan("plan").notNull().default("standard"),
  machineLimit: integer("machine_limit"),
  archivedAt: ts("archived_at"),
  ...stamps(),
  /** Demoorganisation (20261108000000_demo_kunder.sql). Sätts bara av servern. */
  isDemo: boolean("is_demo").notNull().default(false),
});

export const profiles = pgTable("profiles", {
  id: id(),
  organizationId: orgId(),
  userId: uuid("user_id"),
  displayName: text("display_name").notNull(),
  anonymizedAt: ts("anonymized_at"),
  ...stamps(),
  /** Appens språk för personen: 'sv' | 'en' (20261116000000_enkel_vy_och_sprak.sql). */
  locale: text("locale").notNull().default("sv"),
  /** Veckosammanfattning: true/false, null = följer Notiser i mobilen (20261123000000). */
  weeklySummary: boolean("weekly_summary"),
  /** Notis vid varje försäljning: påslagen sedan, null = av (20261227000000_saljnotis.sql). */
  salePushSince: ts("sale_push_since"),
  /** Notis vid varje försäljning: tyst 22–07 i organisationens tidszon. */
  salePushQuiet: boolean("sale_push_quiet").notNull().default(false),
  /**
   * Vyknappen "Visa butikernas andel": true = efter andelen, false = före, null = inget valt
   * (20270105000600_vyval_andel.sql). Följer personen mellan enheter; bara personen själv.
   */
  storeShareView: boolean("store_share_view"),
});

export const memberships = pgTable("memberships", {
  id: id(),
  organizationId: orgId(),
  userId: uuid("user_id").notNull(),
  role: memberRole("role").notNull(),
  /** Butiken för en butiksanvändare (role = store), annars null. */
  storeId: uuid("store_id"),
  ...stamps(),
  /** 'full' | 'simple' (Enkel vy). Bara ägare/admin ändrar, aldrig den egna (BL130). */
  viewMode: text("view_mode").notNull().default("full"),
});

export const invitations = pgTable("invitations", {
  id: id(),
  organizationId: orgId(),
  email: citext("email").notNull(),
  role: memberRole("role").notNull(),
  /** Butiken för en inbjudan till butiksportalen (role = store), annars null. */
  storeId: uuid("store_id"),
  tokenHash: text("token_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  acceptedAt: ts("accepted_at"),
  acceptedBy: uuid("accepted_by"),
  invitedBy: uuid("invited_by"),
  ...stamps(),
  /** Vyn och språket medlemskapet/profilen får när inbjudan tas emot. */
  viewMode: text("view_mode").notNull().default("full"),
  locale: text("locale").notNull().default("sv"),
});

// ---------------------------------------------------------------------------
// 2. Platser och avtal
// ---------------------------------------------------------------------------

export const stores = pgTable("stores", {
  id: id(),
  organizationId: orgId(),
  name: text("name").notNull(),
  address: text("address"),
  contactName: text("contact_name"),
  email: citext("email"),
  phone: text("phone"),
  isExample: boolean("is_example").notNull().default(false),
  archivedAt: ts("archived_at"),
  /** Platsattribut för likhet mellan platser (expansion). null = okänt. */
  storeType: text("store_type"),
  city: text("city"),
  /** Öppettimmar per vecka, 0–168. */
  openHoursPerWeek: integer("open_hours_per_week"),
  /** Yta i m². */
  areaSqm: integer("area_sqm"),
  /** Plats för ruttordningen (20261104170000_managerpaket_ansvar.sql). Båda eller ingen. */
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  /**
   * "Visa detaljer i rapporten" (20261215000000_rapport_detaljer.sql): butiksrapporten
   * visar också titlar och service. false = butiken får bara uträkningen.
   */
  reportDetails: boolean("report_details").notNull().default(false),
  /**
   * Avtalets form i butiksrapporten (20261218000100_avtalsform.sql): skriftligt eller
   * muntligt. null = inte valt.
   */
  agreementForm: text("agreement_form").$type<"written" | "oral">(),
  /** Butikens ägare (store_owners, 20261219000000_butiksagare.sql). null = ingen. */
  ownerId: uuid("owner_id"),
  /**
   * Strömtiderna (20261222000000_butik_stromtider.sql): när strömmen till automaten går på
   * och av varje dag, 'TT:MM' i organisationens tidszon. Båda eller ingen; null = alltid på.
   */
  powerOnTime: text("power_on_time"),
  powerOffTime: text("power_off_time"),
  ...stamps(),
});

export const contracts = pgTable("contracts", {
  id: id(),
  organizationId: orgId(),
  storeId: uuid("store_id").notNull(),
  validFrom: day("valid_from").notNull(),
  validTo: day("valid_to"),
  noticePeriodDays: integer("notice_period_days"),
  storagePath: text("storage_path"),
  note: text("note"),
  archivedAt: ts("archived_at"),
  // Fas 9 (20261102121731_ekonomi_payouts_costs_contracts.sql): villkor och avtalsfilen.
  title: text("title"),
  terms: text("terms"),
  renewalMonths: integer("renewal_months"),
  fileName: text("file_name"),
  fileContentType: text("file_content_type"),
  fileSizeBytes: safeBigint("file_size_bytes"),
  fileSha256: text("file_sha256"),
  noticePeriodMonths: integer("notice_period_months"),
  terminatedOn: day("terminated_on"),
  // 20261104120000_avtal_mall.sql: avtal skapade från mallen och deras status.
  template: text("template"),
  sentAt: ts("sent_at"),
  signedAt: ts("signed_at"),
  // 20261105040000_kontrakt_sarskilda_villkor.sql: fritext som skrivs in i PDF:en.
  specialTerms: text("special_terms"),
  ...stamps(),
});

export const storeAgreements = pgTable("store_agreements", {
  id: id(),
  organizationId: orgId(),
  storeId: uuid("store_id").notNull(),
  contractId: uuid("contract_id"),
  validFrom: day("valid_from").notNull(),
  validTo: day("valid_to"),
  commissionBp: integer("commission_bp"),
  monthlyRentOre: ore("monthly_rent_ore"),
  commissionBase: commissionBase("commission_base").notNull().default("net_excl_vat"),
  lossTreatment: lossTreatment("loss_treatment").notNull().default("zero"),
  vmbBeforeSplit: boolean("vmb_before_split").notNull().default(false),
  rentProration: rentProration("rent_proration").notNull().default("daily"),
  note: text("note"),
  /** Villkoren ändrades fast kontraktet var signerat (20261220100300). Null = aldrig. */
  changedAfterSigningAt: ts("changed_after_signing_at"),
  ...stamps(),
});

export const machines = pgTable("machines", {
  id: id(),
  organizationId: orgId(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  serial: text("serial"),
  activeFrom: day("active_from"),
  activeTo: day("active_to"),
  isExample: boolean("is_example").notNull().default(false),
  archivedAt: ts("archived_at"),
  /** Vem som fyller på (20261104170000_managerpaket_ansvar.sql). null = Båda. */
  responsibleUserId: uuid("responsible_user_id"),
  /**
   * Utseende (20261227200000_automat_utseende.sql, 20270106000000_utseende_vndy.sql):
   * 'stjarnor' (svart med stjärnor), 'gul' eller 'vndy' (glasfront, 60 fack). null = 'stjarnor'.
   * Bara för bilden av automaten (MachineGlyph).
   */
  appearance: text("appearance").default("stjarnor"),
  /** Kortsystemet i automaten (20270109000000_kortsystem.sql): 'nayax' (standard) eller 'loomis'. */
  paymentProvider: text("payment_provider").notNull().default("nayax"),
  /** Testmaskin (20270113000000_testmaskin.sql): larmar inte, räknas inte i drift eller påfyllning. */
  isTest: boolean("is_test").notNull().default(false),
  /** Webbsidan där kameran visas (20270122000000_automat_kamera.sql). null = ingen kamera. */
  cameraUrl: text("camera_url"),
  /** Kameran i kamerakontot (20270123000000_kamera_live.sql). null = ingen livebild. */
  cameraSerial: text("camera_serial"),
  ...stamps(),
});

export const machinePlacements = pgTable("machine_placements", {
  id: id(),
  organizationId: orgId(),
  machineId: uuid("machine_id").notNull(),
  storeId: uuid("store_id").notNull(),
  validFrom: day("valid_from").notNull(),
  validTo: day("valid_to"),
  note: text("note"),
  ...stamps(),
});

export const machineInvestments = pgTable("machine_investments", {
  id: id(),
  organizationId: orgId(),
  machineId: uuid("machine_id").notNull(),
  kind: machineInvestmentKind("kind").notNull(),
  amountOre: ore("amount_ore").notNull(),
  investedOn: day("invested_on").notNull(),
  depreciationMonths: integer("depreciation_months"),
  note: text("note"),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 3. Titlar och priser
// ---------------------------------------------------------------------------

export const titles = pgTable("titles", {
  id: id(),
  organizationId: orgId(),
  name: text("name").notNull(),
  series: text("series"),
  mergedIntoId: uuid("merged_into_id"),
  archivedAt: ts("archived_at"),
  ...stamps(),
  /** Egen produkt: vi packar den själva (Packa i stället för Beställ). */
  ownProduct: boolean("own_product").notNull().default(false),
});

export const titleAliases = pgTable("title_aliases", {
  id: id(),
  organizationId: orgId(),
  titleId: uuid("title_id").notNull(),
  alias: text("alias").notNull(),
  aliasNormalized: text("alias_normalized")
    .notNull()
    .generatedAlwaysAs(sql`lower(btrim(regexp_replace(normalize(alias, NFKC), '\\s+', ' ', 'g')))`),
  ...stamps(),
});

export const purchasePrices = pgTable("purchase_prices", {
  id: id(),
  organizationId: orgId(),
  titleId: uuid("title_id").notNull(),
  unitCostOre: ore("unit_cost_ore").notNull(),
  /** Pris mot kund per pack (öre). Bara för visning: vinsten räknas på unitCostOre. */
  customerPriceOre: ore("customer_price_ore"),
  validFrom: day("valid_from").notNull(),
  note: text("note"),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 4. Datakällor och import
// ---------------------------------------------------------------------------

export const dataSources = pgTable("data_sources", {
  id: id(),
  organizationId: orgId(),
  provider: dataSourceProvider("provider").notNull(),
  name: text("name").notNull(),
  sourceTimezone: text("source_timezone").notNull().default("Asia/Shanghai"),
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  secretRef: text("secret_ref"),
  cursor: text("cursor"),
  lastSyncedAt: ts("last_synced_at"),
  status: dataSourceStatus("status").notNull().default("active"),
  archivedAt: ts("archived_at"),
  /** Merchant.expired_at, läst av synken högst en gång per dygn (20261110000000_awish_online_konto.sql). */
  awishExpiresAt: ts("awish_expires_at"),
  awishMerchantCheckedAt: ts("awish_merchant_checked_at"),
  ...stamps(),
});

export const sourceMachines = pgTable("source_machines", {
  id: id(),
  organizationId: orgId(),
  dataSourceId: uuid("data_source_id").notNull(),
  externalId: text("external_id").notNull(),
  externalDeviceNo: text("external_device_no"),
  externalName: text("external_name"),
  machineId: uuid("machine_id"),
  /** Anslutningen enligt Awish Machines, skriven av synken (20261110000000_awish_online_konto.sql). */
  awishOnline: boolean("awish_online"),
  awishStatus: text("awish_status"),
  awishSeenAt: ts("awish_seen_at"),
  awishOnlineAt: ts("awish_online_at"),
  awishOfflineSince: ts("awish_offline_since"),
  awishBackOnlineAt: ts("awish_back_online_at"),
  awishLastOfflineFrom: ts("awish_last_offline_from"),
  ...stamps(),
});

export const imports = pgTable("imports", {
  id: id(),
  organizationId: orgId(),
  dataSourceId: uuid("data_source_id").notNull(),
  trigger: importTrigger("trigger").notNull(),
  fileName: text("file_name"),
  fileSha256: text("file_sha256"),
  storagePath: text("storage_path"),
  parserVersion: text("parser_version").notNull(),
  mapping: jsonb("mapping").$type<Record<string, unknown>>(),
  rowsTotal: integer("rows_total").notNull().default(0),
  rowsNew: integer("rows_new").notNull().default(0),
  rowsDuplicate: integer("rows_duplicate").notNull().default(0),
  rowsConflict: integer("rows_conflict").notNull().default(0),
  rowsError: integer("rows_error").notNull().default(0),
  status: importStatus("status").notNull().default("pending"),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  ...stamps(),
});

/** Append-only. */
export const importRows = pgTable("import_rows", {
  id: id(),
  organizationId: orgId(),
  importId: uuid("import_id").notNull(),
  rowNumber: integer("row_number").notNull(),
  raw: jsonb("raw").$type<Record<string, unknown>>().notNull(),
  status: importRowStatus("status").notNull(),
  message: text("message"),
  orderId: uuid("order_id"),
  ...created(),
});

export const orders = pgTable("orders", {
  id: id(),
  organizationId: orgId(),
  dataSourceId: uuid("data_source_id").notNull(),
  externalId: text("external_id").notNull(),
  rawTitle: text("raw_title").notNull(),
  titleId: uuid("title_id"),
  orderedAt: ts("ordered_at").notNull(),
  businessDate: derivedBusinessDate(),
  amountOre: ore("amount_ore").notNull(),
  paymentMethod: text("payment_method"),
  sourceMachineId: uuid("source_machine_id"),
  machineId: uuid("machine_id"),
  importId: uuid("import_id"),
  sourceHash: text("source_hash").notNull(),
  lateInClosedPeriod: boolean("late_in_closed_period").notNull().default(false),
  /**
   * Markerad som testköp (null = vanlig order). Räknas inte i intäkt, vinst, avräkning,
   * bokföring eller rapporter. Sätts bara via set_test_purchase(); vem står i audit_log.
   */
  testPurchaseAt: ts("test_purchase_at"),
  /**
   * Preliminär order från saldot (Awish saknar ordern, 20270104000100_saknade_kop.sql): tiden
   * för automatens förra läsning från Awish. null = vanlig order.
   */
  stockGapFrom: ts("stock_gap_from"),
  /**
   * Den preliminära ordern (från saldot) eller Nayax-ordern är ersatt av Awishs riktiga order
   * (sätts bara av databasen; 20270105000100_nayax.sql för Nayax).
   */
  replacedByOrderId: uuid("replaced_by_order_id"),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 5. Lager
// ---------------------------------------------------------------------------

export const stockLocations = pgTable("stock_locations", {
  id: id(),
  organizationId: orgId(),
  kind: stockLocationKind("kind").notNull(),
  machineId: uuid("machine_id"),
  name: text("name").notNull(),
  /** Standardlagret (ett per organisation, aldrig arkiverat). */
  isCentral: boolean("is_central").notNull().default(false),
  archivedAt: ts("archived_at"),
  /** Automatens "Fylls på från" (ett eget lager), null = standardlagret. */
  refillSourceId: uuid("refill_source_id"),
  /** Senaste gången Awish-synken läste automatens fack. Bara synken skriver. */
  awishSyncedAt: ts("awish_synced_at"),
  /** Awish fack per titel vid senaste läsningen (Fyll på). Skrivs bara av synken. */
  awishFill:
    jsonb("awish_fill").$type<
      { title_id: string; units: number; capacity: number; channels: number; empty: number }[]
    >(),
  /** Awish kanal → titel vid senaste läsningen ({"A3": title_id}), för produktbyten. Bara synken. */
  awishChannels: jsonb("awish_channels").$type<Record<string, string>>(),
  /** V2 (20261223000000_v2_rutt.sql): eget lagers adress och plats (ruttens start). */
  address: text("address"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  /** V2: "own" (standard) eller "partner" (lager som en partnerbutik håller åt oss). */
  heldBy: text("held_by").$type<"own" | "partner">().notNull().default("own"),
  /** V2: butiken som håller partnerns lager (bara när heldBy = "partner"). */
  partnerStoreId: uuid("partner_store_id"),
  ...stamps(),
});

/** Append-only. quantity är förändringen, utom vid 'count' (räknat antal). */
export const stockEvents = pgTable("stock_events", {
  id: id(),
  organizationId: orgId(),
  /** Ordningsnummer per organisation. Sätts alltid av databasen (triggern). */
  seq: bigint("seq", { mode: "number" }).notNull().default(0),
  locationId: uuid("location_id").notNull(),
  titleId: uuid("title_id").notNull(),
  kind: stockEventKind("kind").notNull(),
  quantity: integer("quantity").notNull(),
  occurredAt: ts("occurred_at").notNull().defaultNow(),
  businessDate: derivedBusinessDate(),
  performedBy: uuid("performed_by").default(sql`auth.uid()`),
  orderId: uuid("order_id"),
  transferGroupId: uuid("transfer_group_id"),
  note: text("note"),
  /** Inventeringens källa: null = Binderlab, "awish" = Awish-synken. */
  source: text("source"),
  ...created(),
});

// ---------------------------------------------------------------------------
// 6. Inköp
// ---------------------------------------------------------------------------

export const suppliers = pgTable("suppliers", {
  id: id(),
  organizationId: orgId(),
  name: text("name").notNull(),
  contactName: text("contact_name"),
  email: citext("email"),
  phone: text("phone"),
  defaultLeadTimeDays: integer("default_lead_time_days"),
  archivedAt: ts("archived_at"),
  ...stamps(),
});

export const supplierItems = pgTable("supplier_items", {
  id: id(),
  organizationId: orgId(),
  supplierId: uuid("supplier_id").notNull(),
  titleId: uuid("title_id").notNull(),
  packSize: integer("pack_size").notNull().default(1),
  minOrderQty: integer("min_order_qty").notNull().default(1),
  leadTimeDays: integer("lead_time_days"),
  unitCostOre: ore("unit_cost_ore").notNull(),
  ...stamps(),
});

export const purchaseOrders = pgTable("purchase_orders", {
  id: id(),
  organizationId: orgId(),
  supplierId: uuid("supplier_id").notNull(),
  status: purchaseOrderStatus("status").notNull().default("draft"),
  orderedOn: day("ordered_on"),
  expectedOn: day("expected_on"),
  receivedOn: day("received_on"),
  note: text("note"),
  ...stamps(),
});

export const purchaseOrderLines = pgTable("purchase_order_lines", {
  id: id(),
  organizationId: orgId(),
  purchaseOrderId: uuid("purchase_order_id").notNull(),
  titleId: uuid("title_id").notNull(),
  quantity: integer("quantity").notNull(),
  unitCostOre: ore("unit_cost_ore").notNull(),
  receivedQuantity: integer("received_quantity").notNull().default(0),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 7. Mål och utgångsläge
// ---------------------------------------------------------------------------

export const goals = pgTable("goals", {
  id: id(),
  organizationId: orgId(),
  scope: targetScope("scope").notNull(),
  storeId: uuid("store_id"),
  machineId: uuid("machine_id"),
  month: day("month").notNull(),
  metric: goalMetric("metric").notNull(),
  /** Öre för revenue/profit, antal för active_machines. */
  target: safeBigint("target").notNull(),
  ...stamps(),
});

export const baselines = pgTable("baselines", {
  id: id(),
  organizationId: orgId(),
  scope: targetScope("scope").notNull(),
  storeId: uuid("store_id"),
  machineId: uuid("machine_id"),
  metric: baselineMetric("metric").notNull(),
  /** Heltal i enheten `unit`. */
  value: safeBigint("value").notNull(),
  unit: baselineUnit("unit").notNull(),
  measuredFrom: day("measured_from"),
  measuredTo: day("measured_to"),
  source: text("source"),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 8. Perioder
// ---------------------------------------------------------------------------

/** Skrivs bara via close_period()/reopen_period(). */
export const periodCloses = pgTable("period_closes", {
  id: id(),
  organizationId: orgId(),
  month: day("month").notNull(),
  closedAt: ts("closed_at").notNull().defaultNow(),
  closedBy: uuid("closed_by"),
  reopenedAt: ts("reopened_at"),
  reopenedBy: uuid("reopened_by"),
  /** Varför månaden öppnades (20261220100000_manadsstangning_fran_appen.sql). */
  reopenedReason: text("reopened_reason"),
  snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull().default({}),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 9. Rapporter
// ---------------------------------------------------------------------------

export const reportRecipients = pgTable("report_recipients", {
  id: id(),
  organizationId: orgId(),
  name: text("name").notNull(),
  email: citext("email").notNull(),
  kind: reportRecipientKind("kind").notNull(),
  storeId: uuid("store_id"),
  /** Butiksägaren för en mottagare av typen store_group (20270105000500). */
  storeOwnerId: uuid("store_owner_id"),
  active: boolean("active").notNull().default(true),
  ...stamps(),
});

export const reports = pgTable("reports", {
  id: id(),
  organizationId: orgId(),
  kind: reportKind("kind").notNull(),
  periodStart: day("period_start").notNull(),
  periodEnd: day("period_end").notNull(),
  storeId: uuid("store_id"),
  /** Butiksägaren för en samlad butiksrapport (20270105000500). */
  storeOwnerId: uuid("store_owner_id"),
  storagePath: text("storage_path"),
  generatedBy: uuid("generated_by"),
  generatedAt: ts("generated_at").notNull().defaultNow(),
  dataSnapshot: jsonb("data_snapshot").$type<Record<string, unknown>>().notNull(),
  calcVersion: text("calc_version").notNull(),
  ...stamps(),
});

/** Append-only. */
export const reportDeliveries = pgTable("report_deliveries", {
  id: id(),
  organizationId: orgId(),
  reportId: uuid("report_id").notNull(),
  recipientId: uuid("recipient_id"),
  /** T5: tomt bara för en manuell rad utan mottagare (20261205000100_rapport_delad.sql). */
  email: citext("email"),
  /** T5: 'email' = skickad från appen, 'manual' = delad för hand. */
  channel: text("channel").$type<"email" | "manual">().notNull().default("email"),
  status: reportDeliveryStatus("status").notNull(),
  sentAt: ts("sent_at"),
  providerMessageId: text("provider_message_id"),
  error: text("error"),
  ...created(),
});

// ---------------------------------------------------------------------------
// 10. Inställningar och ägande
// ---------------------------------------------------------------------------

export const organizationSettings = pgTable("organization_settings", {
  id: id(),
  organizationId: orgId(),
  vatRateBp: integer("vat_rate_bp").notNull().default(0),
  cardFeeBp: integer("card_fee_bp").notNull().default(0),
  /** Kortavgiften med startdatum (20261220100100_kortavgift_fran_datum.sql). Tom = en sats. */
  cardFeeHistory: jsonb("card_fee_history")
    .$type<{ from: string; bp: number }[]>()
    .notNull()
    .default([]),
  fiscalYearStartMonth: integer("fiscal_year_start_month").notNull().default(1),
  /** Företagsuppgifter i kontrakt (20261106050000_foretagsuppgifter.sql). null = tom rad. */
  companyName: text("company_name"),
  orgNumber: text("org_number"),
  companyAddress: text("company_address"),
  contactName: text("contact_name"),
  contactEmail: text("contact_email"),
  contactPhone: text("contact_phone"),
  /** Butiksrapporten som underlag (20261217000000_rapport_underlag.sql). */
  vatNumber: text("vat_number"),
  reportVatMode: text("report_vat_mode").$type<"added" | "none">().notNull().default("added"),
  /** "Vi säljer med vinstmarginalbeskattning (VMB)" (20261218000000_rapport_vmb.sql). */
  reportVmb: boolean("report_vmb").notNull().default(false),
  /** "Vi äger och driver automaterna i butikerna" (20261218000200_rapport_automat.sql). */
  reportOwnsMachines: boolean("report_owns_machines").notNull().default(false),
  /** Prisråd: mål för marginalen före butikernas andel (20261120000000_prisrad.sql). */
  targetMarginBp: integer("target_margin_bp").notNull().default(2500),
  /** T5: momsgränsen vi varnar vid och "Revisorn har koll" (20261205000000_installningar_varning.sql). */
  vatLimitOre: ore("vat_limit_ore").notNull().default(12_000_000),
  vatOkAt: ts("vat_ok_at"),
  /** V2 dagens rutt (20261223000000_v2_rutt.sql): högst så många besök och pack per dag. */
  routeMaxStops: integer("route_max_stops").notNull().default(6),
  routeMaxPacks: integer("route_max_packs").notNull().default(350),
  /** V2: besöksdagar, 1 = måndag … 7 = söndag (standard mån–fre). */
  routeWeekdays: int2Array("route_weekdays").notNull().default([1, 2, 3, 4, 5]),
  /** Utbetalningar (20261230000000_partneravtal.sql): momsen att spara och påminnelsen. */
  vatReserveMode: text("vat_reserve_mode")
    .$type<"auto" | "vmb" | "standard" | "none">()
    .notNull()
    .default("auto"),
  payoutReminderDays: integer("payout_reminder_days").notNull().default(7),
  /** Utbetalningar räknas från och med den dagen (pengarna kom); null = alla. */
  payoutsFrom: date("payouts_from", { mode: "string" }),
  /** Återbetalningar till kunder: i Nayax (dras från utbetalningen) eller av ägaren själv. */
  refundsPaidVia: text("refunds_paid_via")
    .$type<"nayax" | "outside">()
    .notNull()
    .default("outside"),
  /**
   * Målandel för butikerna (20270103000100_malandel.sql): pris mot kund räknas så att
   * butikerna får den här andelen av den verkliga vinsten. null = av (aldrig satt).
   * Bara ägare, admin och läsare läser raden; butiker aldrig.
   */
  storeTargetEnabled: boolean("store_target_enabled"),
  /** Målandelen i bp; 3333 betyder exakt en tredjedel (src/domain/customer-price-target.ts). */
  storeTargetBp: integer("store_target_bp"),
  ...stamps(),
});

export const ownerShares = pgTable("owner_shares", {
  id: id(),
  organizationId: orgId(),
  memberUserId: uuid("member_user_id"),
  holderName: text("holder_name").notNull(),
  shareBp: integer("share_bp").notNull(),
  validFrom: day("valid_from").notNull(),
  ...stamps(),
});

export const ledgerAccounts = pgTable("ledger_accounts", {
  id: id(),
  organizationId: orgId(),
  key: text("key").notNull(),
  basAccount: text("bas_account").notNull(),
  name: text("name").notNull(),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 11. Senare faser
// ---------------------------------------------------------------------------

export const alerts = pgTable("alerts", {
  id: id(),
  organizationId: orgId(),
  kind: text("kind").notNull(),
  severity: alertSeverity("severity").notNull(),
  machineId: uuid("machine_id"),
  storeId: uuid("store_id"),
  titleId: uuid("title_id"),
  message: text("message"),
  triggeredAt: ts("triggered_at").notNull().defaultNow(),
  acknowledgedAt: ts("acknowledged_at"),
  acknowledgedBy: uuid("acknowledged_by"),
  // Fas 8 (20261102122143_drift_larm_arenden.sql): incidentens tillstånd (@/analytics/alerts).
  incidentKey: text("incident_key"),
  alertGroup: text("alert_group"),
  status: text("status").notNull().default("open"),
  title: text("title"),
  evidence: jsonb("evidence").notNull().default({}).$type<Record<string, unknown>>(),
  link: text("link"),
  lastSeenAt: ts("last_seen_at"),
  closedAt: ts("closed_at"),
  lastNotifiedAt: ts("last_notified_at"),
  notifiedSeverity: alertSeverity("notified_severity"),
  notifyCount: integer("notify_count").notNull().default(0),
  occurrences: integer("occurrences").notNull().default(1),
  reopenCount: integer("reopen_count").notNull().default(0),
  oneShot: boolean("one_shot").notNull().default(false),
  resolvedNotifiedAt: ts("resolved_notified_at"),
  suppressedBy: text("suppressed_by"),
  ...stamps(),
});

export const incidents = pgTable("incidents", {
  id: id(),
  organizationId: orgId(),
  machineId: uuid("machine_id").notNull(),
  kind: text("kind").notNull(),
  startedAt: ts("started_at").notNull(),
  endedAt: ts("ended_at"),
  description: text("description"),
  actionTaken: text("action_taken"),
  // Fas 8: kundärenden (status, ansvarig, order, titel, återbetalning i öre).
  status: text("status").notNull().default("open"),
  assigneeId: uuid("assignee_id"),
  orderId: uuid("order_id"),
  titleId: uuid("title_id"),
  refundedOre: ore("refunded_ore").notNull().default(0),
  refundedOn: day("refunded_on"),
  customerContact: text("customer_contact"),
  ...stamps(),
});

// ---------------------------------------------------------------------------
// 12. Ändringslogg (append-only, skrivs bara av triggern private.audit())
// ---------------------------------------------------------------------------

export const auditLog = pgTable("audit_log", {
  id: id(),
  organizationId: orgId(),
  tableName: text("table_name").notNull(),
  rowId: uuid("row_id").notNull(),
  action: auditAction("action").notNull(),
  actorId: uuid("actor_id"),
  occurredAt: ts("occurred_at").notNull().defaultNow(),
  before: jsonb("before").$type<Record<string, unknown>>(),
  after: jsonb("after").$type<Record<string, unknown>>(),
});

// ---------------------------------------------------------------------------
// Vyer (security_invoker = true: RLS gäller den som frågar)
// ---------------------------------------------------------------------------

/** Saldo per lagerplats och titel: senaste inventering plus händelserna efter. */
export const stockLevels = pgView("stock_levels", {
  organizationId: uuid("organization_id").notNull(),
  locationId: uuid("location_id").notNull(),
  titleId: uuid("title_id").notNull(),
  quantity: integer("quantity").notNull(),
  lastCountedAt: ts("last_counted_at"),
  lastEventAt: ts("last_event_at"),
}).existing();

/** stock_levels för alla aktiva egna lager (kind 'warehouse'). */
export const warehouseStock = pgView("warehouse_stock", {
  organizationId: uuid("organization_id").notNull(),
  locationId: uuid("location_id").notNull(),
  titleId: uuid("title_id").notNull(),
  quantity: integer("quantity").notNull(),
  lastCountedAt: ts("last_counted_at"),
  lastEventAt: ts("last_event_at"),
}).existing();

/** Prisperioder per titel. valid_to är sista dagen (inklusive), null = tills vidare. */
export const purchasePricePeriods = pgView("purchase_price_periods", {
  id: uuid("id").notNull(),
  organizationId: uuid("organization_id").notNull(),
  titleId: uuid("title_id").notNull(),
  unitCostOre: ore("unit_cost_ore").notNull(),
  validFrom: day("valid_from").notNull(),
  validTo: day("valid_to"),
}).existing();

// Fas 9 Ekonomi: utbetalningar, avvikelser och fasta kostnader.
export * from "./schema/ekonomi";

// Expansion och effekt (expansion_leads, effect_measurements, effect_settings).
export * from "./schema/expansion";

// Fas 6 Rapporter: godkännande av rapporter.
export * from "./schema/rapporter";

// Fas 6b Assistent: logg över frågor och svar.
export * from "./schema/assistant";

// Fas 8 Drift: larmprenumerationer, push, utskick och påfyllning från fältet.
export * from "./schema/drift";

// Fas 11 Marknad: releaser, leverantörspriser, fackfördelning, sortiment och pristester.
export * from "./schema/marknad";

// Fas 2 Datakällor: mellanlagring av uppladdade orderlistor.
export * from "./schema/datakallor";

// Fas 3 Att göra: avbockade punkter.
export * from "./schema/att-gora";

// Awish Chrome-tillägget (borttaget): synk-tokens, tabellen ligger kvar oanvänd.
export * from "./schema/tillagg";

// Bokföring: kontoplanen, månader markerade som skickade och kvitton.
export * from "./schema/bokforing";

// Managerpaket 5: morgonbriefen på Hem.
export * from "./schema/brief";
// Tillväxt: kampanjer på automaternas skärm och gratis-pack-koder.
export * from "./schema/tillvaxt";
// Värde: logg över automatiskt arbete (Awish-push).
export * from "./schema/varde";

// Granskning och oberoende: logg över "Exportera all data".
export * from "./schema/granskning";

// Daglig kontroll (20261114000000_daglig_kontroll.sql).
export * from "./schema/kontroll";

// Mystery packs: innehåll och packning (20261115000000_mystery_packs.sql).
export * from "./schema/mystery";

// Inventering: sparade inventeringar av ett eget lager (20261121000000_inventering.sql).
export * from "./schema/inventering";

// Veckosammanfattning (20261123000000_veckosammanfattning.sql).
export * from "./schema/vecka";

// Inköp: ett inskick skrivs aldrig två gånger (20261210000000_inkop_en_gang.sql).
export * from "./schema/inkop";

// Butiksägare: bolaget som äger butikerna (20261219000000_butiksagare.sql).
export * from "./schema/butiksagare";

// V2: dagens rutt och produktbyten (20261223000000_v2_rutt.sql, 20261223000100_v2_produktbyte.sql).
export * from "./schema/v2";

// Notis vid varje försäljning: order som notisjobbet har tagit om hand (20261227000000_saljnotis.sql).
export * from "./schema/saljnotis";

// Om Awish krånglar: hälsan per Awish-väg (20261229000000_awish_halsa.sql).
export * from "./schema/awish-halsa";
// Utbetalningar från Nayax: partneravtal, uträkningar och betalningar (20261230*).
export * from "./schema/utbetalning";
// Awish styrning: API-läge, granskningslogg och strömschema (20261231000000_awish_styrning.sql).
export * from "./schema/awish-styrning";
// Nayax som facit för betalda köp (20270105000100_nayax.sql).
export * from "./schema/nayax";
// Vndy som automatplattform (20270105005100_vndy.sql).
export * from "./schema/vndy";
export * from "./schema/kamera";
// Binderlab Automat, "Egen app" (20270110000100_automat_enheter.sql).
export * from "./schema/kiosk";
