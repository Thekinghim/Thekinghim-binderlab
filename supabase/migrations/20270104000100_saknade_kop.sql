-- =============================================================================
-- Saknade köp från saldot (Awish missar order).
--
-- Bakgrund: Awish (automatmolnet) har slutat registrera en del köp. Kortläsaren drog
-- pengarna och automaten lämnade ut packet (Awish saldo i facken sjönk), men ordern finns
-- inte i Awish orderlista. Synken (src/server/awish/stock.ts) ser då att Awish saldo är
-- lägre än vårt väntade saldo och skapar en PRELIMINÄR ORDER per saknat pack, i
-- datakällan "Saknade köp (från saldot)" (provider 'awish_stock_gap'), innan saldot
-- inventeras. Orderns försäljningshändelse (stock_events 'sale', triggern
-- t50_sale_event) förklarar minskningen, så ingen inventering eller justering behövs.
--
-- Nya kolumner på orders:
--   stock_gap_from         Bara preliminära order: tiden för automatens förra läsning från
--                          Awish. Köpet skedde mellan stock_gap_from och ordered_at (läsningen
--                          som såg minskningen). null för alla andra order.
--   replaced_by_order_id   Bara preliminära order: Awishs riktiga order som kom senare och
--                          förklarar samma köp. Sätts bara av databasen (triggern nedan).
--
-- Ersättning (t45_stock_gap_replace): när en riktig order (inte från saldot) får automat och
-- titel (ny order, eller koppling i kön) letas den äldsta preliminära ordern upp med samma
-- automat och titel, som inte är ersatt och där den riktiga orderns tid ligger i fönstret
-- [stock_gap_from − 10 min, ordered_at + 10 min]. I samma transaktion:
--   1. Den preliminära ordern får replaced_by_order_id.
--   2. Dess försäljningshändelse tas bort (det kontrollerade undantaget i
--      private.forbid_mutation): den riktiga orderns händelse är minskningen nu, så packet
--      dras en gång. Saldot blir exakt som om den riktiga ordern hade kommit i tid.
--   3. Räknas inte: test_purchase_at sätts på den preliminära ordern, samma mekanism som
--      testköp. Allt som utesluter testköp (intäkt, vinst, avräkning, bokföring, rapporter,
--      assistenten, prognos, portal_sales, close_period) utesluter den då. Etiketten i
--      appen kommer från replaced_by_order_id ("Ersatt av Awishs order"), inte "Testköp".
--      Stängd månad: är den preliminära orderns dag stängd ändras den inte (månadens
--      siffror står kvar). Då är det i stället den riktiga ordern (som är sen,
--      late_in_closed_period) som får test_purchase_at, så att köpet räknas en gång.
--
-- set_test_purchase vägrar ändra en ersatt preliminär order (den räknas redan inte).
-- Klienter kan inte skapa order i datakällan från saldot och aldrig sätta
-- replaced_by_order_id eller stock_gap_from (kontrolleras vid insert, och det finns ingen
-- kolumnrättighet för update).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Kolumner och index
-- -----------------------------------------------------------------------------
alter table public.orders add column stock_gap_from timestamptz;
alter table public.orders add column replaced_by_order_id uuid;

alter table public.orders
  add constraint orders_replaced_by_fk foreign key (organization_id, replaced_by_order_id)
    references public.orders (organization_id, id) on delete restrict,
  add constraint orders_replaced_by_not_self check (replaced_by_order_id is null or replaced_by_order_id <> id),
  add constraint orders_replaced_only_stock_gap check (replaced_by_order_id is null or stock_gap_from is not null),
  add constraint orders_stock_gap_window check (stock_gap_from is null or stock_gap_from <= ordered_at);

comment on column public.orders.stock_gap_from is
  'Preliminär order från saldot (Awish saknar ordern): förra läsningens tid. null = vanlig order.';
comment on column public.orders.replaced_by_order_id is
  'Preliminär order från saldot som ersatts av Awishs riktiga order. Sätts bara av databasen.';

-- En riktig order ersätter högst en preliminär order.
create unique index orders_replaced_by_idx on public.orders (organization_id, replaced_by_order_id)
  where replaced_by_order_id is not null;
