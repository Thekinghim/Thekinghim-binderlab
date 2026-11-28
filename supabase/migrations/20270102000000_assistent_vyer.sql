-- =============================================================================
-- Assistenten v2: kurerade vyer för läs-SQL (verktyget sql_fraga).
--
-- Schemat assistant innehåller bara vyer, med svenska kolumnnamn och belopp i kronor.
-- Assistenten får ställa egna SELECT-frågor mot dem (src/server/assistant/tools/sql.ts),
-- i en READ ONLY-transaktion med tidsgräns, som den inloggade användaren.
--
-- Säkerhet:
--   * Alla vyer är security_invoker: RLS på de underliggande tabellerna gäller som den
--     inloggade (samma regler som resten av appen).
--   * Dessutom filtrerar varje vy på organisationer där användaren är ägare eller admin,
--     så att en läsare, påfyllare eller butik aldrig når kronor via vyerna, även om
--     verktyget skulle ges till fel roll.
--   * Inga kontaktuppgifter, e-postadresser eller hemligheter. Bara läsning.
--   * Schemat exponeras inte i API:t (PostgREST läser bara public); anon får ingenting.
--
-- Vinst, butikens andel och marginal räknas aldrig här: de räknas av domänen
-- (hjälpverktygen dagslage, butik_resultat, prissimulering, takt_i_automat).
-- Lokala tider räknas i organisationens tidszon (organizations.timezone).
-- =============================================================================

create schema if not exists assistant;

revoke all on schema assistant from public, anon;
grant usage on schema assistant to authenticated;

comment on schema assistant is
  'Kurerade läsvyer för assistentens SQL-verktyg. security_invoker, bara ägare och admin.';

-- -----------------------------------------------------------------------------
-- Hjälp: organisationer där den inloggade är ägare eller admin.
-- (private.orgs_with_role används redan i alla policyer.)
-- -----------------------------------------------------------------------------

-- -----------------------------------------------------------------------------
-- orders: en rad per order (testköp med, flaggade)
-- -----------------------------------------------------------------------------
create view assistant.orders with (security_invoker = true) as
select
  o.organization_id,
  o.id as order_id,
  o.business_date as datum,
  (o.ordered_at at time zone org.timezone) as tid,
  (o.ordered_at at time zone org.timezone)::time as klockslag,
  extract(hour from (o.ordered_at at time zone org.timezone))::integer as timme,
  extract(isodow from o.business_date)::integer as veckodag,
  (array['måndag', 'tisdag', 'onsdag', 'torsdag', 'fredag', 'lördag', 'söndag'])[
    extract(isodow from o.business_date)::integer
  ] as veckodag_namn,
  extract(week from o.business_date)::integer as iso_vecka,
  m.code as automat_kod,
  m.name as automat,
  pl.butik,
  pl.ort,
  coalesce(tm.name, t.name) as titel,
  coalesce(tm.series, t.series) as serie,
  coalesce(tm.own_product, t.own_product, false) as eget_pack,
  o.raw_title as awish_namn,
  round(o.amount_ore / 100.0, 2) as belopp_kr,
  round(pp.unit_cost_ore / 100.0, 2) as inkop_kr,
  round(pp.customer_price_ore / 100.0, 2) as kundpris_kr,
  (o.test_purchase_at is not null) as ar_testkop,
  (o.amount_ore = 100) as ar_1kr,
  o.payment_method as betalsatt
