-- =============================================================================
-- Betalsystemets dagssummor per automat (butiksersättningen följer det som levererades).
--
-- Ett köp hos Vndy med status NEEDS_REFUND blir order för hela köpet
-- (src/server/vndy/import.ts), men bara en del av varorna kom ut: resten drogs aldrig eller
-- ska betalas tillbaka till kunden. Vndy säger inte per köp vad som levererades, men
-- försäljningsrapporten (GET /reports/sales?from&to&machineIds) ger per automat och dag det
-- som levererades (deliveredOre), skulden till kunder (owedOre) och det som drogs tillbaka
-- (voidedOre). Synken sparar dagarna här (src/server/vndy/sales-report.ts).
--
-- Butiksrapporten, den samlade rapporten och avräkningen drar per automat och dag
--   ej levererat = min(NEEDS_REFUND-ordernas belopp, max(0, räknade order − levererat))
-- från butikens underlag (src/reports/undelivered.ts). Bokföringen ändras inte.
--
-- Tabellen läses av ägare och admin (som övriga Vndy-tabeller). Rapporterna räknas också av
-- läsaren och av jobben: funktionen private.report_vndy_delivery_days ger dem bara det
-- rapporten behöver (automat, dag, belopp), inga köp eller varor.
-- =============================================================================