-- Preliminära order som väntar på Awish (få rader).
create index orders_stock_gap_open_idx
  on public.orders (organization_id, machine_id, title_id, ordered_at)
  where stock_gap_from is not null and replaced_by_order_id is null;

-- En datakälla från saldot per organisation.
create unique index data_sources_one_stock_gap on public.data_sources (organization_id)
  where provider = 'awish_stock_gap';

-- -----------------------------------------------------------------------------
-- Insert: bara servern skapar order från saldot, ingen sätter replaced_by_order_id.
-- -----------------------------------------------------------------------------
create function private.orders_stock_gap_insert_guard() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_provider text;
begin
  if new.replaced_by_order_id is not null then
    raise exception using errcode = 'BL007', message = 'Ersättningen sätts bara av databasen.';
  end if;
  select ds.provider::text into v_provider
  from public.data_sources ds
  where ds.organization_id = new.organization_id and ds.id = new.data_source_id;
  if v_provider = 'awish_stock_gap' then
    -- session_user: rollen som loggade in (en klient är authenticated/anon även inuti
    -- security definer-funktioner).
    if session_user in ('anon', 'authenticated') or current_setting('role', true) in ('anon', 'authenticated') then
      raise exception using errcode = '42501', message = 'Order från saldot skapas bara av synken.';
    end if;
    if new.stock_gap_from is null or new.machine_id is null or new.title_id is null then
      raise exception using errcode = '22023',
        message = 'En order från saldot ska ha automat, titel och förra läsningens tid.';
    end if;
  elsif new.stock_gap_from is not null then
    raise exception using errcode = '22023',
      message = 'Bara order från saldot har förra läsningens tid.';
  end if;
  return new;
end
$$;

create trigger t11_stock_gap_guard before insert on public.orders
  for each row execute function private.orders_stock_gap_insert_guard();

-- -----------------------------------------------------------------------------
-- En importerad order ändras aldrig. Undantag: titeln, automaten och testköpsmarkeringen
-- (som förut) samt ersättningen av en order från saldot (bara av triggern nedan).
-- -----------------------------------------------------------------------------
create or replace function private.orders_before_update() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_changed text[] := private.changed_keys(to_jsonb(old), to_jsonb(new));
  v_system boolean := pg_trigger_depth() > 1;
begin
  if private.is_actor_anonymization(to_jsonb(old), to_jsonb(new)) then
    return new;
  end if;
  if not (v_changed <@ array['title_id', 'machine_id', 'test_purchase_at', 'replaced_by_order_id', 'updated_at']) then
    raise exception using
      errcode = 'BL007',
      message = 'En importerad order ändras inte.',
      detail = format('Ändrade kolumner: %s', array_to_string(v_changed, ', '));
  end if;
  if old.title_id is not null and new.title_id is null then
    raise exception using errcode = 'BL007', message = 'Orderns titel kan inte tas bort.';
  end if;
  if old.machine_id is not null and new.machine_id is distinct from old.machine_id then
    raise exception using errcode = 'BL007', message = 'Orderns automat kan inte ändras.';
  end if;
  if new.replaced_by_order_id is distinct from old.replaced_by_order_id then
    if not v_system or old.replaced_by_order_id is not null or old.stock_gap_from is null then
      raise exception using errcode = 'BL007', message = 'Ersättningen sätts bara av databasen.';
    end if;
  end if;
  if new.test_purchase_at is distinct from old.test_purchase_at then
    -- Stängd månad: bara databasens egen ersättning får utesluta en sen riktig order vars
    -- preliminära order (från saldot) redan räknas i den stängda månaden.
    if private.is_closed_day(new.organization_id, new.business_date)
       and not (
         v_system
         and old.test_purchase_at is null
         and new.test_purchase_at is not null
         and exists (
           select 1 from public.orders p
           where p.organization_id = new.organization_id
             and p.replaced_by_order_id = new.id
             and p.test_purchase_at is null
         )
       ) then
      raise exception using errcode = 'BL004',
        message = 'Månaden är stängd. Öppna den först för att ändra testköp.';
    end if;
    -- Tidpunkten sätts av databasen; en markerad order markeras inte om.
    if new.test_purchase_at is not null then
      new.test_purchase_at := coalesce(old.test_purchase_at, now());
    end if;
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- Append-only, med ett nytt kontrollerat undantag: försäljningshändelsen för en
-- preliminär order som ersatts av Awishs order tas bort (av ersättningstriggern).
-- Annars som i 20261102100000_foundation.sql.
-- -----------------------------------------------------------------------------
create or replace function private.forbid_mutation() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_order_title uuid;
  v_system boolean := current_user not in ('anon', 'authenticated', 'service_role')
                      and pg_trigger_depth() > 1;