from public.orders o
join public.organizations org on org.id = o.organization_id
left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
left join public.titles t on t.organization_id = o.organization_id and t.id = o.title_id
left join public.titles tm on tm.organization_id = t.organization_id and tm.id = t.merged_into_id
left join lateral (
  select s.name as butik, s.city as ort
  from public.machine_placements p
  join public.stores s on s.organization_id = p.organization_id and s.id = p.store_id
  where p.organization_id = o.organization_id
    and p.machine_id = o.machine_id
    and p.valid_from <= o.business_date
    and (p.valid_to is null or p.valid_to >= o.business_date)
  order by p.valid_from desc
  limit 1
) pl on true
left join lateral (
  select x.unit_cost_ore, x.customer_price_ore
  from public.purchase_prices x
  where x.organization_id = o.organization_id
    and x.title_id = coalesce(tm.id, o.title_id)
    and x.valid_from <= o.business_date
  order by x.valid_from desc
  limit 1
) pp on true
where o.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- dag_forsaljning: per dag × automat × titel, utan testköp
-- -----------------------------------------------------------------------------
create view assistant.dag_forsaljning with (security_invoker = true) as
select
  organization_id,
  datum,
  veckodag,
  automat_kod,
  automat,
  titel,
  count(*)::integer as antal,
  sum(belopp_kr) as intakt_kr
from assistant.orders
where not ar_testkop
group by organization_id, datum, veckodag, automat_kod, automat, titel;

-- -----------------------------------------------------------------------------
-- saljpris_dag: vanligaste priset per dag × automat × titel (utan testköp och 1 kr-rader)
-- -----------------------------------------------------------------------------
create view assistant.saljpris_dag with (security_invoker = true) as
select
  organization_id,
  datum,
  automat_kod,
  titel,
  mode() within group (order by belopp_kr) as pris_kr,
  min(belopp_kr) as lagsta_kr,
  max(belopp_kr) as hogsta_kr,
  count(*)::integer as antal
from assistant.orders
where not ar_testkop and not ar_1kr
group by organization_id, datum, automat_kod, titel;

-- -----------------------------------------------------------------------------
-- automater: kod, plats, Awish-enhet och status, lagret den fylls på från, ansvarig
-- -----------------------------------------------------------------------------
create view assistant.automater with (security_invoker = true) as
select
  m.organization_id,
  m.code as kod,
  m.name as namn,
  pl.butik,
  pl.ort,
  sm.external_device_no as awish_enhetsnummer,
  sm.awish_online,
  sm.awish_status,
  (sm.awish_seen_at at time zone org.timezone) as senast_sedd,
  src.name as fylls_pa_fran,
  m.active_from as aktiv_fran,
  m.active_to as aktiv_till,
  (m.archived_at is not null) as arkiverad,
  nullif(btrim(pr.display_name), '') as ansvarig
from public.machines m
join public.organizations org on org.id = m.organization_id
left join lateral (
  select s.name as butik, s.city as ort
  from public.machine_placements p
  join public.stores s on s.organization_id = p.organization_id and s.id = p.store_id
  where p.organization_id = m.organization_id
    and p.machine_id = m.id
    and p.valid_from <= (now() at time zone org.timezone)::date
    and (p.valid_to is null or p.valid_to >= (now() at time zone org.timezone)::date)
  order by p.valid_from desc
  limit 1
) pl on true
left join lateral (
  select x.external_device_no, x.awish_online, x.awish_status, x.awish_seen_at
  from public.source_machines x
  where x.organization_id = m.organization_id and x.machine_id = m.id
  order by x.awish_seen_at desc nulls last
  limit 1
) sm on true
left join public.stock_locations loc
  on loc.organization_id = m.organization_id and loc.machine_id = m.id and loc.kind = 'machine'
left join public.stock_locations src
  on src.organization_id = loc.organization_id and src.id = loc.refill_source_id
left join public.profiles pr
  on pr.organization_id = m.organization_id and pr.user_id = m.responsible_user_id
where m.organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  and not m.is_example;

