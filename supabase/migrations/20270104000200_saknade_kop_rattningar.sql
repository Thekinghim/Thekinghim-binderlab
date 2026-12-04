-- =============================================================================
-- Saknade köp från saldot: rättningar till 20270104000100_saknade_kop.sql.
--
-- 20270104000100 kan redan vara körd (den finns på main), så rättningarna ligger här i en
-- egen migrering (en ändrad migrering körs inte om). Bara create or replace av funktioner.
--
-- 1. private.orders_replace_stock_gap (t45_stock_gap_replace):
--    - Stängd månad: den sena riktiga ordern markeras som testköp bara när den preliminära
--      ordern räknas (inte redan är testköp). Annars nekade orders_before_update ändringen
--      (BL004) och hela orderimporten stannade, varje körning.
--    - Den preliminära orderns försäljningshändelse står kvar när en inventering ligger
--      mellan den riktiga orderns tid och händelsen (inventeringen har redan räknat bort den
--      riktiga orderns händelse); annars blev saldot ett pack för högt.
-- 2. private.orders_sync_sale_event (t50_sale_event): ingen ny försäljningshändelse för en
--    ersatt preliminär order (t.ex. när titeln slås ihop), annars som i
--    20261102100500_stock.sql.
-- =============================================================================

create or replace function private.orders_replace_stock_gap() returns trigger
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
