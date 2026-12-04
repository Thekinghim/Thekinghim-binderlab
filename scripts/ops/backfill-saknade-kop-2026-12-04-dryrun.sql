-- =============================================================================
-- TORRKÖRNING (bara SELECT, ändrar inget): vad backfill-saknade-kop-2026-12-04.sql skulle
-- skapa för organisationen 1f155038-480f-46c8-ab4d-9c5b281c3854.
--
-- En rad per preliminär order (7 pack): automat, titel, Awish-inventeringen som sänkte
-- saldot (tid och antal), orderns tid och pris, ordernumret och om ordern redan finns.
-- Kontrollera: 7 rader, träffar = 1 på varje rad, pris satt, summan 1 068 kr (sista raden).
-- Kör via Supabase management API (SQL). Kräver migreringarna 20270104000000, 20270104000100 och 20270104000200.
-- =============================================================================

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
  ),
  listed as (
    select e.machine_code as automat, e.title_name as titel, e.count_at as inventering_tid,
           e.count_quantity as inventerat_antal, e.hits as traffar, e.ordered_at as order_tid,
           e.stock_gap_from as fonster_fran, e.price_ore as pris_ore, e.external_id as ordernummer,
           exists (
             select 1 from public.orders o
             join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
             where o.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
               and ds.provider = 'awish_stock_gap' and o.external_id = e.external_id
           ) as finns_redan,
           -- Awishs order för samma automat och titel, köpt före inventeringen men importerad efter
           -- den (Awish har kommit ikapp): ska vara 0, annars räknas köpet två gånger.
           (select count(*) from public.orders o
             join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
             where o.organization_id = '1f155038-480f-46c8-ab4d-9c5b281c3854'::uuid
               and ds.provider <> 'awish_stock_gap'
               and o.machine_id = e.machine_id and o.title_id = e.title_id
               and o.ordered_at between e.stock_gap_from - interval '10 minutes' and e.count_at
               and o.created_at > e.count_at + interval '5 minutes') as sen_awish_order
    from expanded e
  )
select automat, titel, inventering_tid, inventerat_antal, traffar, order_tid, fonster_fran,
       pris_ore, ordernummer, finns_redan, sen_awish_order
from listed
union all
select 'SUMMA', count(*)::text || ' order (' || count(*) filter (where not finns_redan)::text || ' nya)',
       null, null, null, null, null, sum(pris_ore), null, null, sum(sen_awish_order)
from listed
order by order_tid nulls last, automat, titel, ordernummer;
