-- =============================================================================
-- BACKFILL: köpen som Awish saknar 2026-12-04 (efter 13:51Z) blir preliminära order från
-- saldot, för organisationen 1f155038-480f-46c8-ab4d-9c5b281c3854.
--
-- Awish (automatmolnet) registrerade inte 7 köp i dag. Automaterna lämnade ut packen och
-- Awish saldo sjönk, och Binderlabs Awish-synk skrev inventeringar (stock_events 'count',
-- source 'awish') som redan har sänkt saldot. Köpen saknas däremot i försäljningen. Det här
-- skriptet lägger in en preliminär order per pack i datakällan "Saknade köp (från saldot)",
-- precis som synken gör från och med 20270104000100_saknade_kop.sql:
--
--   BL-004 Mystery Pack         1  (inventeringen ca 14:05Z)
--   BL-001 Surging Sparks       1  (ca 14:20Z) och 1 (ca 15:10Z)
--   BL-001 Phantasmal Flames    1  (ca 15:10Z, dold i en påfyllning)
--   BL-002 Prismatic Evolution  1  (ca 15:35Z)
--   BL-002 Surging Sparks       2  (ca 15:35Z)
--
-- Saldot ändras INTE: orderns tid är en sekund före inventeringen, så dess
-- försäljningshändelse (−1, triggern t50_sale_event) ligger före inventeringen som redan
-- räknade bort packet. Skriptet jämför alla saldon i organisationen före och efter och
-- avbryter (rollback) om något skiljer.
--
-- Säkert att köra flera gånger: samma ordernummer (on conflict do nothing). Avbryter om en
-- rad inte hittar exakt en inventering, om ett pris saknas, om migreringen saknas eller om
-- Awish redan har kommit ikapp med en order för köpet (importerad efter inventeringen).
-- Kommer Awishs riktiga order senare ersätter den den preliminära (räknas en gång).
--
-- Kör först torrkörningen (backfill-saknade-kop-2026-12-04-dryrun.sql). Ren SQL i en
-- transaktion, för Supabase management API.
-- =============================================================================

begin;

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'orders' and column_name = 'stock_gap_from'
  ) then
    raise exception 'Migreringen 20270104000100_saknade_kop.sql är inte körd.';
  end if;
  if pg_get_functiondef('private.orders_sync_sale_event()'::regprocedure) not like '%replaced_by_order_id%' then
    raise exception 'Migreringen 20270104000200_saknade_kop_rattningar.sql är inte körd.';
  end if;
  if not exists (
    select 1 from public.organizations o
    where o.id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid and not o.is_demo
  ) then
    raise exception 'Organisationen finns inte (eller är en demo).';
  end if;
end
$$;

-- Saldot före (alla lagerplatser i organisationen).
create temporary table bf_before on commit drop as
select location_id, title_id, quantity
from public.stock_levels
where organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid;

