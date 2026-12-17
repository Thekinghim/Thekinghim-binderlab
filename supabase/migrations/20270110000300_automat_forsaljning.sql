-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 3: försäljningen från automaten och "Att granska".
--
-- Från kiosk_devices.orders_from (ägaren trycker "Börja läsa försäljning från automaten" under
-- Styrning) blir automatens köp order i datakällan "Egen app" (src/server/kiosk/orders.ts).
-- Tidigare köp blir aldrig order: Nayax räknade dem. Nayax-köp i automaten från samma tid
-- (orders_from … orders_until) blir inte order (src/server/nayax/reconcile.ts, status 'kiosk'),
-- och preliminärt saldo räknar dem inte, så att inget köp räknas två gånger eller tappas.
--
-- Den här migreringen:
--
-- * public.kiosk_vend_attempts: ett köp per (enhet, köpets id i automaten) med utfallet, varorna,
--   beloppen och granskningen. Testköp (simulatorn, TEST_*) sparas men blir aldrig order.
--   Bara servern skriver; beslutet ändras aldrig när det väl är fattat (BL147).
-- * public.kiosk_order_slots: vilket fack och vilken vara i köpet varje order kom från.
-- * private.orders_stock_gap_insert_guard: order från automaten skapas bara av servern och har
--   automat och källautomat (samma kropp som 20270105005100_vndy.sql plus grenen 'kiosk').
-- * nayax_transactions.status 'kiosk' (Nayax-köpet låg i automatens försäljningsfönster): den nya
--   kontrollen läggs till NOT VALID i 20270110000290_automat_nayax_kontroll.sql och valideras i
--   20270110000310_automat_nayax_validera.sql (ingen genomgång av tabellen under ACCESS EXCLUSIVE).
-- * kiosk_devices.orders_until: fönstret slutar vid det sista köpet som servern räknade in från
--   enheten när den spärrades, inte vid spärren (köp som enheten aldrig hann skicka blir Nayax-order).
-- * public.preliminary_stock_gaps: samma kropp som 20270104000500_preliminart_saldo.sql plus
--   fönstret ovan.
-- * public.kiosk_start_orders: ägare och admin sätter orders_from (en gång, aldrig i demo).
--
-- RLS: ägare, admin och läsare läser köpen (de har kronor). Påfyllare och butiker ser inget.
--
-- Får köras om (if not exists, create or replace, drop … if exists).
-- =============================================================================

set lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- Köpen från automaten
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_vend_attempts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  device_id uuid not null,
  -- Köpets id i automaten (OrderEntry.id) och referensen som kunden ser (6 tecken).
  order_ref text not null check (char_length(order_ref) between 1 and 80),
  reference text not null check (char_length(reference) between 1 and 12),
  started_at timestamptz not null,
  finished_at timestamptz not null,
  result text not null check (result in ('OK', 'FAILED', 'CANCELLED', 'TEST_OK', 'TEST_FAILED',
                                         'VOIDED', 'NEEDS_REVIEW', 'REFUND_APPROVED', 'NO_REFUND')),
  mode text not null check (mode in ('SIMULATOR', 'REAL')),
  -- Testköp blir aldrig order (simulatorns lager är inte riktigt).
  is_test boolean generated always as (mode = 'SIMULATOR' or result in ('TEST_OK', 'TEST_FAILED')) stored,
  paid_ore bigint check (paid_ore is null or paid_ore between 0 and 100000000),
  delivered_ore bigint check (delivered_ore is null or delivered_ore between 0 and 100000000),
  refund_ore bigint check (refund_ore is null or refund_ore between 0 and 100000000),
  -- [{code, name, priceOre, result}] (en rad per pack i köpet).
  items jsonb not null default '[]'::jsonb
    check (jsonb_typeof(items) = 'array' and pg_column_size(items) <= 20000),
  fault text check (fault is null or char_length(fault) <= 300),
  -- Nayax transaktions-id om automaten skickar det (för avstämningen mot Nayax).
  nayax_transaction_id text check (nayax_transaction_id is null or char_length(nayax_transaction_id) <= 100),
  -- Granskningen. Ett beslut ändras aldrig när det väl är fattat (BL147).
  decision text check (decision is null or decision in ('REFUND_APPROVED', 'NO_REFUND')),
  decided_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  decision_note text check (decision_note is null or char_length(decision_note) <= 300),
  decision_origin text check (decision_origin is null or decision_origin in ('web', 'device')),
  -- Beloppet som ägaren godkände att återbetala (kundärendet har samma).
  decision_refund_ore bigint check (decision_refund_ore is null or decision_refund_ore between 0 and 100000000),
  incident_id uuid,
  -- Versionen av inställningarna som först bar beslutet, och när automaten kvitterade det.
  decision_revision integer,
  decision_acked_at timestamptz,
  -- Händelsen som senast skrev köpet, och importen som orderna hör till.
  event_id uuid,
  import_id uuid,
  orders integer not null default 0 check (orders >= 0),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, device_id, order_ref),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, device_id) references public.kiosk_devices (organization_id, id)
    on delete restrict,
  foreign key (organization_id, incident_id) references public.incidents (organization_id, id)
    on delete restrict,
  foreign key (organization_id, import_id) references public.imports (organization_id, id)
    on delete restrict,
  check ((decision is null) = (decided_at is null)),
  check ((decision is null) = (decision_origin is null))
);

