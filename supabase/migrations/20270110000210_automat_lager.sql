-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 2: lagret.
--
-- * stock_events.source 'kiosk': automatens egna antal (inventering per titel = summan av
--   titelns fack), svinn från automaten, och uttaget ur vårt lager när någon fyller på i
--   automatens servicemeny (adjustment < 0, noteringen "Automat-påfyllning <kod> …"). Ingen
--   'refill' med en källa: register_refill läser refill utan källa som påfyllningar i appen.
--   Den nya kontrollen lades till NOT VALID i 20270110000200 (egen transaktion, låset släpps
--   direkt). Här valideras den (SHARE UPDATE EXCLUSIVE: skrivningar fortsätter under
--   genomgången) och allra sist tas den gamla bort (ACCESS EXCLUSIVE, utan genomgång, hålls
--   bara till commit). Den nya regeln är bara vidare, så valideringen kan inte misslyckas.
-- * register_refill: samma kvittning som för Awish, nu också mot automatens egna uttag, så att
--   en påfyllning som registreras i appen inom 30 minuter före till två timmar efter att
--   automaten visade den inte drar packen ur lagret två gånger. Kopia av
--   20261228000200_butikspafyllare_last.sql, i övrigt oförändrad.
-- * kiosk_events.stock_title_id/app_refill_netted: en påfyllning i automaten som kvittades mot
--   en påfyllning i appen (inget uttag skrevs) sparar kvittningen, så att samma påfyllning i
--   appen bara kvittas en gång.
-- * kiosk_price_acks: prisvaktens "OK, avsiktligt" per fack i en automat med Egen app
--   (som vndy_price_acks). Har priser: bara ägare och admin.
-- =============================================================================

set lock_timeout = '5s';

alter table public.stock_events validate constraint stock_events_source_check_v2;

comment on column public.stock_events.source is
  'Inventeringens källa: null = registrerad i Binderlab, ''awish'' = Awish-synken (count, eller adjustment = Awish-påfyllning ur vårt lager), ''vndy'' = Vndys fack (count, eller adjustment = Vndy-påfyllning ur vårt lager), ''kiosk'' = Egen app i automaten (count, waste, eller adjustment = Automat-påfyllning ur vårt lager).';

-- -----------------------------------------------------------------------------
-- register_refill: kvittar också automatens egna uttag (source 'kiosk').
-- -----------------------------------------------------------------------------
create or replace function public.register_refill(
  p_organization_id uuid,
  p_machine_id uuid,
  p_title_id uuid,
  p_quantity integer,
  p_from_warehouse boolean default true,
  p_occurred_at timestamptz default null,
  p_note text default null,
  p_from_location uuid default null
)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_machine public.machines;
  v_title public.titles;
  v_location uuid;
  v_source uuid;
  v_source_name text;
  v_available integer;
  v_at timestamptz := coalesce(p_occurred_at, now());
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_event uuid;
  v_prefix text;
  v_kprefix text;
  v_d_at timestamptz[] := '{}';
  v_d_left integer[] := '{}';
  v_d_loc uuid[] := '{}';
  v_need integer;
  v_take integer;
  v_from_source integer := 0;
  v_return_loc uuid[] := '{}';
  v_return_qty integer[] := '{}';
  v_i integer;
  v_j integer;
  v_found boolean;
  r record;
  v_staff boolean := false;
  v_withdraw integer;