begin
  if tg_op = 'DELETE' then
    if private.purge_allowed() then
      return old;
    end if;
    if v_system and tg_table_name = 'stock_events' then
      v_old := to_jsonb(old);
      if v_old ->> 'kind' = 'sale' and exists (
        select 1 from public.orders o
        where o.organization_id = (v_old ->> 'organization_id')::uuid
          and o.id = (v_old ->> 'order_id')::uuid
          and o.stock_gap_from is not null
          and o.replaced_by_order_id is not null
      ) then
        return old;
      end if;
    end if;
    raise exception using
      errcode = 'BL002',
      message = format('%s är append-only: rader kan inte raderas', tg_table_name);
  end if;

  v_old := to_jsonb(old);
  v_new := to_jsonb(new);

  -- Nästlade if-satser: is_actor_anonymization får bara utvärderas i
  -- systemkontext (klientroller har inte EXECUTE på den).
  if v_system then
    if private.is_actor_anonymization(v_old, v_new) then
      return new;
    end if;
  end if;

  if v_system
     and tg_table_name = 'stock_events'
     and v_old ->> 'kind' = 'sale'
     and private.changed_keys(v_old, v_new) = array['title_id'] then
    select o.title_id into v_order_title
    from public.orders o
    where o.organization_id = (v_old ->> 'organization_id')::uuid
      and o.id = (v_old ->> 'order_id')::uuid;
    if v_order_title is not null and v_order_title = (v_new ->> 'title_id')::uuid then
      return new;
    end if;
  end if;

  raise exception using
    errcode = 'BL002',
    message = format('%s är append-only: rader kan inte ändras', tg_table_name),
    hint = 'Rätta med en ny rad.';
end
$$;

-- -----------------------------------------------------------------------------
-- Ersättningen: en riktig order som får automat och titel ersätter den äldsta väntande
-- preliminära ordern för samma automat och titel vars fönster rymmer orderns tid.
-- -----------------------------------------------------------------------------
create function private.orders_replace_stock_gap() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_gap public.orders;
begin
  if new.stock_gap_from is not null or new.machine_id is null or new.title_id is null then
    return null;
  end if;
  -- Bara när ordern just fick automat och titel (ny order, eller kopplad i kön). En
  -- sammanslagning (titeln byts) ersätter inget.
  if tg_op = 'UPDATE' and old.machine_id is not null and old.title_id is not null then
    return null;
  end if;
  if exists (
    select 1 from public.orders p
    where p.organization_id = new.organization_id and p.replaced_by_order_id = new.id
  ) then
    return null;
  end if;

  select p.* into v_gap
  from public.orders p
  where p.organization_id = new.organization_id
    and p.stock_gap_from is not null
    and p.replaced_by_order_id is null
    and p.machine_id = new.machine_id
    and p.title_id = new.title_id
    and new.ordered_at >= p.stock_gap_from - interval '10 minutes'
    and new.ordered_at <= p.ordered_at + interval '10 minutes'
  order by p.ordered_at, p.external_id
  limit 1
  for update;
  if v_gap.id is null then
    return null;
  end if;

  if private.is_closed_day(v_gap.organization_id, v_gap.business_date) then
    -- Den stängda månaden ändras inte: den preliminära ordern räknas kvar där, och den
    -- riktiga (sena) ordern räknas inte, så att köpet räknas en gång.
    update public.orders p
    set replaced_by_order_id = new.id
    where p.organization_id = v_gap.organization_id and p.id = v_gap.id;
    -- Räknas den preliminära ordern inte (ägaren markerade den som testköp) räknas den
    -- riktiga, annars inget alls (och orders_before_update skulle neka ändringen).
    if v_gap.test_purchase_at is null then
      update public.orders o
      set test_purchase_at = now()
      where o.organization_id = new.organization_id and o.id = new.id
        and o.test_purchase_at is null;
    end if;
  else
    update public.orders p
    set replaced_by_order_id = new.id,
        test_purchase_at = coalesce(p.test_purchase_at, now())
    where p.organization_id = v_gap.organization_id and p.id = v_gap.id;
  end if;

  -- Packet dras en gång: den riktiga orderns försäljningshändelse (t50_sale_event) ersätter
  -- den preliminära orderns. Undantag: ligger en inventering mellan den riktiga orderns tid
  -- och den preliminära händelsen (Awishs ordertid före en läsning som inventerade titeln)
  -- räknar inventeringen bort den riktiga händelsen; då står den preliminära kvar, annars
  -- skulle saldot bli ett pack för högt (och nästa läsning skapa ett nytt saknat köp).
  delete from public.stock_events e
  where e.organization_id = v_gap.organization_id
    and e.order_id = v_gap.id
    and e.kind = 'sale'
    and not exists (
      select 1 from public.stock_events c
      where c.organization_id = e.organization_id
        and c.location_id = e.location_id
        and c.title_id = e.title_id
        and c.kind = 'count'
        and c.occurred_at > new.ordered_at
        and (c.occurred_at, c.seq) < (e.occurred_at, e.seq)
    );
  return null;
