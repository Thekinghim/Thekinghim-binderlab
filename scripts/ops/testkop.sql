-- Körs av .github/workflows/testkop.yml. Skriver bara ut antal: loggen är öppen.
begin;
create temp table hit on commit drop as
select o.id, o.amount_ore, o.ordered_at, o.created_at, o.business_date, o.machine_id, o.title_id,
       d.provider::text as provider,
       (select min(a.occurred_at) from public.audit_log a
         where a.organization_id = o.organization_id and a.table_name = 'machines'
           and a.row_id = o.machine_id and (a.after ->> 'is_test') = 'true'
           and coalesce(a.before ->> 'is_test', 'false') = 'false') as test_since
from public.orders o
left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
left join public.titles t on t.organization_id = o.organization_id and t.id = o.title_id
left join public.data_sources d on d.organization_id = o.organization_id and d.id = o.data_source_id
where o.organization_id = :'org'::uuid
  and o.business_date between (now() at time zone 'Europe/Stockholm')::date - :'from_ago'::int
                          and (now() at time zone 'Europe/Stockholm')::date - :'to_ago'::int
  and o.test_purchase_at is null and o.replaced_by_order_id is null
  and case when :'what' = 'testmaskin' then coalesce(m.is_test, false)
           else lower(btrim(coalesce(t.name, o.raw_title))) = 'goods' end;

select count(*) as antal,
       count(*) filter (where amount_ore = 0) as gratis,
       count(*) filter (where amount_ore between 1 and 500) as hogst_5_kr,
       count(*) filter (where amount_ore > 500) as over_5_kr,
       count(*) filter (where machine_id is null) as utan_automat,
       count(*) filter (where title_id is null) as utan_titel,
       count(distinct business_date) as olika_dagar,
       count(*) filter (where test_since is not null) as testdatum_kant,
       count(*) filter (where ordered_at < test_since) as fore_testmaskin,
       count(*) filter (where ordered_at >= test_since) as efter_testmaskin,
       count(*) filter (where private.is_closed_day(:'org'::uuid, business_date)) as stangd_manad
from hit;
select provider as kalla, count(*) as antal from hit group by 1 order by 1;

select :'mode' = 'spara' as spara \gset
\if :spara
  select (count(*) = :'expected'::int and count(*) > 0
          and not bool_or(private.is_closed_day(:'org'::uuid, business_date))) as ok from hit \gset
  \if :ok
    update public.orders o set test_purchase_at = now()
      from hit where o.organization_id = :'org'::uuid and o.id = hit.id;
    select count(*) as markerade from public.orders o join hit on hit.id = o.id
     where o.test_purchase_at is not null;
    commit;
  \else
    do $$ begin raise exception 'Antalet stämmer inte eller månaden är stängd: inget ändrat.'; end $$;
  \endif
\else
  rollback;
\endif