comment on table public.kiosk_vend_attempts is
  'Binderlab Automat: köpen från automaten (ett per enhet och köp-id) med utfall, varor, belopp och granskning. Testköp blir aldrig order. Skrivs av servern.';

create index if not exists kiosk_vend_attempts_review_idx
  on public.kiosk_vend_attempts (organization_id, finished_at desc)
  where result = 'NEEDS_REVIEW' and decision is null and not is_test;
create index if not exists kiosk_vend_attempts_undelivered_idx
  on public.kiosk_vend_attempts (organization_id, machine_id)
  where decision_origin = 'web' and decision_acked_at is null;
create index if not exists kiosk_vend_attempts_nayax_idx
  on public.kiosk_vend_attempts (organization_id, nayax_transaction_id)
  where nayax_transaction_id is not null;

-- Vilken vara i köpet varje order kom från (som vndy_order_products).
create table if not exists public.kiosk_order_slots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  order_id uuid not null,
  vend_attempt_id uuid not null,
  slot_code text not null check (slot_code ~ '^[A-Z][0-9]{1,2}$'),
  item_index integer not null check (item_index between 0 and 999),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, order_id),
  unique (organization_id, vend_attempt_id, item_index),
  foreign key (organization_id, order_id) references public.orders (organization_id, id)
    on delete restrict,
  foreign key (organization_id, vend_attempt_id)
    references public.kiosk_vend_attempts (organization_id, id) on delete restrict
);

-- Beslutet ändras aldrig när det väl är fattat; kvittensen sätts en gång. Inte security
-- definer (current_user är anroparens roll).
create or replace function private.kiosk_vend_attempts_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.order_ref is distinct from old.order_ref
     or new.device_id is distinct from old.device_id
     or new.machine_id is distinct from old.machine_id then
    raise exception using errcode = 'BL141', message = 'Köpet hör till en annan enhet.';
  end if;
  if old.decision is not null
     and (new.decision is distinct from old.decision
          or new.decided_at is distinct from old.decided_at
          or new.decided_by is distinct from old.decided_by
          or new.decision_origin is distinct from old.decision_origin
          or new.decision_refund_ore is distinct from old.decision_refund_ore
          or new.decision_note is distinct from old.decision_note
          or (old.incident_id is not null and new.incident_id is distinct from old.incident_id)) then
    raise exception using errcode = 'BL147', message = 'Köpet är redan granskat.';
  end if;
  if old.decision_acked_at is not null and new.decision_acked_at is distinct from old.decision_acked_at then
    raise exception using errcode = 'BL147', message = 'Beslutet är redan kvitterat av automaten.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_vend_attempts_guard() from public;

drop trigger if exists t10_guard on public.kiosk_vend_attempts;
create trigger t10_guard before update on public.kiosk_vend_attempts
  for each row execute function private.kiosk_vend_attempts_guard();

do $$
declare
  t text;
