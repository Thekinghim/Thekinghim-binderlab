/**
 * Katalogtester: regler som ska gälla för VARJE tabell, vy och funktion.
 * Allt läses ur Postgres-katalogen, så en ny tabell som bryter mot reglerna
 * får testerna att fallera utan att någon behöver komma ihåg att lägga till den.
 */

import { is, sql } from "drizzle-orm";
import { getTableConfig, getViewConfig, PgEnumColumn, PgTable, PgView } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "../../src/db/schema";
import {
  asAnon,
  attempt,
  db,
  orgScopedTables,
  publicColumns,
  publicTables,
  publicViews,
  rel,
  rows,
} from "./helpers";

const tables = await publicTables();
const views = await publicViews();
const scoped = await orgScopedTables();
const columns = await publicColumns();

const APPEND_ONLY = [
  "assistant_logs",
  "audit_log",
  // Värde: logg över automatiskt arbete (20261111000000_varde.sql).
  "automation_log",
  // Logg över "Exportera all data" (20261111020100_granskning_dataexport.sql).
  "data_exports",
  "deviation_reviews",
  "import_rows",
  // Mystery packs: innehållets versioner (20261115000000_mystery_packs.sql).
  "mystery_recipe_items",
  "mystery_recipes",
  "payout_imports",
  "payout_lines",
  // Utbetalningar från Nayax: raderna i en uträkning (20261230000200_utbetalning_fordelning.sql).
  "payout_allocation_lines",
  // V2: produktbyten i Awish-fack (20261223000100_v2_produktbyte.sql).
  "product_swaps",
  // Inköp: ett inskick skrivs aldrig två gånger (20261210000000_inkop_en_gang.sql).
  "purchase_requests",
  "report_approvals",
  "report_deliveries",
  "report_files",
  // Daglig kontroll (20261114000000_daglig_kontroll.sql).
  "self_check_runs",
  // Inventering: en rad per sparad inventering (20261121000000_inventering.sql).
  "stock_counts",
  "stock_events",
  "voucher_deliveries",
];
const RPCS = [
  "accept_invitation",
  // Mina inbjudningar (20261105060000_mina_inbjudningar.sql): egen inbjudan utan mejllänk.
  "accept_my_invitation",
  // Abonnemang (20261111010000_abonnemang.sql): är den inloggade plattformsoperatör.
  "am_platform_operator",
  // Flera lager (20261104210000_flera_lager.sql): ta bort/ta tillbaka ett eget lager (ägare, admin).
  "archive_warehouse",
  "attach_contract_file",
  // Runda 2, spår T1: automater som väntar på Awish efter en misslyckad sändning
  // (20261201000000_awish_push_misslyckad.sql; ägare, admin, påfyllare).
  "awish_push_pending",
  // Datakällor: Awish gRPC-uppgifter till Vault (ägare, admin), returnerar aldrig hemligheten.
  "awish_save_credentials",
  // Awish webbpanel: e-post/lösenord till Vault och push på/av (ägare, admin).
  "awish_save_web_credentials",
  "awish_set_web_push",
  "awish_undo_pending",
  "close_period",
  // Signering på plats: engångslänk till avtalets PDF (ägare, admin).
  "create_contract_signing_link",
  // Kom igång: första organisationen, med lås och medlemskapskontroll i databasen.
  "create_first_organization",
  "create_invitation",
  "create_organization",
  "create_store_invitation",
  // Flera lager: nytt eget lager (ägare, admin).
  "create_warehouse",
  // Egen app (20270110000100_automat_enheter.sql): kopplingskod, bekräftelse och spärr av
  // enheten i automaten (ägare, admin, aldrig i en demo).
  "kiosk_confirm_device",
  "kiosk_create_pairing_code",
  "kiosk_revoke_device",
  // Egen app, steg 3 (20270110000300_automat_forsaljning.sql): börja läsa försäljningen från
  // automaten (ägare, admin, aldrig i en demo).
  "kiosk_start_orders",
  // Lager (fas 5): visningsnamn för dem som registrerat lagerhändelser, alla roller.
  "lager_performers",
  // Lager (fas 7): sortimentets perioder per automat och titel, alla roller.
  "lager_slot_periods",
  // Demo för kunder (20261108000000_demo_kunder.sql): ägarens lista, bara i en riktig organisation.
  "list_customer_demos",
  "list_members",
  // Awish: automatens anslutning (online/offline) per automat, alla roller
  // (20261110000000_awish_online_konto.sql).
  "machine_connectivity",
  "merge_titles",
  "my_invitations",
  // Runda 2, spår T1: påfyllarens egna packningar de senaste 30 minuterna, utan kostnad
  // (20261201000100_mina_packningar.sql; ägare, admin, påfyllare).
  "my_recent_mystery_packings",
  // Abonnemang: organisationens egen plan och automater (ägare, admin).
  "my_subscription",
  // Nayax: spara token för Lynx API i Vault (20270105000100_nayax.sql, ägare, admin).
  // Nayax-inloggning: ta bort och spara användarnamn och lösenord i Vault
  // (20270105000200_nayax_inloggning.sql, ägare, admin).
  "nayax_delete_login",
  "nayax_save_login",
  "nayax_save_token",
  // Mystery packs (20261115000000_mystery_packs.sql): packa (ägare, admin, påfyllare).
  "pack_mystery",
  // Abonnemang: plattformens data och planer (bara plattformsoperatörer).
  "platform_overview_data",
  "platform_save_plan",
  "portal_agreements",
  // Butiksportalen: butikens avtal och avtalsfil (20261104233400_butik_avrakning.sql).
  "portal_contract_file",
  "portal_contracts",
  "portal_faults",
  "portal_machines",
  "portal_report",
  // Butiksrapporten: butikens val "Visa detaljer i rapporten" (20261215000000_rapport_detaljer.sql).
  "portal_report_details",
  "portal_report_fault",
  "portal_reports",
  "portal_sales",
  // Butiksportalen: butikens månadsavräkningar.
  "portal_settlements",
  // Butiksportalen: betalningarna för egna perioder (20261221000000_butiksbetalning_period.sql).
  "portal_store_payments",
  "portal_stores",
  // Butiksportalen: köp som inte levererades på butikens automater (belopp per automat och dag,
  // 20270119000000_vndy_dagssummor.sql).
  "portal_undelivered",
  // TILLFÄLLIGT: Preliminärt saldo medan Awish inte registrerar köp
  // (20270104000500_preliminart_saldo.sql; ägare, admin, påfyllare, läsare).
  "preliminary_stock_gaps",
  // Att göra (fas 3): påfyllning med uttag från centrallagret (ägare, admin, påfyllare).
  "register_refill",
  "register_refill_once",
  // Flera lager: byt namn på ett eget lager (ägare, admin).
  "rename_warehouse",
  "reopen_period",
  // Månadsstängning från appen: öppna med anledning (ägare).
  "reopen_period_with_reason",
  // Klientfel (20261231000200_klientfel.sql): telefonens eget fel till private.client_errors,
  // alla inloggade, högst 30 per person och timme.
  "report_client_error",
  // V2: dagens gräns för rutten, för alla roller (20261223000000_v2_rutt.sql).
  "route_settings",
  "sales_data_until",
  // Mystery packs: spara innehållet (ägare, admin).
  "save_mystery_recipe",
  // Inventering: spara ett helt lagers räkning i en transaktion (ägare, admin).
  "save_stock_count",
  // Enkel vy och språk på en obesvarad inbjudan (20261116000000_enkel_vy_och_sprak.sql).
  "set_invitation_options",
  // Flera lager: automatens "Fylls på från" (ägare, admin).
  "set_refill_source",
  // Testköp: markera en order som testköp och ångra (20261105070000_testkop.sql, ägare, admin).
  "set_test_purchase",
  // Exportera all data (20261111020100_granskning_dataexport.sql): loggar exporten och
  // begränsar till 3 per timme och organisation (ägaren).
  // Påfyllare i butiken (20261228000100_butikspafyllare.sql): bara egna automater.
  "staff_fill_data",
  "staff_my_machines",
  "start_data_export",
  // Flera lager: flytt mellan egna lager och ångra flytt (ägare, admin).
  "transfer_stock",
  "undo_field_refills",
  // Mystery packs: ångra en packning inom 30 minuter (ägare, admin, påfyllare).
  "undo_mystery_packing",
  "undo_transfer",
  // Värde: antal uppgifter Binderlab gjort per månad (20261111000000_varde.sql, ägare, admin).
  "varde_automation_counts",
  // Vndy: koppla Vndys automat till en automat (20270105005100_vndy.sql, ägare, admin).
  "vndy_link_machine",
  // Vndy: automater som väntar på en sändning till Vndy (20270106000200_vndy_push_sakerhet.sql;
  // ägare, admin, påfyllare).
  "vndy_push_pending",
  // Vndy: spara token i Vault (20270105005100_vndy.sql, ägare, admin).
  "vndy_save_token",
];
/**
 * RPC:er som kör med anroparens rättigheter (security invoker) i stället för definer.
 * De kontrollerar rollen själva och läser via en definer-funktion i private som har
 * samma kontroll (20261102150500_drift_sales_last_order.sql).
 */