create table if not exists public.vndy_daily_totals (
  id uuid not null default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  source_machine_id uuid not null,
  -- Dagen i Europe/Stockholm (Vndys "period").
  day date not null,
  sales integer not null default 0 check (sales >= 0),
  delivered_ore bigint not null default 0 check (delivered_ore between 0 and 10000000000),
  owed_ore bigint not null default 0 check (owed_ore between 0 and 10000000000),
  voided_ore bigint not null default 0 check (voided_ore between 0 and 10000000000),
  synced_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (organization_id, data_source_id, source_machine_id, day),
  unique (organization_id, id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict
);

comment on table public.vndy_daily_totals is
  'Vndys försäljningsrapport per automat och dag (Europe/Stockholm): levererat, skuld till kunder och tillbakadraget, i öre. Skrivs av synken (src/server/vndy/sales-report.ts).';

create index if not exists vndy_daily_totals_day_idx
  on public.vndy_daily_totals (organization_id, day);

alter table public.vndy_daily_totals alter column organization_id set statistics 0;

drop trigger if exists t00_forbid_org_change on public.vndy_daily_totals;
create trigger t00_forbid_org_change before update on public.vndy_daily_totals
  for each row execute function private.forbid_org_change();
drop trigger if exists t20_stamp_insert on public.vndy_daily_totals;
drop trigger if exists t20_stamp_update on public.vndy_daily_totals;
create trigger t20_stamp_insert before insert on public.vndy_daily_totals
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.vndy_daily_totals
  for each row execute function private.stamp_update();

alter table public.vndy_daily_totals enable row level security;
revoke all on table public.vndy_daily_totals from anon, authenticated, service_role;
grant select on table public.vndy_daily_totals to authenticated;
grant select, insert, update on table public.vndy_daily_totals to service_role;

drop policy if exists vndy_daily_totals_select on public.vndy_daily_totals;
create policy vndy_daily_totals_select on public.vndy_daily_totals
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- Rapportens underlag per automat och dag i [p_start, p_end] (dagen = Vndys dag: köpets
-- created_at_source i Europe/Stockholm, samma dag som försäljningsrapportens "period"):
--   delivered_ore, owed_ore: dagssumman (null = inte hämtad för dagen);
--   needs_refund_ore: räknade order (inga testköp) från köp med status NEEDS_REFUND där
--     hela köpet blev order (delivered_units är null), outcome 'imported';
--   needs_refund_order_ids: de orderna (liggaren drar deras inköp och kortavgifter);
--   counted_ore: alla Vndy-order den dagen som Vndy räknar som levererade: räknade order
--     och manuellt markerade testköp (personalens köp är betalda och levererade), men inte
--     köp som återbetalats (outcome 'refunded') eller betalsättet "simulated".
-- En rad per automat och dag med en dagssumma eller med Vndy-order.
--
-- private.vndy_delivery_days_raw har ingen behörighetskontroll och kan inte anropas av
-- någon roll: bara av funktionerna nedan (rapporten och portalen), som kontrollerar.
-- -----------------------------------------------------------------------------
drop function if exists private.report_vndy_delivery_days(uuid, date, date);
drop function if exists private.vndy_delivery_days_raw(uuid, date, date);

create function private.vndy_delivery_days_raw(
  p_organization_id uuid,
  p_start date,
  p_end date
)
returns table (
  machine_id uuid,
  day date,
  delivered_ore bigint,
  owed_ore bigint,
  needs_refund_ore bigint,
  needs_refund_order_ids uuid[],
  counted_ore bigint
)
language sql stable security definer
set search_path = ''
as $$
  with totals as (
    select sm.machine_id, d.day,
           sum(d.delivered_ore)::bigint as delivered_ore,
           sum(d.owed_ore)::bigint as owed_ore
    from public.vndy_daily_totals d
    join public.source_machines sm
      on sm.organization_id = d.organization_id and sm.id = d.source_machine_id
    join public.data_sources ds
      on ds.organization_id = d.organization_id and ds.id = d.data_source_id
    where d.organization_id = p_organization_id
      and d.day between p_start and p_end
      and sm.machine_id is not null
      and ds.archived_at is null
    group by sm.machine_id, d.day
  ),
  vndy_orders as (
    select o.id, o.machine_id, o.amount_ore, o.test_purchase_at,
           (t.created_at_source at time zone 'Europe/Stockholm')::date as day,
           t.outcome, t.vndy_status, t.delivered_units, t.payment_method
    from public.orders o
    join public.vndy_order_products v
      on v.organization_id = o.organization_id and v.order_id = o.id
    join public.vndy_transactions t
      on t.organization_id = v.organization_id and t.id = v.transaction_id
    where o.organization_id = p_organization_id
      -- business_date följer completedAt (kan vara dagen efter köpet): en dags marginal.
      and o.business_date between p_start - 1 and p_end + 1
      and o.machine_id is not null
  ),
  counted as (
    select o.machine_id, o.day,
           sum(o.amount_ore) filter (
             where o.test_purchase_at is null
               and o.outcome = 'imported'
               and upper(btrim(o.vndy_status)) = 'NEEDS_REFUND'
               and o.delivered_units is null
           )::bigint as needs_refund_ore,
           array_agg(o.id order by o.id) filter (
             where o.test_purchase_at is null
               and o.outcome = 'imported'
               and upper(btrim(o.vndy_status)) = 'NEEDS_REFUND'
               and o.delivered_units is null
           ) as needs_refund_order_ids,
           sum(o.amount_ore)::bigint as counted_ore
    from vndy_orders o
    where o.day between p_start and p_end
      and (o.test_purchase_at is null
           or (o.outcome = 'imported'
               and lower(btrim(coalesce(o.payment_method, ''))) <> 'simulated'))
    group by o.machine_id, o.day
  )
  select coalesce(t.machine_id, c.machine_id),
         coalesce(t.day, c.day),
         t.delivered_ore,
         t.owed_ore,
         coalesce(c.needs_refund_ore, 0)::bigint,
         coalesce(c.needs_refund_order_ids, '{}'::uuid[]),
         coalesce(c.counted_ore, 0)::bigint
  from totals t
  full join counted c on c.machine_id = t.machine_id and c.day = t.day
  order by 1, 2;
$$;

revoke all on function private.vndy_delivery_days_raw(uuid, date, date)
  from public, anon, authenticated, service_role;

-- Behörighet som private.report_customer_refunds_due (20270118000000): en inloggad (eller
-- rollen authenticated/anon) måste vara ägare, admin eller läsare; systemet släpps igenom.
create function private.report_vndy_delivery_days(
  p_organization_id uuid,
  p_start date,
  p_end date
)
returns table (
  machine_id uuid,
  day date,
  delivered_ore bigint,
  owed_ore bigint,
  needs_refund_ore bigint,
  needs_refund_order_ids uuid[],
  counted_ore bigint
)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if ((select auth.uid()) is not null
      or session_user in ('anon', 'authenticated')
      or coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated'))
     and not private.has_role(p_organization_id, 'owner', 'admin', 'viewer') then
    raise exception using errcode = '42501', message = 'Bara ägare, admin och läsare ser order.';
  end if;
  if p_start is null or p_end is null or p_end < p_start then
    raise exception using errcode = '22023', message = 'Ogiltig period.';
  end if;

  return query
    select r.machine_id, r.day, r.delivered_ore, r.owed_ore, r.needs_refund_ore,
           r.needs_refund_order_ids, r.counted_ore
    from private.vndy_delivery_days_raw(p_organization_id, p_start, p_end) r;
end
$$;

revoke all on function private.report_vndy_delivery_days(uuid, date, date) from public, anon;
grant execute on function private.report_vndy_delivery_days(uuid, date, date)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Portalen: köp som inte levererades på butikens automater, i dagarna automaten stod i
-- butiken. Bara det portalens ersättning behöver: automat, dag, beloppet som inte
-- levererades och skulden till kunder (inga köp, order eller dagssummor). Samma regel som
-- src/reports/undelivered.ts: min(NEEDS_REFUND, max(0, räknat − levererat)); dagar utan
-- dagssumma ger inget avdrag.
-- -----------------------------------------------------------------------------
create or replace function public.portal_undelivered(p_store_id uuid, p_from date, p_to date)
returns table (
  machine_id uuid,
  day date,
  amount_ore bigint,
  owed_ore bigint
)
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_org uuid := private.portal_require_store(p_store_id);
begin
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 1100 then
    raise exception using errcode = '22023', message = 'Ange en period på högst tre år.';
  end if;
  return query
    select r.machine_id, r.day,
           case when r.delivered_ore is null then 0::bigint
                else least(r.needs_refund_ore,
                           greatest(0::bigint, r.counted_ore - r.delivered_ore))::bigint
           end,
           coalesce(r.owed_ore, 0)::bigint
    from private.vndy_delivery_days_raw(v_org, p_from, p_to) r
    where exists (
        select 1 from public.machine_placements mp
        where mp.organization_id = v_org
          and mp.machine_id = r.machine_id
          and mp.store_id = p_store_id
          and r.day >= mp.valid_from
          and (mp.valid_to is null or r.day <= mp.valid_to)
      )
      and (r.delivered_ore is not null
           and (least(r.needs_refund_ore, greatest(0::bigint, r.counted_ore - r.delivered_ore)) > 0
                or coalesce(r.owed_ore, 0) > 0))
    order by 1, 2;
end
$$;

revoke all on function public.portal_undelivered(uuid, date, date) from public, anon;
grant execute on function public.portal_undelivered(uuid, date, date) to authenticated;