-- Raderna att skapa.
create temporary table bf_rows on commit drop as
with
  wanted (machine_code, title_like, near_at, packs) as (
    values
      ('BL-004', '%mystery%', timestamptz '2026-12-04 14:05:00+00', 1),
      ('BL-001', '%surging sparks%', timestamptz '2026-12-04 14:20:00+00', 1),
      ('BL-001', '%surging sparks%', timestamptz '2026-12-04 15:10:00+00', 1),
      ('BL-001', '%phantasmal flames%', timestamptz '2026-12-04 15:10:00+00', 1),
      ('BL-002', '%prismatic evolution%', timestamptz '2026-12-04 15:35:00+00', 1),
      ('BL-002', '%surging sparks%', timestamptz '2026-12-04 15:35:00+00', 2)
  ),
  -- Awish-inventeringen (stock_events 'count', source 'awish') som sänkte saldot: samma
  -- automat, titelns namn, högst 3 minuter från tiden ovan, efter 13:51Z.
  hits as (
    select w.machine_code, w.title_like, w.near_at, w.packs,
           m.id as machine_id, l.id as location_id, e.title_id, t.name as title_name,
           e.occurred_at as count_at, e.quantity as count_quantity,
           count(*) over (partition by w.machine_code, w.title_like, w.near_at) as hits
    from wanted w
    join public.machines m
      on m.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid and m.code = w.machine_code
    join public.stock_locations l
      on l.organization_id = m.organization_id and l.machine_id = m.id
    join public.stock_events e
      on e.organization_id = m.organization_id and e.location_id = l.id
     and e.kind = 'count' and e.source = 'awish'
     and e.occurred_at >= timestamptz '2026-12-04 13:51:00+00'
     and e.occurred_at between w.near_at - interval '3 minutes' and w.near_at + interval '3 minutes'
    join public.titles t
      on t.organization_id = m.organization_id and t.id = e.title_id and t.name ilike w.title_like
  ),
  priced as (
    select h.*,
           coalesce(
             (select sp.price_ore from public.machine_sale_prices sp
               where sp.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
                 and sp.machine_id = h.machine_id and sp.title_id = h.title_id),
             -- Titelns pris i en annan automat (samma pris i alla automater i dag).
             (select max(sp.price_ore) from public.machine_sale_prices sp
               where sp.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
                 and sp.title_id = h.title_id),
             (select mode() within group (order by o.amount_ore) from public.orders o
               where o.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
                 and o.machine_id = h.machine_id and o.title_id = h.title_id
                 and o.test_purchase_at is null and o.stock_gap_from is null
                 and o.amount_ore > 100
                 and o.ordered_at > h.count_at - interval '60 days')
           ) as price_ore
    from hits h
  ),
  -- En order per pack. Tiden är en sekund före inventeringen: försäljningshändelsen hamnar
  -- före inventeringen, som redan har sänkt saldot, så saldot ändras inte.
  expanded as (
    select p.*, i.idx,
           p.count_at - interval '1 second' as ordered_at,
           greatest(p.count_at - interval '30 minutes', timestamptz '2026-12-04 13:51:00+00')
             as stock_gap_from,
           'saldo:' || p.location_id::text || ':' || p.title_id::text || ':'
             || to_char((p.count_at - interval '1 second') at time zone 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
             || ':' || i.idx::text as external_id
    from priced p
    cross join lateral generate_series(0, p.packs - 1) as i(idx)
  )
select * from expanded;

do $$
declare
  v_bad text;
begin
  select string_agg(w.machine_code || ' ' || w.title_like || ' ' || w.near_at::text, '; ')
    into v_bad
  from (values
      ('BL-004', '%mystery%', timestamptz '2026-12-04 14:05:00+00'),
      ('BL-001', '%surging sparks%', timestamptz '2026-12-04 14:20:00+00'),
      ('BL-001', '%surging sparks%', timestamptz '2026-12-04 15:10:00+00'),
      ('BL-001', '%phantasmal flames%', timestamptz '2026-12-04 15:10:00+00'),
      ('BL-002', '%prismatic evolution%', timestamptz '2026-12-04 15:35:00+00'),
      ('BL-002', '%surging sparks%', timestamptz '2026-12-04 15:35:00+00')
    ) as w(machine_code, title_like, near_at)
  where (select count(distinct (r.location_id, r.title_id, r.count_at)) from bf_rows r
         where r.machine_code = w.machine_code and r.title_like = w.title_like
           and r.near_at = w.near_at) <> 1;
  if v_bad is not null then
    raise exception 'Hittar inte exakt en Awish-inventering för: %', v_bad;
  end if;
  if (select count(*) from bf_rows) <> 7 then
    raise exception 'Väntade 7 order, fick %.', (select count(*) from bf_rows);
  end if;
  -- Awish har kommit ikapp: en order för samma automat och titel, köpt före inventeringen och importerad
  -- minst 5 min efter den, förklarar redan köpet. Då ska raden inte skapas (köpet räknas annars
  -- två gånger); granska med torrkörningen (kolumnen sen_awish_order).
  select string_agg(r.machine_code || ' ' || r.title_name || ' ' || r.count_at::text, '; ')
    into v_bad
  from bf_rows r
  where not exists (
          select 1 from public.orders g
          join public.data_sources gs on gs.organization_id = g.organization_id and gs.id = g.data_source_id
          where g.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
            and gs.provider = 'awish_stock_gap' and g.external_id = r.external_id
        )
    and (select count(*) from public.orders o
             join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
             where o.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
               and ds.provider <> 'awish_stock_gap'
               and o.machine_id = r.machine_id and o.title_id = r.title_id
               and o.ordered_at between r.stock_gap_from - interval '10 minutes' and r.count_at
               and o.created_at > r.count_at + interval '5 minutes') > 0;
  if v_bad is not null then
    raise exception 'Awish har kommit ikapp (order importerad efter inventeringen) för: %', v_bad;
  end if;
  if exists (select 1 from bf_rows where price_ore is null or price_ore <= 0) then
    raise exception 'Priset i automaten saknas för: %',
      (select string_agg(machine_code || ' ' || title_name, ', ') from bf_rows
       where price_ore is null or price_ore <= 0);
  end if;
end
$$;

-- Datakällan "Saknade köp (från saldot)" (samma som synken skapar första gången).
insert into public.data_sources (organization_id, provider, name, source_timezone)
select o.id, 'awish_stock_gap', 'Saknade köp (från saldot)', o.timezone
from public.organizations o
where o.id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
  and not exists (
    select 1 from public.data_sources ds
    where ds.organization_id = o.id and ds.provider = 'awish_stock_gap'
  )
on conflict do nothing;

insert into public.orders
  (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at, amount_ore,
   payment_method, machine_id, source_hash, stock_gap_from)
select '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid, ds.id, r.external_id, r.title_name,
       r.title_id, r.ordered_at, r.price_ore, 'Card', r.machine_id, md5(r.external_id),
       r.stock_gap_from
from bf_rows r
join public.data_sources ds
  on ds.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
 and ds.provider = 'awish_stock_gap'
order by r.ordered_at, r.external_id
on conflict (organization_id, data_source_id, external_id) do nothing;

-- Saldot efter ska vara exakt som före.
do $$
declare
  v_diff integer;
begin
  select count(*) into v_diff
  from bf_before b
  full join (
    select location_id, title_id, quantity from public.stock_levels
    where organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
  ) a on a.location_id = b.location_id and a.title_id = b.title_id
  where a.quantity is distinct from b.quantity;
  if v_diff > 0 then
    raise exception 'Saldot ändrades på % rader. Inget sparas.', v_diff;
  end if;
end
$$;

-- Resultatet: de preliminära orderna för de 7 packen.
select r.machine_code as automat, r.title_name as titel, o.ordered_at as order_tid,
       o.amount_ore as pris_ore, o.external_id as ordernummer,
       (o.replaced_by_order_id is not null) as ersatt
from bf_rows r
join public.orders o
  on o.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid and o.external_id = r.external_id
order by o.ordered_at, o.external_id;

commit;