begin
  foreach t in array array['kiosk_vend_attempts', 'kiosk_order_slots'] loop
    execute format('alter table public.%I alter column organization_id set statistics 0', t);
    execute format('drop trigger if exists t00_forbid_org_change on public.%I', t);
    execute format('drop trigger if exists t99_forbid_delete on public.%I', t);
    execute format(
      'create trigger t00_forbid_org_change before update on public.%I
         for each row execute function private.forbid_org_change()', t);
    execute format(
      'create trigger t99_forbid_delete before delete on public.%I
         for each row execute function private.forbid_delete()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated, service_role', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('grant select, insert, update on table public.%I to service_role', t);
  end loop;
end
$$;

drop trigger if exists t20_stamp_insert on public.kiosk_vend_attempts;
create trigger t20_stamp_insert before insert on public.kiosk_vend_attempts
  for each row execute function private.stamp_insert();
drop trigger if exists t20_stamp_update on public.kiosk_vend_attempts;
create trigger t20_stamp_update before update on public.kiosk_vend_attempts
  for each row execute function private.stamp_update();
drop trigger if exists t20_stamp_insert on public.kiosk_order_slots;
create trigger t20_stamp_insert before insert on public.kiosk_order_slots
  for each row execute function private.stamp_insert();
drop trigger if exists t20_stamp_update on public.kiosk_order_slots;
create trigger t20_stamp_update before update on public.kiosk_order_slots
  for each row execute function private.stamp_update();

-- Ändringsloggen: bara ändringar (granskningen, ett senare utfall). Varje nytt köp loggas inte
-- (rådatan i kiosk_events är själva loggen).
drop trigger if exists t90_audit on public.kiosk_vend_attempts;
create trigger t90_audit after update on public.kiosk_vend_attempts
  for each row execute function private.audit('event_id', 'decision_revision', 'decision_acked_at');

drop policy if exists kiosk_vend_attempts_select on public.kiosk_vend_attempts;
create policy kiosk_vend_attempts_select on public.kiosk_vend_attempts
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_order_slots_select on public.kiosk_order_slots;
create policy kiosk_order_slots_select on public.kiosk_order_slots
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));

-- -----------------------------------------------------------------------------
-- Loggen får typen 'orders_from' (försäljningen läses från automaten).
-- -----------------------------------------------------------------------------
alter table public.kiosk_actions drop constraint if exists kiosk_actions_kind_check;
alter table public.kiosk_actions add constraint kiosk_actions_kind_check check (kind in (
  'pair_code', 'pair', 'confirm', 'revoke', 'publish', 'stop_machine', 'start_machine',
  'stop_slot', 'start_slot', 'stock_command', 'review_decision', 'theme', 'event_conflict',
  'orders_from'
));

-- -----------------------------------------------------------------------------
-- orders_from sätts en gång: fönstret för Nayax och för automatens order flyttas aldrig.
-- -----------------------------------------------------------------------------
create or replace function private.kiosk_devices_orders_from_once() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.orders_from is not null and new.orders_from is distinct from old.orders_from then
    raise exception using errcode = 'BL141',
      message = 'Försäljningen läses redan från automaten. Tiden ändras inte.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_devices_orders_from_once() from public;

drop trigger if exists t11_orders_from_once on public.kiosk_devices;
create trigger t11_orders_from_once before update on public.kiosk_devices
  for each row execute function private.kiosk_devices_orders_from_once();

-- -----------------------------------------------------------------------------
-- Börja läsa försäljningen från automaten (ägare och admin, aldrig i en demo).
-- Svarar tiden (samma tid igen om den redan är satt).
-- -----------------------------------------------------------------------------
create or replace function public.kiosk_start_orders(
  p_organization_id uuid,
  p_device_id uuid
) returns timestamptz
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_device record;
  v_role text;
  v_at timestamptz := now();
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får ändra var försäljningen läses.' using errcode = '42501';
  end if;
  if exists (select 1 from public.organizations o where o.id = p_organization_id and o.is_demo) then
    raise exception using errcode = 'BL092',
      message = 'Det här är en demo – kopplingar till Awish och andra tjänster är avstängda.';
  end if;
  select d.id, d.machine_id, d.confirmed_at, d.revoked_at, d.orders_from into v_device
  from public.kiosk_devices d
  where d.organization_id = p_organization_id and d.id = p_device_id
  for update;
  if v_device.id is null or v_device.revoked_at is not null then
    raise exception 'Enheten finns inte eller är spärrad.' using errcode = 'P0002';
  end if;
  if v_device.confirmed_at is null then
    raise exception 'Bekräfta kopplingen först.' using errcode = '22023';
  end if;
  if v_device.orders_from is not null then
    return v_device.orders_from;
  end if;
  update public.kiosk_devices set orders_from = v_at
  where organization_id = p_organization_id and id = p_device_id;
  select m.role::text into v_role from public.memberships m
  where m.organization_id = p_organization_id and m.user_id = auth.uid();
  insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
                                    request, idempotency_key, status)
  values (p_organization_id, v_device.machine_id, auth.uid(), v_role, 'orders_from',
          jsonb_build_object('deviceId', p_device_id, 'ordersFrom', v_at),
          'orders_from:' || p_device_id::text, 'ok')
  on conflict (organization_id, idempotency_key) do nothing;
  return v_at;