begin
  if v_uid is null
     or not (private.has_role(p_organization_id, 'owner', 'admin', 'refiller')
             or private.staff_can_fill(p_organization_id, p_machine_id)) then
    raise exception using errcode = '42501',
      message = 'Bara ägare, admin och påfyllare kan registrera påfyllningar.';
  end if;
  -- Butikspåfyllaren väljer aldrig lager: packen tas ur automatens "Fylls på från" om det
  -- är ett annat lager än standardlagret (butikens lager), annars spåras de inte.
  if not private.has_role(p_organization_id, 'owner', 'admin', 'refiller') then
    v_staff := true;
    p_from_location := null;
    p_from_warehouse := private.staff_refill_source(p_organization_id, p_machine_id) is not null;
    -- Tid och notering väljs aldrig av telefonen: nu, och ingen egen text.
    v_at := now();
    v_note := null;
    if p_quantity is null or p_quantity < 1 or p_quantity > 500 then
      raise exception using errcode = '22023', message = 'Ange antal pack, minst 1 och högst 500.';
    end if;
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 10000 then
    raise exception using errcode = '22023', message = 'Ange antal pack, minst 1 och högst 10 000.';
  end if;
  if v_at > now() + interval '5 minutes' then
    raise exception using errcode = '22023', message = 'Tiden för påfyllningen ligger i framtiden.';
  end if;
  if v_at < now() - interval '14 days' then
    raise exception using errcode = '22023',
      message = 'En påfyllning kan registreras högst 14 dagar i efterhand.';
  end if;
  if v_note is not null and char_length(v_note) > 500 then
    raise exception using errcode = '22023', message = 'Noteringen får vara högst 500 tecken.';
  end if;

  select * into v_machine from public.machines m
  where m.organization_id = p_organization_id and m.id = p_machine_id;
  if v_machine.id is null or v_machine.archived_at is not null then
    raise exception using errcode = '22023', message = 'Automaten finns inte i organisationen.';
  end if;

  select * into v_title from public.titles t
  where t.organization_id = p_organization_id and t.id = p_title_id;
  if v_title.id is null or v_title.merged_into_id is not null then
    raise exception using errcode = '22023', message = 'Titeln finns inte i organisationen.';
  end if;

  select l.id into v_location from public.stock_locations l
  where l.organization_id = p_organization_id and l.kind = 'machine' and l.machine_id = p_machine_id
  order by l.archived_at nulls first
  limit 1
  for update;
  if v_location is null then
    insert into public.stock_locations (organization_id, kind, machine_id, name)
    values (p_organization_id, 'machine', p_machine_id,
            v_machine.code || ' ' || v_machine.name)
    returning id into v_location;
  end if;

  -- Lagret packen tas från: valt lager, annars automatens "Fylls på från", annars standard.
  if p_from_location is not null and coalesce(p_from_warehouse, true) then
    v_source := (private.active_warehouse(p_organization_id, p_from_location)).id;
  else
    v_source := private.refill_source_for(p_organization_id, p_machine_id);
  end if;
  if p_from_warehouse and v_source is null then
    raise exception using errcode = '22023', message = 'Organisationen har inget eget lager.';
  end if;
  select l.name into v_source_name from public.stock_locations l
  where l.organization_id = p_organization_id and l.id = v_source;

  -- Ett lås för titelns alla egna lager (samma som flytt och Awish-synken).
  perform private.lock_own_stock(p_organization_id, p_title_id);

  -- Awish-uttag för automaten och titeln (ur vilket eget lager som helst) som
  -- påfyllningar i appen ännu inte använt.
  v_prefix := 'Awish-påfyllning ' || v_machine.code;
  -- Egen app (Binderlab Automat): samma uttag när automaten själv visar påfyllningen.
  v_kprefix := 'Automat-påfyllning ' || v_machine.code;
  for r in
    select e.seq, e.occurred_at, -e.quantity as qty, true as awish, e.location_id as loc
    from public.stock_events e
    join public.stock_locations w on w.organization_id = e.organization_id and w.id = e.location_id
    where e.organization_id = p_organization_id
      and w.kind = 'warehouse'
      -- Ett borttaget lager kan inte få tillbaka ett uttag (och var tomt när det togs bort).
      and w.archived_at is null
      and e.title_id = p_title_id
      and e.kind = 'adjustment'
      and e.quantity < 0
      and ((e.source = 'awish'
            and (e.note = v_prefix or left(e.note, char_length(v_prefix) + 1) = v_prefix || ' '))
           or (e.source = 'kiosk'
               and (e.note = v_kprefix
                    or left(e.note, char_length(v_kprefix) + 1) = v_kprefix || ' ')))
      and e.created_at >= now() - interval '1 day'
    union all
    select e.seq, e.occurred_at, e.quantity as qty, false as awish, null::uuid as loc
    from public.stock_events e
    where e.organization_id = p_organization_id
      and e.location_id = v_location
      and e.title_id = p_title_id
      and e.kind = 'refill'
      and e.source is null
      and e.created_at >= now() - interval '1 day'
    order by 1
  loop
    if r.awish then
      v_d_at := v_d_at || r.occurred_at;
      v_d_left := v_d_left || r.qty;
      v_d_loc := v_d_loc || r.loc;
    else
      v_need := r.qty;
      for v_i in 1 .. coalesce(array_length(v_d_at, 1), 0) loop
        exit when v_need = 0;
        if v_d_left[v_i] > 0
           and v_d_at[v_i] between r.occurred_at - interval '30 minutes'
                               and r.occurred_at + interval '2 hours' then
          v_take := least(v_need, v_d_left[v_i]);
          v_d_left[v_i] := v_d_left[v_i] - v_take;
          v_need := v_need - v_take;
        end if;
      end loop;
    end if;
  end loop;

  -- Awish-uttag som täcker den här påfyllningen: ur källagret räknas de av, ur andra lager
  -- (eller om packen inte kom från vårt lager) läggs de tillbaka.
  v_need := p_quantity;
  for v_i in 1 .. coalesce(array_length(v_d_at, 1), 0) loop
    exit when v_need = 0;
    if v_d_left[v_i] > 0
       and v_d_at[v_i] between v_at - interval '30 minutes' and v_at + interval '2 hours' then
      v_take := least(v_need, v_d_left[v_i]);
      v_need := v_need - v_take;
      if p_from_warehouse and v_d_loc[v_i] = v_source then
        v_from_source := v_from_source + v_take;
      else
        v_found := false;
        for v_j in 1 .. coalesce(array_length(v_return_loc, 1), 0) loop
          if v_return_loc[v_j] = v_d_loc[v_i] then
            v_return_qty[v_j] := v_return_qty[v_j] + v_take;
            v_found := true;
          end if;
        end loop;
        if not v_found then
          v_return_loc := v_return_loc || v_d_loc[v_i];
          v_return_qty := v_return_qty || v_take;
        end if;
      end if;
    end if;
  end loop;

  v_withdraw := case when p_from_warehouse then greatest(p_quantity - v_from_source, 0) else 0 end;
  if v_withdraw > 0 then
    v_available := private.location_level(p_organization_id, v_source, p_title_id);
    if v_staff and v_available < v_withdraw then
      -- Butikspåfyllaren får bara fylla på med de pack som butiken har fått (ägarens
      -- beslut 24 nov. 2026): fler än butikens lager stoppas.
      raise exception using errcode = '22023',
        message = format('Du har bara %s pack av %s att fylla på med.', greatest(v_available, 0), v_title.name);
    elsif v_available < v_withdraw then
      raise exception using errcode = '22023',
        message = format('%s har bara %s pack av %s.', v_source_name, v_available, v_title.name);
    end if;
  end if;

  insert into public.stock_events (
    organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, note
  )
  values (
    p_organization_id, v_location, p_title_id, 'refill', p_quantity, v_at, v_uid,
    coalesce(v_note, 'Påfyllning')
  )
  returning id into v_event;

  if v_withdraw > 0 then
    insert into public.stock_events (
      organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, note
    )
    values (
      p_organization_id, v_source, p_title_id, 'adjustment', -v_withdraw, v_at,
      v_uid, 'Uttag till påfyllning av ' || v_machine.code
    );
  end if;
  for v_j in 1 .. coalesce(array_length(v_return_loc, 1), 0) loop
    insert into public.stock_events (
      organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, note
    )
    values (
      p_organization_id, v_return_loc[v_j], p_title_id, 'adjustment', v_return_qty[v_j], v_at,
      v_uid, 'Återfört Awish-uttag ' || v_machine.code
    );
  end loop;

  return v_event;