-- -----------------------------------------------------------------------------
-- automat_innehall: vad som ligger i varje automat nu
-- -----------------------------------------------------------------------------
create view assistant.automat_innehall with (security_invoker = true) as
with today as (
  select org.id as organization_id, (now() at time zone org.timezone)::date as d,
         org.timezone
  from public.organizations org
  where org.id = any (array(select private.orgs_with_role('owner', 'admin')))
),
slot as (
  select ms.organization_id, ms.machine_id, ms.title_id, ms.slots, ms.valid_from
  from public.machine_slots ms
  join today on today.organization_id = ms.organization_id
  where ms.valid_from <= today.d and (ms.valid_to is null or ms.valid_to >= today.d)
),
content as (
  select
    coalesce(s.organization_id, c.organization_id) as organization_id,
    coalesce(s.machine_id, c.machine_id) as machine_id,
    coalesce(s.title_id, c.title_id) as title_id,
    s.slots,
    s.valid_from,
    c.capacity,
    c.channels
  from slot s
  full join public.machine_slot_capacity c
    on c.organization_id = s.organization_id
   and c.machine_id = s.machine_id
   and c.title_id = s.title_id
  where coalesce(s.organization_id, c.organization_id)
        = any (array(select private.orgs_with_role('owner', 'admin')))
)
select
  x.organization_id,
  m.code as automat_kod,
  m.name as automat,
  t.name as titel,
  coalesce(cardinality(x.channels), x.slots) as fack,
  x.capacity as kapacitet,
  coalesce(sl.quantity, 0) as antal_nu,
  coalesce(first_refill.d, x.valid_from, first_event.d) as i_automaten_sedan,
  (today.d - coalesce(first_refill.d, x.valid_from, first_event.d) + 1) as dagar_i_automaten,
  (last_refill.at at time zone today.timezone) as senast_pafylld
from content x
join today on today.organization_id = x.organization_id
join public.machines m on m.organization_id = x.organization_id and m.id = x.machine_id
join public.titles t on t.organization_id = x.organization_id and t.id = x.title_id
left join public.stock_locations loc
  on loc.organization_id = x.organization_id and loc.machine_id = x.machine_id
 and loc.kind = 'machine'
left join public.stock_levels sl
  on sl.organization_id = x.organization_id and sl.location_id = loc.id
 and sl.title_id = x.title_id
left join lateral (
  select min(e.business_date) as d
  from public.stock_events e
  where e.organization_id = x.organization_id and e.location_id = loc.id
    and e.title_id = x.title_id and e.kind = 'refill'
    and (x.valid_from is null or e.business_date >= x.valid_from)
) first_refill on true
left join lateral (
  select min(e.business_date) as d
  from public.stock_events e
  where e.organization_id = x.organization_id and e.location_id = loc.id
    and e.title_id = x.title_id
) first_event on true
left join lateral (
  select max(e.occurred_at) as at
  from public.stock_events e
  where e.organization_id = x.organization_id and e.location_id = loc.id
    and e.title_id = x.title_id and e.kind = 'refill'
) last_refill on true
where m.archived_at is null and not m.is_example;

-- -----------------------------------------------------------------------------
-- lager_nu: antal per plats × titel (automater och våra lager)
-- -----------------------------------------------------------------------------
create view assistant.lager_nu with (security_invoker = true) as
select
  sl.organization_id,
  coalesce(m.name, loc.name) as plats,
  loc.kind::text as typ,
  m.code as automat_kod,
  coalesce(tm.name, t.name) as titel,
  sl.quantity as antal,
  (sl.last_counted_at at time zone org.timezone) as senast_raknad
from public.stock_levels sl
join public.organizations org on org.id = sl.organization_id
join public.stock_locations loc on loc.organization_id = sl.organization_id and loc.id = sl.location_id
left join public.machines m on m.organization_id = loc.organization_id and m.id = loc.machine_id
join public.titles t on t.organization_id = sl.organization_id and t.id = sl.title_id
left join public.titles tm on tm.organization_id = t.organization_id and tm.id = t.merged_into_id
where sl.organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  and loc.archived_at is null;