end
$$;

create trigger t45_stock_gap_replace after insert or update of title_id, machine_id on public.orders
  for each row execute function private.orders_replace_stock_gap();

-- -----------------------------------------------------------------------------
-- Försäljningshändelsen: ingen ny händelse för en ersatt preliminär order (t.ex. när
-- titeln slås ihop och triggern t50_sale_event körs igen). Annars som i
-- 20261102100500_stock.sql.
-- -----------------------------------------------------------------------------
create or replace function private.orders_sync_sale_event() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_event_title uuid;
  v_location uuid;
begin
  if new.machine_id is null or new.title_id is null then
    return null;
  end if;

  select e.id, e.title_id into v_event_id, v_event_title
  from public.stock_events e
  where e.organization_id = new.organization_id
    and e.order_id = new.id;

  -- En preliminär order som ersatts av Awishs order har ingen försäljningshändelse (den
  -- riktiga orderns händelse drar packet). En senare ändring av titeln (sammanslagning) får
  -- inte skapa en ny.
  if v_event_id is null and new.replaced_by_order_id is not null then
    return null;
  end if;

  if v_event_id is not null then
    if v_event_title <> new.title_id then
      update public.stock_events
      set title_id = new.title_id
      where organization_id = new.organization_id and id = v_event_id;
    end if;
    return null;
  end if;

  select l.id into v_location
  from public.stock_locations l
  where l.organization_id = new.organization_id and l.machine_id = new.machine_id;

  if v_location is null then
    insert into public.stock_locations (organization_id, kind, machine_id, name)
    select m.organization_id, 'machine', m.id, m.code || ' ' || m.name
    from public.machines m
    where m.organization_id = new.organization_id and m.id = new.machine_id
    returning id into v_location;
  end if;

  insert into public.stock_events (
    organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, order_id
  ) values (
    new.organization_id, v_location, new.title_id, 'sale', -1, new.ordered_at, null, new.id
  );
  return null;
end
$$;

-- -----------------------------------------------------------------------------
-- set_test_purchase: en ersatt order från saldot ändras inte (annars som i
-- 20261105070000_testkop.sql).
-- -----------------------------------------------------------------------------
create or replace function public.set_test_purchase(
  p_organization_id uuid,
  p_order_id uuid,
  p_test boolean
)
returns timestamptz
language plpgsql security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if not private.has_role(p_organization_id, 'owner', 'admin') then
    raise exception using errcode = '42501', message = 'Bara ägare och admin kan markera testköp.';
  end if;
  if p_order_id is null or p_test is null then
    raise exception using errcode = '22023', message = 'Ange order och om den är ett testköp.';
  end if;

  select * into v_order
  from public.orders o
  where o.organization_id = p_organization_id and o.id = p_order_id
  for update;
  if v_order.id is null then
    raise exception using errcode = '22023', message = 'Ordern finns inte.';
  end if;

  if p_test = (v_order.test_purchase_at is not null) then
    return v_order.test_purchase_at;
  end if;

  if v_order.replaced_by_order_id is not null then
    raise exception using errcode = '22023',
      message = 'Köpet från saldot är ersatt av Awishs order och räknas redan inte.';
  end if;

  update public.orders o
  set test_purchase_at = case when p_test then now() end
  where o.organization_id = p_organization_id and o.id = p_order_id
  returning o.test_purchase_at into v_order.test_purchase_at;

  return v_order.test_purchase_at;
