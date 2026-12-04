-- =============================================================================
-- TILLFÄLLIGT: Preliminärt saldo (medan Awish inte registrerar köp).
--
-- Awish slutade registrera köp 2026-12-04 (~13:50 UTC) och sedan ~17:10 UTC står även
-- fackens saldo (current_inventory) still. Köp som Awish inte känner till läggs in som order
-- i datakällan "Saknade köp (från saldot)" (provider 'awish_stock_gap') med ordernummer
-- 'nayax-bild:…', och senare från en egen Nayax-källa (provider 'nayax'). Awish-synken
-- skriver ändå en inventering (kind 'count', source 'awish') med Awish oförändrade antal, så
-- saldot i appen blir för högt med just de köpen.
--
-- public.preliminary_stock_gaps räknar de köpen per automatplats och titel, så att appen kan
-- visa "Preliminärt" saldo = saldot (stock_levels) − köpen (src/domain/preliminary-stock.ts,
-- avstängning i src/lib/preliminary-stock.ts). Ett köp räknas när:
--
-- - ordern är i 'awish_stock_gap' med ordernummer 'nayax-bild:…', eller i en källa med
--   provider 'nayax' (jämförs som text: värdet finns inte i alla databaser än),
-- - den har automat och titel, inte är testköp och inte ersatt av en riktig Awish-order,
-- - ordern är lagd från p_since (när Awish slutade registrera köp),
-- - saldot inte redan har räknat bort den: ordern saknar försäljningshändelse, eller en
--   inventering (vilken som helst) ligger efter händelsen och har skrivit över den,
-- - ingen inventering gjord i appen (kind 'count', source null, performed_by satt) ligger
--   vid eller efter ordern: den speglar verkligheten. Det gäller bara så länge Awish-synken
--   inte skrivit över den med ett annat antal (Awish stillastående antal, saldot är då åter
--   för högt med köpen). En påfyllning i appen är ett tillägg och nollställer inget.
--
-- Saknade köp som synken själv skapar ('saldo:…') räknas aldrig: Awish antal efter dem är
-- redan lägre. Bara antal, inga belopp. Ägare, admin, påfyllare och läsare (42501 annars):
-- påfyllaren får inte läsa orders, men Fyll på behöver antalet.
--
-- Ta bort funktionen (och anropet i src/server/data/core/preliminary-stock.ts) när Awish
-- registrerar köpen igen.
-- =============================================================================

create function public.preliminary_stock_gaps(p_organization_id uuid, p_since timestamptz)
returns table (location_id uuid, title_id uuid, unregistered integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or not private.has_role(p_organization_id, 'owner', 'admin', 'refiller', 'viewer') then
    raise exception using errcode = '42501', message = 'Du har inte behörighet till det här.';
  end if;
  return query
    select l.id, o.title_id, count(*)::integer
    from public.orders o
    join public.data_sources ds
      on ds.organization_id = o.organization_id and ds.id = o.data_source_id
    join public.stock_locations l
      on l.organization_id = o.organization_id and l.machine_id = o.machine_id
     and l.kind = 'machine' and l.archived_at is null
    left join public.stock_events se
      on se.organization_id = o.organization_id and se.order_id = o.id and se.kind = 'sale'
    where o.organization_id = p_organization_id
      and o.machine_id is not null
      and o.title_id is not null
      and o.test_purchase_at is null
      and o.replaced_by_order_id is null
      and o.ordered_at >= p_since
      and (
        (ds.provider = 'awish_stock_gap' and o.external_id like 'nayax-bild:%')
        or ds.provider::text = 'nayax'
      )
      -- Saldot har inte räknat bort köpet: ingen försäljningshändelse, eller en senare
      -- inventering har skrivit över den.
      and (
        se.id is null
        or exists (
          select 1 from public.stock_events c
          where c.organization_id = o.organization_id
            and c.location_id = se.location_id
            and c.title_id = se.title_id
            and c.kind = 'count'
            and (c.occurred_at, c.seq) > (se.occurred_at, se.seq)
        )
      )
      -- Ingen inventering i appen vid eller efter köpet som saldot fortfarande bygger på.
      -- En påfyllning är ett tillägg (+N), inte ett räknat antal: köpen före den saknas
      -- fortfarande. En inventering som Awish-synken skrivit över med ett annat antal
      -- (Awish stillastående antal) speglar inte längre saldot.
      and not exists (
        select 1 from public.stock_events m
        where m.organization_id = o.organization_id
          and m.location_id = l.id
          and m.title_id = o.title_id
          and m.kind = 'count'
          and m.source is null
          and m.performed_by is not null
          and m.occurred_at >= o.ordered_at
          and not exists (
            select 1 from public.stock_events a
            where a.organization_id = m.organization_id
              and a.location_id = m.location_id
              and a.title_id = m.title_id
              and a.kind = 'count'
              and a.source = 'awish'
              and (a.occurred_at, a.seq) > (m.occurred_at, m.seq)
              and a.quantity <> m.quantity
          )
      )
    group by l.id, o.title_id;
end
$$;

comment on function public.preliminary_stock_gaps(uuid, timestamptz) is
  'TILLFÄLLIGT: köp som Awish inte registrerat (Nayax) och som saldot inte räknat bort, per automatplats och titel (Preliminärt saldo). Ägare, admin, påfyllare, läsare (42501 annars).';

revoke all on function public.preliminary_stock_gaps(uuid, timestamptz) from public, anon;
grant execute on function public.preliminary_stock_gaps(uuid, timestamptz) to authenticated;