-- -----------------------------------------------------------------------------
-- lagerhandelser: påfyllningar, räkningar, justeringar, flyttar, med vem och Awish-status
-- -----------------------------------------------------------------------------
create view assistant.lagerhandelser with (security_invoker = true) as
select
  e.organization_id,
  (e.occurred_at at time zone org.timezone) as tid,
  e.business_date as datum,
  coalesce(m.name, loc.name) as plats,
  m.code as automat_kod,
  coalesce(tm.name, t.name) as titel,
  e.kind::text as typ,
  e.quantity as antal,
  nullif(btrim(pr.display_name), '') as vem,
  mem.role::text as vem_roll,
  coalesce(e.source, 'app') as kalla,
  e.note as notering,
  case
    when m.id is null or e.kind = 'sale' then null
    else coalesce(push.status, 'ingen')
  end as awish_status
from public.stock_events e
join public.organizations org on org.id = e.organization_id
join public.stock_locations loc on loc.organization_id = e.organization_id and loc.id = e.location_id
left join public.machines m on m.organization_id = loc.organization_id and m.id = loc.machine_id
join public.titles t on t.organization_id = e.organization_id and t.id = e.title_id
left join public.titles tm on tm.organization_id = t.organization_id and tm.id = t.merged_into_id
left join public.profiles pr on pr.organization_id = e.organization_id and pr.user_id = e.performed_by
left join public.memberships mem
  on mem.organization_id = e.organization_id and mem.user_id = e.performed_by
left join lateral (
  select case a.kind
      when 'awish_push' then 'skickad'
      when 'awish_push_failed' then 'misslyckad'
      when 'awish_push_retry' then 'nytt_forsok'
      when 'awish_push_cleared' then 'skickad'
      else a.kind
    end as status
  from public.automation_log a
  where a.organization_id = e.organization_id
    and a.machine_id = m.id
    and a.kind like 'awish_push%'
    and a.occurred_at >= e.occurred_at
    and a.occurred_at <= e.occurred_at + interval '30 minutes'
  order by a.occurred_at
  limit 1
) push on true
where e.organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  and e.kind <> 'sale';

-- -----------------------------------------------------------------------------
-- awish_pushar: varje försök att skicka lagret till Awish
-- -----------------------------------------------------------------------------
create view assistant.awish_pushar with (security_invoker = true) as
select
  a.organization_id,
  (a.occurred_at at time zone org.timezone) as tid,
  m.code as automat_kod,
  a.kind as typ,
  a.units as antal_pack
from public.automation_log a
join public.organizations org on org.id = a.organization_id
left join public.machines m on m.organization_id = a.organization_id and m.id = a.machine_id
where a.organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  and a.kind like 'awish_push%';

-- -----------------------------------------------------------------------------
-- priser: inköpspris och pris mot kund per titel över tid
-- -----------------------------------------------------------------------------
create view assistant.priser with (security_invoker = true) as
select
  p.organization_id,
  t.name as titel,
  p.valid_from as giltig_fran,
  (lead(p.valid_from) over (partition by p.organization_id, p.title_id order by p.valid_from)
    - 1) as giltig_till,
  round(p.unit_cost_ore / 100.0, 2) as inkop_kr,
  round(p.customer_price_ore / 100.0, 2) as kundpris_kr,
  p.note as notering
from public.purchase_prices p
join public.titles t on t.organization_id = p.organization_id and t.id = p.title_id
where p.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- butiksavtal och partneravtal: villkoren (inga kontaktuppgifter)
-- -----------------------------------------------------------------------------
create view assistant.butiksavtal with (security_invoker = true) as
select
  a.organization_id,
  s.name as butik,
  a.valid_from as giltig_fran,
  a.valid_to as giltig_till,
  case a.commission_base
    when 'profit_after_costs' then 'vinstdelning efter kostnader'
    else 'provision på netto'
  end as modell,
  round(a.commission_bp / 100.0, 2) as butikens_andel_pct,
  round(a.monthly_rent_ore / 100.0, 2) as hyra_kr_man,
  case a.loss_treatment when 'zero' then 'butiken får 0' else 'butiken bär sin andel' end
    as vid_forlust,
  a.vmb_before_split as vmb_fore_delning
from public.store_agreements a
join public.stores s on s.organization_id = a.organization_id and s.id = a.store_id
where a.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