end
$$;

-- -----------------------------------------------------------------------------
-- Prisvakten: "OK, avsiktligt" per fack (har priser: bara ägare och admin).
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_price_acks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_code text not null check (slot_code ~ '^[A-Z][0-9]{1,2}$'),
  title_id uuid not null,
  price_ore bigint not null check (price_ore between 0 and 9999900),
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, slot_code),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, title_id) references public.titles (organization_id, id)
    on delete restrict
);

comment on table public.kiosk_price_acks is
  'Prisvakten för Egen app: "OK, avsiktligt" per fack. Larmar inte så länge facket har samma titel och samma pris.';

drop trigger if exists t00_forbid_org_change on public.kiosk_price_acks;
create trigger t00_forbid_org_change before update on public.kiosk_price_acks
  for each row execute function private.forbid_org_change();
drop trigger if exists t20_stamp_insert on public.kiosk_price_acks;
create trigger t20_stamp_insert before insert on public.kiosk_price_acks
  for each row execute function private.stamp_insert();
drop trigger if exists t20_stamp_update on public.kiosk_price_acks;
create trigger t20_stamp_update before update on public.kiosk_price_acks
  for each row execute function private.stamp_update();
drop trigger if exists t90_audit on public.kiosk_price_acks;
create trigger t90_audit after insert or update or delete on public.kiosk_price_acks
  for each row execute function private.audit();