const INVOKER_RPCS = ["machine_connectivity", "sales_data_until"];

function columnsOf(table: string) {
  return columns.filter((c) => c.table === table);
}

describe("tabeller", () => {
  it("katalogen innehåller alla tabeller i datamodell v2", () => {
    expect(tables).toEqual(
      [
        "alert_deliveries",
        "alert_runs",
        "alert_subscriptions",
        "alerts",
        // AI-rådgivaren: körningar och förslag (20261104090000_ai_radgivare.sql).
        // Morgonbriefen på Hem (20261104180000_morgonbrief.sql).
        "ai_briefs",
        "ai_runs",
        "ai_suggestions",
        // Assistenten v2: åtgärder, samtal och minne (20270102000100_assistent_v2.sql).
        "assistant_actions",
        "assistant_conversations",
        "assistant_logs",
        "assistant_memories",
        "assortment_changes",
        "audit_log",
        // Awish styrning: API-läge och granskningslogg (20261231000000_awish_styrning.sql).
        "awish_actions",
        "awish_api_state",
        // Värde: logg över automatiskt arbete (20261111000000_varde.sql).
        "automation_log",
        // Om Awish krånglar: hälsan per Awish-väg (20261229000000_awish_halsa.sql).
        "awish_path_health",
        "baselines",
        // Bokföring: kontoplan, skickade månader, kvitton (20261103210000_bokforing.sql)
        // och sparade månadspaket (20261104130000_bokforing_paket.sql).
        "bookkeeping_months",
        "bookkeeping_packages",
        "bookkeeping_receipts",
        "bookkeeping_settings",
        // Kampanjer och gratis-pack (20261104233100_kampanjer_gratis_pack.sql).
        "campaign_machines",
        "campaigns",
        // Signering på plats (20261104233200_avtal_signering.sql).
        "contract_signatures",
        "contract_signing_links",
        "contracts",
        // Logg över "Exportera all data" (20261111020100_granskning_dataexport.sql).
        "data_exports",
        "data_sources",
        "deviation_reviews",
        "effect_measurements",
        "effect_settings",
        "expansion_leads",
        "field_submissions",
        "fixed_costs",
        "free_pack_batches",
        "free_pack_codes",
        "goals",
        // Plan för fler automater (20261104233300_tillvaxt_plan.sql).
        "growth_plans",
        "import_rows",
        // Datakällor: mellanlagring av uppladdningar (tillfälliga rader).
        "import_upload_chunks",
        "import_uploads",
        "imports",
        "incidents",
        "invitations",
        // Egen app: enheter, fack, priser, styrning, versioner, kommandon, åtgärder, händelser
        // (20270110000100_automat_enheter.sql).
        "kiosk_actions",
        "kiosk_app_releases",
        "kiosk_app_rollouts",
        "kiosk_configs",
        "kiosk_device_commands",
        "kiosk_devices",
        "kiosk_events",
        "kiosk_heartbeats",
        "kiosk_machine_controls",
        // Egen app, steg 4: våra egna packbilder till skärmens bannrar (20270110000400_automat_tema.sql).
        "kiosk_media",
        // Egen app, steg 3: vilket fack varje order kom från (20270110000300_automat_forsaljning.sql).
        "kiosk_order_slots",
        // Prisvakten för Egen app: godkända priser per fack (20270110000210_automat_lager.sql).
        "kiosk_price_acks",
        "kiosk_slot_prices",
        "kiosk_slots",
        "kiosk_stock_commands",
        // Egen app, steg 4: skärmens tema per automat.
        "kiosk_themes",
        // Egen app, steg 3: köpen från automaten och granskningen.
        "kiosk_vend_attempts",
        "ledger_accounts",
        "machine_investments",
        "machine_placements",
        // Awish styrning: strömschema per automat (20261231000000_awish_styrning.sql).
        "machine_power_schedules",
        // Målandel: priset per automat och titel enligt Awish (20270103000100_malandel.sql).
        "machine_sale_prices",
        // Fyllnadsgrad: kapacitet per automat och titel från Awish (20261104163000_fack_kapacitet.sql).
        "machine_slot_capacity",
        "machine_slots",
        "machines",
        "memberships",
        // Mystery packs: innehåll och packningar (20261115000000_mystery_packs.sql).
        "mystery_packings",
        "mystery_recipe_items",
        "mystery_recipes",
        // Nayax: köpen från kortläsaren (20270105000100_nayax.sql).
        "nayax_transactions",
        "orders",
        "organization_settings",
        "organizations",
        "owner_shares",
        // Utbetalningar från Nayax (20261230000000–20261230000200): partneravtal,
        // ihågkomna filformat, utkast, uträkningar och betalningar till andra än butiker.
        // Partnerns utlägg och önskade pengar (20270121000000_partner_utlagg.sql).
        "partner_advances",
        "partner_agreements",
        "payout_allocation_lines",
        "payout_allocations",
        "payout_drafts",
        "payout_import_mappings",
        "payout_imports",
        "payout_lines",
        "payout_summaries",
        "payouts",
        "period_closes",
        "profiles",
        "purchase_order_lines",
        "purchase_orders",
        "purchase_prices",
        // Inköp: ett inskick per formulär (20261210000000_inkop_en_gang.sql).
        "purchase_requests",
        "price_experiment_machines",
        "price_experiments",
        // V2: produktbyten i Awish-fack (20261223000100_v2_produktbyte.sql).
        "product_swaps",
        "push_subscriptions",
        "recipient_payments",
        // Påminnelser (20270102000100_assistent_v2.sql).
        "reminders",
        "release_allocations",
        "releases",
        "report_approvals",
        "report_deliveries",
        "report_files",
        "report_recipients",
        "reports",
        // V2: ändringar i dagens rutt (20261223000000_v2_rutt.sql).
        "route_day_changes",
        // Daglig kontroll: resultatet per körning (20261114000000_daglig_kontroll.sql).
        "self_check_runs",
        // Notis vid varje försäljning: order som har notifierats (20261227000000_saljnotis.sql).
        "sale_notifications",
        // Lager: larmgräns per automat och titel (20261103160000_lager_larmgrans.sql).
        "slot_alerts",
        "source_machines",
        // Inventering: sparade inventeringar (20261121000000_inventering.sql).
        "stock_counts",
        "stock_events",
        "stock_locations",
        "store_agreements",
        // Månadsavräkning per butik (20261104233400_butik_avrakning.sql).
        "store_settlements",
        // Betalningar till butikerna för egna perioder (20261221000000_butiksbetalning_period.sql).
        "store_payments",
        // Butiksägare: bolaget som äger butikerna (20261219000000_butiksagare.sql).
        "store_owners",
        "stores",
        "supplier_items",
        "supplier_price_quotes",
        "suppliers",
        // Awish Chrome-tillägget (borttaget): synk-tokens, tabellen ligger kvar oanvänd.
        "sync_tokens",
        "title_aliases",
        "titles",
        // Att göra: tilldelade punkter (20261104170000_managerpaket_ansvar.sql).
        "todo_assignments",
        // Att göra: avbockade punkter (20261102113602_att_gora_todo_dismissals.sql).
        "todo_dismissals",
        // Vndy: varor, köp, ordernas varor, fack och sändningar (20270105005100_vndy.sql).
        // Fackvakt: historik, kapacitet och räknestatus per fack (20270107000000_fack_vakt.sql).
        // Kamerans smarta funktioner (20270124000000_kamera_smart.sql).
        "camera_events",
        "camera_smart",
        "vndy_lane_events",
        "vndy_lane_settings",
        "vndy_lanes",
        "vndy_order_products",
        // Prisvakten: "OK, avsiktligt" per fack (20270107000100_prisvakt.sql).
        "vndy_price_acks",
        // Priser i Vndy: loggen över prisändringar (20270108000000_vndy_priser.sql).
        "vndy_price_changes",
        "vndy_products",
        "vndy_pushes",
        "vndy_transactions",
        // Vndys försäljningsrapport per automat och dag (20270119000000_vndy_dagssummor.sql).
        "vndy_daily_totals",
        "voucher_deliveries",
        // Veckosammanfattning: det som skickades per person och vecka
        // (20261123000000_veckosammanfattning.sql).
        "weekly_summaries",
      ].sort(),
    );
    expect(scoped).toEqual(tables.filter((t) => t !== "organizations"));
  });

  it.each(tables)(
    "%s har RLS påslaget och minst en select-policy för authenticated",
    async (table) => {
      const [info] = await rows<{ rls: boolean; policies: number }>(
        db(),
        sql`select c.relrowsecurity as rls,
                 (select count(*)::int from pg_policies p
                   where p.schemaname = 'public' and p.tablename = c.relname
                     and p.cmd in ('SELECT', 'ALL')) as policies
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = ${table}`,
      );
      expect(info?.rls).toBe(true);
      expect(info?.policies).toBeGreaterThan(0);
    },
  );

  it.each(scoped)(
    "%s har forbid_org_change-trigger, unique (organization_id, id) och FK till organizations",
    async (table) => {
      const triggers = await rows<{ name: string }>(
        db(),
        sql`select t.tgname as name from pg_trigger t
          join pg_proc p on p.oid = t.tgfoid
          join pg_namespace pn on pn.oid = p.pronamespace
          where t.tgrelid = ${`public.${table}`}::regclass
            and not t.tgisinternal
            and pn.nspname = 'private' and p.proname = 'forbid_org_change'
            and (t.tgtype & 2) = 2   -- before
            and (t.tgtype & 16) = 16 -- update
            and (t.tgtype & 1) = 1   -- for each row`,
      );
      expect(triggers.length).toBe(1);

      const uniques = await rows<{ cols: string[] }>(
        db(),
        sql`select array(select a.attname::text from unnest(con.conkey) k(n)
                       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n
                       order by a.attname) as cols
          from pg_constraint con
          where con.conrelid = ${`public.${table}`}::regclass and con.contype in ('u', 'p')`,
      );
      expect(uniques.map((u) => u.cols.join(","))).toContain("id,organization_id");

      const orgFk = await rows<{ deltype: string }>(
        db(),
        sql`select con.confdeltype::text as deltype from pg_constraint con
          join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
          where con.conrelid = ${`public.${table}`}::regclass and con.contype = 'f'
            and con.confrelid = 'public.organizations'::regclass
            and array_length(con.conkey, 1) = 1 and a.attname = 'organization_id'`,
      );
      expect(orgFk.length).toBe(1);
      expect(orgFk[0]!.deltype).toBe("r"); // on delete restrict
    },
  );

  it("FK:er mellan organisationsdata är sammansatta och nollar aldrig organization_id", async () => {
    const fks = await rows<{
      name: string;
      table: string;
      ref: string;
      cols: string[];
      refcols: string[];
      deltype: string;
      setcols: string[];
    }>(
      db(),
      sql`select con.conname as name, cl.relname as table, rf.relname as ref,
                 array(select a.attname::text from unnest(con.conkey) with ordinality k(n, i)
                       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n order by k.i) as cols,
                 array(select a.attname::text from unnest(con.confkey) with ordinality k(n, i)
                       join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n order by k.i) as refcols,
                 con.confdeltype::text as deltype,
                 array(select a.attname::text from unnest(coalesce(con.confdelsetcols, '{}')) k(n)
                       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n) as setcols
          from pg_constraint con
          join pg_class cl on cl.oid = con.conrelid
          join pg_namespace n on n.oid = cl.relnamespace
          join pg_class rf on rf.oid = con.confrelid
          join pg_namespace rn on rn.oid = rf.relnamespace
          where n.nspname = 'public' and rn.nspname = 'public' and con.contype = 'f'
            and rf.relname <> 'organizations'`,
    );
    const problems: string[] = [];
    for (const fk of fks) {
      if (!scoped.includes(fk.table) || !scoped.includes(fk.ref)) {
        continue;
      }
      if (
        fk.cols.length !== 2 ||
        fk.cols[0] !== "organization_id" ||
        fk.refcols[0] !== "organization_id" ||
        fk.refcols[1] !== "id"
      ) {
        problems.push(`${fk.name}: inte (organization_id, x) → (organization_id, id)`);
      }
      if (
        ["n", "d"].includes(fk.deltype) &&
        (fk.setcols.length === 0 || fk.setcols.includes("organization_id"))
      ) {
        problems.push(`${fk.name}: on delete set null/default utan kolumnlista`);
      }
      if (fk.deltype === "c") {
        problems.push(`${fk.name}: on delete cascade mellan organisationsdata`);
      }
    }
    expect(fks.length).toBeGreaterThan(30);
    expect(problems).toEqual([]);
  });

  it.each(tables.filter((t) => t !== "audit_log"))(
    "%s har created_at/created_by och stämplas av triggers",
    async (table) => {
      const names = columnsOf(table).map((c) => c.column);
      expect(names).toContain("created_at");
      expect(names).toContain("created_by");
      const triggerFns = await rows<{ fn: string }>(
        db(),
        sql`select p.proname as fn from pg_trigger t join pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = ${`public.${table}`}::regclass and not t.tgisinternal`,
      );
      const fns = triggerFns.map((t) => t.fn);
      expect(fns).toContain("stamp_insert");
      if (APPEND_ONLY.includes(table)) {
        expect(names).not.toContain("updated_at");
        expect(fns).not.toContain("stamp_update");
      } else {
        expect(names).toContain("updated_at");
        expect(fns).toContain("stamp_update");
      }
    },
  );

  it.each(APPEND_ONLY)(
    "%s är append-only (trigger, ingen truncate, inga update/delete-rättigheter)",
    async (table) => {
      const triggerFns = await rows<{ fn: string }>(
        db(),
        sql`select p.proname as fn from pg_trigger t join pg_proc p on p.oid = t.tgfoid
          where t.tgrelid = ${`public.${table}`}::regclass and not t.tgisinternal`,
      );
      const fns = triggerFns.map((t) => t.fn);
      expect(fns).toContain("forbid_mutation");
      expect(fns).toContain("forbid_truncate");
      const [privs] = await rows<{ upd: boolean; del: boolean }>(
        db(),
        sql`select has_table_privilege('authenticated', ${`public.${table}`}, 'UPDATE') as upd,
                 has_table_privilege('authenticated', ${`public.${table}`}, 'DELETE') as del`,
      );
      expect(privs).toEqual({ upd: false, del: false });
    },
  );

  it("audit_log kan inte skrivas av någon klientroll, inte ens service_role", async () => {
    const [privs] = await rows<Record<string, boolean>>(
      db(),
      sql`select
            has_table_privilege('authenticated', 'public.audit_log', 'INSERT') as a_ins,
            has_table_privilege('authenticated', 'public.audit_log', 'UPDATE') as a_upd,
            has_table_privilege('authenticated', 'public.audit_log', 'DELETE') as a_del,
            has_table_privilege('service_role', 'public.audit_log', 'INSERT') as s_ins,
            has_table_privilege('service_role', 'public.audit_log', 'UPDATE') as s_upd,
            has_table_privilege('service_role', 'public.audit_log', 'DELETE') as s_del`,
    );
    expect(Object.values(privs!).every((v) => v === false)).toBe(true);
  });

  it("ingen klientroll har TRUNCATE, REFERENCES eller TRIGGER på någon tabell", async () => {
    const bad = await rows<{ grantee: string; table: string; privilege: string }>(
      db(),
      sql`select grantee, table_name as table, privilege_type as privilege
          from information_schema.role_table_grants
          where table_schema = 'public'
            and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')
            and privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER')`,
    );
    expect(bad).toEqual([]);
  });
});