end
$$;

revoke all on function public.set_test_purchase(uuid, uuid, boolean) from public, anon;
grant execute on function public.set_test_purchase(uuid, uuid, boolean) to authenticated;

revoke all on function private.orders_stock_gap_insert_guard() from public;
revoke all on function private.orders_replace_stock_gap() from public;

-- -----------------------------------------------------------------------------
-- Täckningen per automat (private.sales_data_until_rows) räknar bara riktiga källor: en
-- preliminär order från saldot säger inget om hur långt Awish-datat räcker. Annars som i
-- 20261111020100_granskning_dataexport.sql.
-- -----------------------------------------------------------------------------
create or replace function private.sales_data_until_rows(p_organization_id uuid, p_at timestamptz)
returns table (
  machine_id uuid,
  data_source_id uuid,
  source_name text,
  manual boolean,
  data_until timestamptz,
  synced_at timestamptz,
  last_order_at timestamptz
)
language sql stable security definer
set search_path = ''
as $$
  with src as (
    select d.id, d.name, d.provider,
           (d.provider in ('awish_csv', 'manual_csv')) as manual,
           greatest(
             d.last_synced_at,
             (select max(i.finished_at) from public.imports i
              where i.organization_id = d.organization_id and i.data_source_id = d.id
                and i.status = 'succeeded' and i.finished_at <= p_at)
           ) as synced_at,
           (select max(o.ordered_at) from public.orders o
            where o.organization_id = d.organization_id and o.data_source_id = d.id
              and o.ordered_at <= p_at and o.ordered_at > p_at - interval '70 days') as last_order_at
    from public.data_sources d
    where d.organization_id = p_organization_id and d.archived_at is null
      and d.provider <> 'awish_stock_gap'
  ),
  cov as (
    select src.*,
           case when src.manual then src.last_order_at
                else least(greatest(src.synced_at, src.last_order_at), p_at) end as until_at
    from src
  ),
  latest as (
    select distinct on (o.machine_id) o.machine_id, o.data_source_id, o.ordered_at
    from public.orders o
    where o.organization_id = p_organization_id and o.machine_id is not null
      and o.stock_gap_from is null
      and o.ordered_at <= p_at and o.ordered_at > p_at - interval '70 days'
    order by o.machine_id, o.ordered_at desc
  ),
  fallback as (
    select * from cov where cov.until_at is not null order by cov.until_at desc limit 1
  )
  select m.id,
         coalesce(c.id, f.id),
         coalesce(c.name, f.name),
         coalesce(c.manual, f.manual),
         coalesce(c.until_at, f.until_at),
         coalesce(c.synced_at, f.synced_at),
         l.ordered_at
  from public.machines m
  left join latest l on l.machine_id = m.id
  left join cov c on c.id = l.data_source_id
  left join fallback f on c.id is null
  where m.organization_id = p_organization_id and m.archived_at is null
    and ((select auth.uid()) is null
         or private.has_role(p_organization_id, 'owner', 'admin', 'viewer', 'refiller'))
$$;

-- -----------------------------------------------------------------------------
-- Assistentens vy: två nya kolumner sist (create or replace får bara lägga till sist).
--   fran_saldot      ordern skapades från saldot (Awish saknar ordern)
--   ersatt_av_awish  ordern från saldot är ersatt av Awishs order (räknas inte, och
--                    ar_testkop är då sann, så att "where not ar_testkop" utesluter den)
-- -----------------------------------------------------------------------------
create or replace view assistant.orders with (security_invoker = true) as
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
  o.payment_method as betalsatt,
  (o.stock_gap_from is not null) as fran_saldot,
  (o.replaced_by_order_id is not null) as ersatt_av_awish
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