alter table public.kiosk_price_acks alter column organization_id set statistics 0;
alter table public.kiosk_price_acks enable row level security;
revoke all on table public.kiosk_price_acks from anon, authenticated, service_role;
grant select, insert on table public.kiosk_price_acks to authenticated;
grant update (title_id, price_ore, note) on table public.kiosk_price_acks to authenticated;
grant select, insert, update on table public.kiosk_price_acks to service_role;

drop policy if exists kiosk_price_acks_select on public.kiosk_price_acks;
create policy kiosk_price_acks_select on public.kiosk_price_acks for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_price_acks_insert on public.kiosk_price_acks;
create policy kiosk_price_acks_insert on public.kiosk_price_acks for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_price_acks_update on public.kiosk_price_acks;
create policy kiosk_price_acks_update on public.kiosk_price_acks for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

reset lock_timeout;

-- -----------------------------------------------------------------------------
-- kiosk_events: påfyllningar i automaten som kvittades mot en påfyllning i appen.
-- En sådan påfyllning skriver inget uttag ur lagret, så kvittningen sparas här (titeln och
-- antalet). Annars skulle samma påfyllning i appen kunna kvittas en gång till mot nästa
-- påfyllning i automaten (src/server/kiosk/stock.ts).
-- -----------------------------------------------------------------------------
alter table public.kiosk_events add column if not exists stock_title_id uuid;
alter table public.kiosk_events add column if not exists app_refill_netted integer not null default 0;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.kiosk_events'::regclass and conname = 'kiosk_events_app_refill_netted_check'
  ) then
    alter table public.kiosk_events
      add constraint kiosk_events_app_refill_netted_check
        check (app_refill_netted between 0 and 999 and (app_refill_netted = 0 or stock_title_id is not null));
  end if;
end
$$;

create index if not exists kiosk_events_refill_netted_idx
  on public.kiosk_events (organization_id, machine_id, stock_title_id, occurred_at)
  where app_refill_netted > 0;

drop trigger if exists t10_append_only on public.kiosk_events;
create trigger t10_append_only before update on public.kiosk_events
  for each row execute function private.kiosk_append_only_guard(
    'projected_at', 'projection_error', 'projection_attempts', 'stock_title_id', 'app_refill_netted');

-- -----------------------------------------------------------------------------
-- Sist: den gamla kontrollen bort (kort ACCESS EXCLUSIVE, ingen genomgång av tabellen).
-- -----------------------------------------------------------------------------
alter table public.stock_events drop constraint if exists stock_events_source_check;