describe("vyer", () => {
  it("vyerna finns", () => {
    expect(views).toEqual(["purchase_price_periods", "stock_levels", "warehouse_stock"]);
  });

  it.each(views)("%s har security_invoker = true och organization_id", async (view) => {
    const [info] = await rows<{ options: string[] | null }>(
      db(),
      sql`select c.reloptions as options from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = ${view}`,
    );
    expect(info?.options ?? []).toContain("security_invoker=true");
    expect(columnsOf(view).map((c) => c.column)).toContain("organization_id");
  });
});

describe("funktioner", () => {
  it("varje security definer-funktion har search_path = '' och kan inte köras av anon/public", async () => {
    const fns = await rows<{
      name: string;
      config: string[] | null;
      anon: boolean;
      public_exec: boolean;
    }>(
      db(),
      sql`select n.nspname || '.' || p.proname as name, p.proconfig as config,
                 has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                 coalesce(aclcontains(p.proacl, makeaclitem(0, p.proowner, 'EXECUTE', false)), true) as public_exec
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public', 'private') and p.prosecdef`,
    );
    expect(fns.length).toBeGreaterThan(15);
    const problems = fns.flatMap((f) => [
      ...(f.config?.includes('search_path=""') ? [] : [`${f.name}: search_path saknas`]),
      ...(f.anon ? [`${f.name}: anon kan köra`] : []),
      ...(f.public_exec ? [`${f.name}: PUBLIC kan köra`] : []),
    ]);
    expect(problems).toEqual([]);
  });

  it("alla funktioner i private har search_path satt", async () => {
    const missing = await rows<{ name: string }>(
      db(),
      sql`select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'private' and not coalesce(p.proconfig @> array['search_path=""'], false)`,
    );
    expect(missing).toEqual([]);
  });

  it("public innehåller bara RPC:erna, körbara av authenticated men inte anon", async () => {
    const fns = await rows<{ name: string; auth: boolean; anon: boolean; definer: boolean }>(
      db(),
      sql`select p.proname as name,
                 has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth,
                 has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
                 p.prosecdef as definer
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          order by p.proname`,
    );
    expect(fns.map((f) => f.name)).toEqual(RPCS);
    const problems = fns.flatMap((f) => [
      ...(f.auth ? [] : [`${f.name}: authenticated kan inte köra`]),
      ...(f.anon ? [`${f.name}: anon kan köra`] : []),
      ...(f.definer === !INVOKER_RPCS.includes(f.name)
        ? []
        : [`${f.name}: ${f.definer ? "security definer" : "security invoker"} oväntat`]),
    ]);
    expect(problems).toEqual([]);
  });
});

