import { describe, expect, it } from "vitest";

import { checkSql, guardSql } from "./sql-guard";

const ok = (sql: string) => expect(checkSql(sql), sql).toMatchObject({ ok: true });
const denied = (sql: string, pattern?: RegExp) => {
  const r = checkSql(sql);
  expect(r.ok, sql).toBe(false);
  if (pattern && !r.ok) expect(r.error).toMatch(pattern);
};

describe("guardSql godtar vanliga läsfrågor", () => {
  it.each([
    "select count(*) from orders where not ar_testkop",
    "SELECT automat_kod, sum(belopp_kr) AS kr FROM assistant.orders WHERE datum = current_date GROUP BY 1 ORDER BY 2 DESC;",
    "select datum, klockslag from orders where klockslag < '14:30' and veckodag = 6",
    "with idag as (select automat_kod, count(*) n from orders where datum = '2026-11-28' group by 1), forra as (select automat_kod, count(*) n from orders where datum = '2026-11-21' group by 1) select i.automat_kod, i.n, f.n from idag i left join forra f on f.automat_kod = i.automat_kod",
    "select titel, row_number() over (partition by automat_kod order by antal desc) from dag_forsaljning",
    "select extract(hour from tid) h, count(*) filter (where ar_1kr) from orders group by 1",
    "select percentile_cont(0.5) within group (order by belopp_kr) from orders",
    "select d.datum, coalesce(sum(o.belopp_kr), 0) from dagar d left join orders o on o.datum = d.datum group by d.datum",
    "select * from orders o, dagar d where o.datum = d.datum limit 10",
    "select * from lagerhandelser where datum = current_date and automat_kod = 'BL-003'",
    "select g::date from generate_series('2026-11-01'::date, '2026-11-07'::date, interval '1 day') g",
    "select round(sum(belopp_kr)::numeric, 1) from orders where titel ilike '%fusion%'",
    "select a.kod, a.awish_enhetsnummer from automater a where a.namn is not distinct from 'X'",
    "select * from (select titel, count(*) n from orders group by titel) x where x.n > 3",
    "select 'it''s -- not a comment' as t from titlar",
    "select titel from titlar where titel in (select titel from automat_innehall)",
    "with x(a, b) as (select 1, 2) select a, b from x",
    "select * from (orders o cross join titlar t) limit 1",
    "select * from ((select 1 a) x cross join titlar t)",
    "select * from orders o join (select 1 a) x on true",
    "select * from orders where belopp_kr is distinct from (select 1)",
  ])("%s", (sql) => ok(sql));

  it("tar bort kommentarer och avslutande semikolon", () => {
    expect(guardSql("select 1 -- kommentar\nfrom orders; ")).toBe("select 1  \nfrom orders");
    expect(guardSql("select /* a /* nästlad */ b */ 1 from orders")).toBe("select   1 from orders");
  });
});

describe("guardSql nekar", () => {
  it.each([
    ["select 1; delete from orders", /en sats/],
    ["select 1 from orders; select 2 from orders", /en sats/],
    ["delete from orders", /SELECT eller WITH/],
    ["insert into orders values (1)", /SELECT eller WITH/],
    ["with x as (delete from orders returning *) select * from x", /DELETE/],
    ["with x as (update orders set belopp_kr = 0 returning *) select * from x", /UPDATE/],
    ["select * into tmp from orders", /INTO/],
    ["select * from orders for update", /UPDATE|FOR/],
    ["select * from orders for share", /SHARE|FOR/],
    ["select pg_sleep(10)", /pg_sleep/],
    ["select * from pg_catalog.pg_roles", /pg_catalog/],
    ["select * from pg_roles", /pg_roles/],
    ["select * from public.orders", /public/],
    ["select * from private.client_errors", /private/],
    ["select * from auth.users", /auth/],
    ["select * from memberships", /memberships/],
    ["select set_config('role', 'postgres', true)", /set_config/],
    ["select current_setting('request.jwt.claims')", /current_setting/],
    ["select $$x$$ from orders", /Dollar/],
    ['select U&"\\0061" from orders', /prefix|Snedstreck/],
    ["select E'\\x41' from orders", /prefix|Snedstreck/],
    ["select 1 /* öppen kommentar", /Kommentaren/],
    ["select dblink('x', 'y')", /dblink/],
    ["select lo_import('/etc/passwd')", /lo_import|IMPORT/],
    ["select query_to_xml('select 1', true, true, '')", /query_to_xml/],
    ["select 'public.orders'::regclass", /regclass/],
    ["select cast('pg_authid' as regclass) from orders", /regclass/],
    ["with x as (table orders) select * from x", /TABLE/],
    ["select * from orders o join public.orders p on true", /public/],
    ["select * from orders o join assistant.orders x on true, stores s", /stores/],
    ["copy orders to stdout", /SELECT eller WITH/],
    ["select * from orders tablesample system (10)", /TABLESAMPLE/],
    ["explain select * from orders", /SELECT eller WITH/],
    // Granskning v2: ett CTE-namn, ett citerat nyckelord eller ett schema gör inte ett
    // funktionsanrop tillåtet, och första relationen i en parentes i FROM kontrolleras.
    ["with set_config as (select 1) select set_config('role', 'postgres', true)", /set_config/],
    [
      "with query_to_xml as (select 1) select query_to_xml('select 1', true, true, '')",
      /query_to_xml/,
    ],
    ["with x(a) as (select 1) select x(1) from x", /x\(\)/],
    ["select \"like\"('a', 'a') from orders", /like/],
    ['select "filter"(1) from orders', /filter/],
    ["select assistant.hemlig(1)", /hemlig/],
    ['select "assistant"."hemlig"(1)', /hemlig/],
    ["select * from (hemlig cross join orders) x", /hemlig/],
    ["select * from ((hemlig cross join orders) cross join titlar)", /hemlig/],
    ["select * from orders o, (hemlig h cross join titlar t)", /hemlig/],
    ["select * from orders o join (hemlig h cross join titlar t) on true", /hemlig/],
    ["", /tom/],
    [`select ${"1,".repeat(2500)}1`, /lång/],
  ])("%s", (sql, pattern) => denied(sql, pattern));
});