end
$$;

revoke all on function public.kiosk_start_orders(uuid, uuid) from public, anon;
grant execute on function public.kiosk_start_orders(uuid, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Insert: order från saldot, Nayax, Vndy och automaten skapas bara av servern.
-- (Annars som i 20270105005100_vndy.sql.)
-- -----------------------------------------------------------------------------
create or replace function private.orders_stock_gap_insert_guard() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_provider text;
  v_client boolean;
begin
  if new.replaced_by_order_id is not null then
    raise exception using errcode = 'BL007', message = 'Ersättningen sätts bara av databasen.';
  end if;
  select ds.provider::text into v_provider
  from public.data_sources ds
  where ds.organization_id = new.organization_id and ds.id = new.data_source_id;
  -- session_user: rollen som loggade in (en klient är authenticated/anon även inuti
  -- security definer-funktioner).
  v_client := session_user in ('anon', 'authenticated')
              or current_setting('role', true) in ('anon', 'authenticated');
  if v_provider = 'awish_stock_gap' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från saldot skapas bara av synken.';
    end if;
    if new.stock_gap_from is null or new.machine_id is null or new.title_id is null then
      raise exception using errcode = '22023',
        message = 'En order från saldot ska ha automat, titel och förra läsningens tid.';
    end if;
  elsif new.stock_gap_from is not null then
    raise exception using errcode = '22023',
      message = 'Bara order från saldot har förra läsningens tid.';
  elsif v_provider = 'nayax' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från Nayax skapas bara av servern.';
    end if;
    if new.machine_id is null then
      raise exception using errcode = '22023', message = 'En order från Nayax ska ha automat.';
    end if;
  elsif v_provider = 'vndy' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från Vndy skapas bara av servern.';
    end if;
    if new.source_machine_id is null then
      raise exception using errcode = '22023', message = 'En order från Vndy ska ha Vndys automat.';
    end if;
  elsif v_provider = 'kiosk' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från automaten skapas bara av servern.';
    end if;
    if new.machine_id is null or new.source_machine_id is null then
      raise exception using errcode = '22023',
        message = 'En order från automaten ska ha automat och källautomat.';
    end if;
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- Fönstrets slut vid en spärr: det sista köpet som servern räknade in från enheten.
--
-- En spärrad enhet räknas aldrig in igen (src/server/kiosk/events.ts parkerar det den inte
-- hann få inräknat), och automaten fortsätter sälja utan att kunna skicka. Slutade fönstret vid
-- revoked_at skulle köpen mellan enhetens sista uppladdning och spärren varken bli order från
-- automaten eller från Nayax. Därför: orders_until = det senaste inräknade köpets finished_at
-- (null om inget köp räknades in: då blir hela tiden Nayax-order), och Nayax-köp som redan
-- markerats 'kiosk' efter den tiden blir 'pending' igen så att nästa avstämning gör order av dem.
-- Samma regel för båda vägarna (kiosk_revoke_device och en direkt uppdatering av revoked_at).
-- -----------------------------------------------------------------------------
alter table public.kiosk_devices add column if not exists orders_until timestamptz;

comment on column public.kiosk_devices.orders_until is
  'Satt vid spärren: finished_at för det sista köpet som räknades in från enheten. Nayax-fönstret är orders_from … orders_until för en spärrad enhet.';

-- Enheter som spärrats före den här migreringen.
update public.kiosk_devices d
set orders_until = (
  select max(a.finished_at) from public.kiosk_vend_attempts a
  where a.organization_id = d.organization_id and a.device_id = d.id
    and a.finished_at >= d.orders_from
)
where d.revoked_at is not null and d.orders_from is not null and d.orders_until is null;

-- Security definer: läser köpen och Nayax-köpen, som påfyllare och klienter inte når. Kontrollerar
-- ingen användare (ingen current_user-jämförelse).
create or replace function private.kiosk_devices_orders_until() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.revoked_at is null and new.revoked_at is not null and new.orders_from is not null then
    new.orders_until := (
      select max(a.finished_at) from public.kiosk_vend_attempts a
      where a.organization_id = new.organization_id and a.device_id = new.id
        and a.finished_at >= new.orders_from
    );
  else
    new.orders_until := old.orders_until;
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_devices_orders_until() from public;

drop trigger if exists t12_orders_until on public.kiosk_devices;
create trigger t12_orders_until before update on public.kiosk_devices
  for each row execute function private.kiosk_devices_orders_until();

create or replace function private.kiosk_devices_nayax_after_revoke() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.revoked_at is null and new.revoked_at is not null and new.orders_from is not null then
    update public.nayax_transactions n
    set status = 'pending', order_id = null
    where n.organization_id = new.organization_id and n.machine_id = new.machine_id
      and n.status = 'kiosk' and n.paid_at >= new.orders_from
      and not exists (
        select 1 from public.kiosk_devices kd
        where kd.organization_id = n.organization_id and kd.machine_id = n.machine_id
          and kd.orders_from is not null and n.paid_at >= kd.orders_from
          and (kd.revoked_at is null or n.paid_at <= kd.orders_until)
      );
  end if;
  return null;
end
$$;

revoke all on function private.kiosk_devices_nayax_after_revoke() from public;

drop trigger if exists t60_nayax_after_revoke on public.kiosk_devices;
create trigger t60_nayax_after_revoke after update of revoked_at on public.kiosk_devices
  for each row execute function private.kiosk_devices_nayax_after_revoke();

-- Spärren tar enhetens lås (samma som /events och projektionen, src/server/kiosk/events.ts
-- deviceLock) före uppdateringen, så att en projektion som pågår hinner klart och orders_until
-- ser dess köp. Annars samma kropp som 20270110000100_automat_enheter.sql.
create or replace function public.kiosk_revoke_device(
  p_organization_id uuid,
  p_device_id uuid
) returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_machine uuid;
  v_role text;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får spärra en automat.' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('binderlab:kiosk:' || p_device_id::text, 0));
  update public.kiosk_devices
  set revoked_at = now(), revoked_by = auth.uid()
  where organization_id = p_organization_id and id = p_device_id and revoked_at is null
  returning machine_id into v_machine;
  if v_machine is null then
    if exists (select 1 from public.kiosk_devices d
               where d.organization_id = p_organization_id and d.id = p_device_id) then
      return false;
    end if;
    raise exception 'Enheten finns inte.' using errcode = 'P0002';
  end if;
  select m.role::text into v_role from public.memberships m
  where m.organization_id = p_organization_id and m.user_id = auth.uid();
  insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
                                    request, idempotency_key, status)
  values (p_organization_id, v_machine, auth.uid(), v_role, 'revoke',
          jsonb_build_object('deviceId', p_device_id), 'revoke:' || p_device_id::text, 'ok')
  on conflict (organization_id, idempotency_key) do nothing;
  return true;