describe("policyer", () => {
  it("alla policyer i public gäller authenticated och läser auth.uid() via (select ...)", async () => {
    const policies = await rows<{
      table: string;
      name: string;
      roles: string[];
      qual: string | null;
      check: string | null;
    }>(
      db(),
      sql`select tablename as table, policyname as name, roles::text[] as roles, qual, with_check as check
          from pg_policies where schemaname = 'public'`,
    );
    expect(policies.length).toBeGreaterThan(80);
    const problems: string[] = [];
    for (const p of policies) {
      if (p.roles.join(",") !== "authenticated") {
        problems.push(`${p.table}.${p.name}: roller ${p.roles.join(",")}`);
      }
      for (const expr of [p.qual, p.check]) {
        const bare = (expr ?? "").replace(/SELECT auth\.uid\(\)/g, "").includes("auth.uid()");
        if (bare) {
          problems.push(`${p.table}.${p.name}: auth.uid() utan (select ...)`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("påfyllaren nämns bara i tillåtlistade tabellers policyer", async () => {
    const policies = await rows<{ table: string; expr: string }>(
      db(),
      sql`select tablename as table, coalesce(qual, '') || ' ' || coalesce(with_check, '') as expr
          from pg_policies where schemaname = 'public' and cmd = 'SELECT'`,
    );
    const withRefiller = [
      ...new Set(policies.filter((p) => p.expr.includes("'refiller'")).map((p) => p.table)),
    ].sort();
    // memberships saknas med flit: påfyllaren ser sitt eget medlemskap via user_id, inte via rollen.
    expect(withRefiller).toEqual([
      // Fas 8: egna rader (prenumerationer, push, utskick, inskick) och larm om automater/lager.
      "alert_deliveries",
      "alert_subscriptions",
      "alerts",
      // Assistenten v2: påfyllarens egna samtal (bara lagerdata, samma regel som loggen).
      "assistant_conversations",
      // Fas 6b: påfyllarens egna frågor till assistenten (bara lagerdata).
      "assistant_logs",
      "field_submissions",
      // Egen app: styrning, fack och antalskommandon (antal pack, inga belopp).
      "kiosk_machine_controls",
      "kiosk_slots",
      "kiosk_stock_commands",
      "machine_placements",
      // Fyllnadsgrad: kapacitet och fack från Awish (antal pack, inga belopp).
      "machine_slot_capacity",
      "machines",
      // Mystery packs: innehållet (antal och HIT, inga belopp), påfyllaren packar.
      "mystery_recipe_items",
      "mystery_recipes",
      "organizations",
      // V2: produktbyten (antal pack, inga belopp).
      "product_swaps",
      "profiles",
      "push_subscriptions",
      // V2: ändringar i dagens rutt (påfyllaren hoppar över och lägger till stopp).
      "route_day_changes",
      // Lager: larmgränsen (antal pack, inga belopp).
      "slot_alerts",
      "stock_events",
      "stock_locations",
      "stores",
      "title_aliases",
      "titles",
      // Att göra: tilldelning av lagerpunkter (20261104170000_managerpaket_ansvar.sql).
      "todo_assignments",
      // Fas 3 Att göra: bara avbockningar av lagerpunkter (refill:, stale-machine:), utan belopp.
      "todo_dismissals",
      // Vndy: kapacitet och räknestatus per fack (antal pack, inga belopp).
      "vndy_lane_settings",
    ]);
  });
});

describe("anon", () => {
  it("har inga rättigheter på någon tabell eller vy", async () => {
    const granted = await rows<{ name: string }>(
      db(),
      sql`select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind in ('r', 'v', 'm', 'p')
            and (has_table_privilege('anon', c.oid, 'SELECT') or has_table_privilege('anon', c.oid, 'INSERT')
              or has_table_privilege('anon', c.oid, 'UPDATE') or has_table_privilege('anon', c.oid, 'DELETE'))`,
    );
    expect(granted).toEqual([]);
  });

  it.each([...tables, ...views])("select på %s ger permission denied", async (relation) => {
    const outcome = await asAnon((tx) =>
      attempt(tx, (sp) => sp.execute(sql`select count(*) from ${rel(relation)}`)),
    );
    expect(outcome.code).toBe("42501");
  });

  it.each(RPCS)("kan inte köra %s", async (fn) => {
    const args: Record<string, ReturnType<typeof sql>> = {
      accept_invitation: sql`'x'`,
      accept_my_invitation: sql`gen_random_uuid()`,
      am_platform_operator: sql``,
      archive_warehouse: sql`gen_random_uuid(), gen_random_uuid()`,
      attach_contract_file: sql`gen_random_uuid(), gen_random_uuid(), 'x', 'x', 'application/pdf', 1::bigint, 'x'`,
      awish_save_credentials: sql`gen_random_uuid(), gen_random_uuid(), 'x', 'y', 'z'`,
      awish_save_web_credentials: sql`gen_random_uuid(), gen_random_uuid(), 'a@b.se', 'y'`,
      awish_set_web_push: sql`gen_random_uuid(), gen_random_uuid(), true`,
      close_period: sql`gen_random_uuid(), '2025-01-01'::date`,
      create_first_organization: sql`'x', 'x'`,
      create_contract_signing_link: sql`gen_random_uuid(), gen_random_uuid(), 'x', 'x', null, 7`,
      create_invitation: sql`gen_random_uuid(), 'a@b.se', 'viewer'`,
      create_organization: sql`'x', 'x'`,
      create_store_invitation: sql`gen_random_uuid(), gen_random_uuid(), 'a@b.se'`,
      create_warehouse: sql`gen_random_uuid(), 'x'`,
      kiosk_confirm_device: sql`gen_random_uuid(), gen_random_uuid(), 'x'`,
      kiosk_create_pairing_code: sql`gen_random_uuid(), gen_random_uuid(), 'x'`,
      kiosk_revoke_device: sql`gen_random_uuid(), gen_random_uuid()`,
      kiosk_start_orders: sql`gen_random_uuid(), gen_random_uuid()`,
      lager_performers: sql`gen_random_uuid()`,
      lager_slot_periods: sql`gen_random_uuid()`,
      list_customer_demos: sql`gen_random_uuid()`,
      list_members: sql`gen_random_uuid()`,
      machine_connectivity: sql`gen_random_uuid()`,
      merge_titles: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid()`,
      my_invitations: sql``,
      my_recent_mystery_packings: sql`gen_random_uuid(), gen_random_uuid()`,
      my_subscription: sql`gen_random_uuid()`,
      nayax_save_token: sql`gen_random_uuid(), gen_random_uuid(), 'x'`,
      nayax_save_login: sql`gen_random_uuid(), gen_random_uuid(), 'x', 'y'`,
      nayax_delete_login: sql`gen_random_uuid(), gen_random_uuid()`,
      pack_mystery: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1`,
      platform_overview_data: sql``,
      platform_save_plan: sql`gen_random_uuid(), '2026-01-01'::date, 'active', 0::bigint, 'SEK', null::date, null, null, null`,
      portal_agreements: sql`gen_random_uuid()`,
      portal_contract_file: sql`gen_random_uuid(), gen_random_uuid()`,
      portal_contracts: sql`gen_random_uuid()`,
      portal_faults: sql`gen_random_uuid()`,
      portal_machines: sql`gen_random_uuid()`,
      portal_report: sql`gen_random_uuid(), gen_random_uuid()`,
      portal_report_details: sql`gen_random_uuid()`,
      portal_report_fault: sql`gen_random_uuid(), gen_random_uuid(), 'store_other', 'x'`,
      portal_reports: sql`gen_random_uuid()`,
      portal_sales: sql`gen_random_uuid(), '2025-01-01'::date, '2025-01-31'::date`,
      portal_settlements: sql`gen_random_uuid()`,
      portal_stores: sql``,
      portal_store_payments: sql`gen_random_uuid()`,
      portal_undelivered: sql`gen_random_uuid(), '2025-01-01'::date, '2025-01-31'::date`,
      register_refill: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1`,
      register_refill_once: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1`,
      rename_warehouse: sql`gen_random_uuid(), gen_random_uuid(), 'x'`,
      reopen_period: sql`gen_random_uuid(), '2025-01-01'::date`,
      reopen_period_with_reason: sql`gen_random_uuid(), '2025-01-01'::date, 'Rödteam'`,
      report_client_error: sql`'/', 'x', '', null::text, null::text, null::text, '{}'::jsonb, null::uuid`,
      route_settings: sql`gen_random_uuid()`,
      sales_data_until: sql`gen_random_uuid()`,
      save_mystery_recipe: sql`gen_random_uuid(), gen_random_uuid(), 14, '[]'::jsonb`,
      save_stock_count: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), '[]'::jsonb`,
      set_invitation_options: sql`gen_random_uuid(), gen_random_uuid(), 'simple', 'en'`,
      set_refill_source: sql`gen_random_uuid(), gen_random_uuid(), null::uuid`,
      set_test_purchase: sql`gen_random_uuid(), gen_random_uuid(), true`,
      staff_fill_data: sql`gen_random_uuid(), gen_random_uuid()`,
      staff_my_machines: sql``,
      start_data_export: sql`gen_random_uuid()`,
      transfer_stock: sql`gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1`,
      undo_field_refills: sql`gen_random_uuid(), array[gen_random_uuid()]`,
      undo_mystery_packing: sql`gen_random_uuid(), gen_random_uuid()`,
      undo_transfer: sql`gen_random_uuid(), gen_random_uuid()`,
      varde_automation_counts: sql`gen_random_uuid(), '2026-10-01'::date, '2026-10-31'::date`,
      vndy_link_machine: sql`gen_random_uuid(), 'x', gen_random_uuid()`,
      vndy_push_pending: sql`gen_random_uuid()`,
      vndy_save_token: sql`gen_random_uuid(), gen_random_uuid(), 'x'`,
      // Runda 2, spår T1.
      awish_push_pending: sql`gen_random_uuid()`,
      awish_undo_pending: sql`gen_random_uuid()`,
      preliminary_stock_gaps: sql`gen_random_uuid(), now()`,
    };
    const outcome = await asAnon((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`select ${sql.identifier("public")}.${sql.identifier(fn)}(${args[fn]!})`),
      ),
    );
    expect(outcome.code).toBe("42501");
  });
});

describe("Drizzle-schemat stämmer med databasen", () => {
  const exported: unknown[] = Object.values(schema);
  const drizzleTables = exported.filter((v): v is PgTable => is(v, PgTable));
  const drizzleViews = exported.filter((v): v is PgView => is(v, PgView));

  function dbType(c: { dataType: string; udtName: string }): string {
    if (c.dataType === "ARRAY") return `${c.udtName.replace(/^_/, "")}[]`;
    // Klockslag heter bara "time" i Drizzle.
    if (c.dataType === "time without time zone") return "time";
    return c.dataType === "USER-DEFINED" ? c.udtName : c.dataType;
  }

  it("samma tabeller och vyer", () => {
    expect(drizzleTables.map((t) => getTableConfig(t).name).sort()).toEqual(tables);
    expect(drizzleViews.map((v) => getViewConfig(v).name).sort()).toEqual(views);
  });

  it.each(drizzleTables.map((t) => [getTableConfig(t).name, t] as const))(
    "%s: kolumner, typer och null-barhet",
    (name, table) => {
      const expected = columnsOf(name).map(
        (c) => `${c.column}: ${dbType(c)}${c.nullable ? "" : " not null"}`,
      );
      const actual = getTableConfig(table).columns.map(
        (c) => `${c.name}: ${c.getSQLType()}${c.notNull ? " not null" : ""}`,
      );
      expect(actual.sort()).toEqual(expected.sort());
    },
  );

  it.each(drizzleViews.map((v) => [getViewConfig(v).name, v] as const))(
    "vyn %s: kolumner och typer",
    (name, view) => {
      const expected = columnsOf(name).map((c) => `${c.column}: ${dbType(c)}`);
      const fields = Object.values(getViewConfig(view).selectedFields) as {
        name: string;
        getSQLType(): string;
      }[];
      expect(fields.map((c) => `${c.name}: ${c.getSQLType()}`).sort()).toEqual(expected.sort());
    },
  );

  it("uppräkningstyperna har samma värden i samma ordning", async () => {
    const enums = await rows<{ name: string; values: string[] }>(
      db(),
      sql`select t.typname as name, array_agg(e.enumlabel::text order by e.enumsortorder) as values
          from pg_type t join pg_enum e on e.enumtypid = t.oid
          join pg_namespace n on n.oid = t.typnamespace
          where n.nspname = 'public' group by t.typname`,
    );
    const drizzleEnums = exported
      .filter((v): v is typeof schema.memberRole => typeof v === "function" && "enumName" in v)
      .map((e) => ({ name: e.enumName, values: [...e.enumValues] }));
    expect(drizzleEnums.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      enums.sort((a, b) => a.name.localeCompare(b.name)),
    );
    // Alla enum-kolumner i Drizzle pekar på en befintlig typ.
    const enumNames = new Set(enums.map((e) => e.name));
    for (const table of drizzleTables) {
      for (const column of getTableConfig(table).columns) {
        if (is(column, PgEnumColumn)) {
          expect(enumNames.has(column.enum.enumName)).toBe(true);
        }
      }
    }
  });
});