create view assistant.partneravtal with (security_invoker = true) as
select
  p.organization_id,
  p.partner_name as partner,
  round(p.profit_share_bp / 100.0, 2) as andel_pct,
  p.reimburse_cost as ersatter_inkop,
  p.valid_from as giltig_fran,
  (p.archived_at is not null) as arkiverad
from public.partner_agreements p
where p.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- pristester
-- -----------------------------------------------------------------------------
create view assistant.pristester with (security_invoker = true) as
select
  e.organization_id,
  t.name as titel,
  e.direction as riktning,
  round(e.from_ore / 100.0, 2) as fran_kr,
  round(e.to_ore / 100.0, 2) as till_kr,
  e.started_on as startade,
  e.test_days as dagar,
  e.stopped_on as stoppade,
  (
    select string_agg(m.code || ' (' || pm.arm || ')', ', ' order by m.code)
    from public.price_experiment_machines pm
    join public.machines m on m.organization_id = pm.organization_id and m.id = pm.machine_id
    where pm.organization_id = e.organization_id and pm.experiment_id = e.id
  ) as automater
from public.price_experiments e
join public.titles t on t.organization_id = e.organization_id and t.id = e.title_id
where e.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- titlar: katalogen, med var titeln finns nu
-- -----------------------------------------------------------------------------
create view assistant.titlar with (security_invoker = true) as
select
  t.organization_id,
  t.name as titel,
  t.series as serie,
  t.own_product as eget_pack,
  (
    select string_agg(a.alias, ', ' order by a.alias)
    from public.title_aliases a
    where a.organization_id = t.organization_id and a.title_id = t.id
  ) as alias,
  (t.archived_at is not null) as arkiverad,
  coalesce((
    select sum(sl.quantity)
    from public.stock_levels sl
    join public.stock_locations loc on loc.organization_id = sl.organization_id and loc.id = sl.location_id
    where sl.organization_id = t.organization_id and sl.title_id = t.id
      and loc.kind = 'warehouse' and loc.archived_at is null
  ), 0)::integer as i_vart_lager,
  coalesce((
    select sum(sl.quantity)
    from public.stock_levels sl
    join public.stock_locations loc on loc.organization_id = sl.organization_id and loc.id = sl.location_id
    where sl.organization_id = t.organization_id and sl.title_id = t.id
      and loc.kind = 'machine' and loc.archived_at is null
  ), 0)::integer as i_automater
from public.titles t
where t.organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  and t.merged_into_id is null;

-- -----------------------------------------------------------------------------
-- medlemmar: namn och roll (inga e-postadresser eller telefonnummer)
-- -----------------------------------------------------------------------------
create view assistant.medlemmar with (security_invoker = true) as
select
  mem.organization_id,
  coalesce(nullif(btrim(pr.display_name), ''), '(namn saknas)') as namn,
  mem.role::text as roll
from public.memberships mem
left join public.profiles pr on pr.organization_id = mem.organization_id and pr.user_id = mem.user_id
where mem.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- dagar: en rad per dag från första order till i dag (även dagar utan försäljning)
-- -----------------------------------------------------------------------------
create view assistant.dagar with (security_invoker = true) as
select
  org.id as organization_id,
  d::date as datum,
  extract(isodow from d)::integer as veckodag,
  extract(week from d)::integer as iso_vecka
from public.organizations org
cross join lateral generate_series(
  coalesce(
    (select min(o.business_date) from public.orders o where o.organization_id = org.id),
    (now() at time zone org.timezone)::date
  ),
  (now() at time zone org.timezone)::date,
  interval '1 day'
) d
where org.id = any (array(select private.orgs_with_role('owner', 'admin')));

-- -----------------------------------------------------------------------------
-- Rättigheter: bara läsning för inloggade (vyerna och RLS styr vad som syns).
-- -----------------------------------------------------------------------------
revoke all on all tables in schema assistant from public, anon, authenticated, service_role;
grant select on all tables in schema assistant to authenticated;