end
$$;

revoke all on function public.kiosk_revoke_device(uuid, uuid) from public, anon;
grant execute on function public.kiosk_revoke_device(uuid, uuid) to authenticated;

reset lock_timeout;

-- -----------------------------------------------------------------------------
-- Preliminärt saldo: samma som 20270104000500_preliminart_saldo.sql, utom att Nayax-order i
-- en automat medan försäljningen lästes från automaten (orders_from … orders_until för en spärrad
-- enhet) inte räknas. Samma fönster som KIOSK_SELLS i src/server/nayax/reconcile.ts.
-- -----------------------------------------------------------------------------
create or replace function public.preliminary_stock_gaps(p_organization_id uuid, p_since timestamptz)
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
      -- Försäljningen lästes från automaten (Egen app) vid köpet: automatens order räknas.
      and not exists (
        select 1 from public.kiosk_devices kd
        where kd.organization_id = o.organization_id
          and kd.machine_id = o.machine_id
          and kd.orders_from is not null
          and o.ordered_at >= kd.orders_from
          and (kd.revoked_at is null or o.ordered_at <= kd.orders_until)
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

revoke all on function public.preliminary_stock_gaps(uuid, timestamptz) from public, anon;
grant execute on function public.preliminary_stock_gaps(uuid, timestamptz) to authenticated;
