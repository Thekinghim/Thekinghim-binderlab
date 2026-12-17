-- =============================================================================
-- Binderlab Automat ("Egen app"), synk del B: hälsan från livstecknet, priser och varor som
-- ändrats på automaten, och de nya typerna av händelser (docs/automat-api.md).
--
-- * public.kiosk_devices: version_code, version_name och health (resten av livstecknets nya
--   fält som JSON, högst 8 kB). Skrivs bara av servern; loggas inte i ändringsloggen.
-- * public.kiosk_heartbeats: ett stickprov av livstecknet var 5:e minut per enhet. Gallras efter
--   30 dagar av private.kiosk_purge (larmjobbet). Ägare, admin och läsare läser.
-- * public.kiosk_slot_prices: price_changed_at och price_source ('panel' eller 'device') för
--   "senaste ändringen vinner" mellan webben och automaten, och automatens senaste pris
--   (device_price_ore, device_price_at) när webbens pris var nyare. Ett pris som sparas i
--   webben (authenticated) stämplas av triggern t12_price_source.
-- * public.kiosk_slots: product_changed_at och product_source på samma sätt för namn, dold,
--   kapacitet, kategori, populär och nyhet.
-- * public.kiosk_events: nya typer (price_changed, product_changed, ota_*). Kontrollen läggs till
--   som NOT VALID här och valideras i 20270112000300_automat_handelser_validera.sql, där den
--   gamla tas bort (samma mönster som 20270110000200/0210).
--
-- Får köras om (if not exists, create or replace, drop … if exists, skyddat add constraint).
-- =============================================================================

set lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- Livstecknets nya fält på enheten
-- -----------------------------------------------------------------------------
alter table public.kiosk_devices add column if not exists version_code integer;
alter table public.kiosk_devices add column if not exists version_name text;
alter table public.kiosk_devices add column if not exists health jsonb;
alter table public.kiosk_devices add column if not exists health_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kiosk_devices_version_code_check') then
    alter table public.kiosk_devices
      add constraint kiosk_devices_version_code_check
      check (version_code is null or version_code between 0 and 2100000000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kiosk_devices_version_name_check') then
    alter table public.kiosk_devices
      add constraint kiosk_devices_version_name_check
      check (version_name is null or char_length(version_name) <= 40);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kiosk_devices_health_check') then
    alter table public.kiosk_devices
      add constraint kiosk_devices_health_check
      check (health is null or (jsonb_typeof(health) = 'object' and pg_column_size(health) <= 8192));
  end if;
end
$$;

-- Ändringsloggen: livstecknets fält loggas inte (varje livstecken skulle ge en rad).
drop trigger if exists t90_audit on public.kiosk_devices;
create trigger t90_audit after insert or update on public.kiosk_devices
  for each row execute function private.audit(
    'public_key', 'last_seen_at', 'app_version', 'mode', 'latch', 'last_fault', 'outbox_len',
    'last_seq', 'applied_revision', 'version_code', 'version_name', 'health', 'health_at');

-- -----------------------------------------------------------------------------
-- Stickprov av livstecknet (historik, 30 dagar)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_heartbeats (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  device_id uuid not null,
  machine_id uuid not null,
  at timestamptz not null,
  version_code integer check (version_code is null or version_code between 0 and 2100000000),
  latch jsonb check (latch is null or (jsonb_typeof(latch) = 'object' and pg_column_size(latch) <= 2000)),
  outbox_len integer check (outbox_len is null or outbox_len >= 0),
  health jsonb check (health is null or (jsonb_typeof(health) = 'object' and pg_column_size(health) <= 8192)),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, device_id) references public.kiosk_devices (organization_id, id)
    on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

comment on table public.kiosk_heartbeats is
  'Binderlab Automat: ett stickprov av livstecknet var 5:e minut per enhet, 30 dagar. Bara servern skriver.';

create index if not exists kiosk_heartbeats_device_at
  on public.kiosk_heartbeats (organization_id, device_id, at desc);
create index if not exists kiosk_heartbeats_at on public.kiosk_heartbeats (at);

alter table public.kiosk_heartbeats alter column organization_id set statistics 0;
drop trigger if exists t00_forbid_org_change on public.kiosk_heartbeats;
drop trigger if exists t20_stamp_insert on public.kiosk_heartbeats;
drop trigger if exists t20_stamp_update on public.kiosk_heartbeats;
create trigger t00_forbid_org_change before update on public.kiosk_heartbeats
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.kiosk_heartbeats
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.kiosk_heartbeats
  for each row execute function private.stamp_update();
alter table public.kiosk_heartbeats enable row level security;
revoke all on table public.kiosk_heartbeats from anon, authenticated, service_role;
grant select on table public.kiosk_heartbeats to authenticated;
grant select, insert, update on table public.kiosk_heartbeats to service_role;

drop policy if exists kiosk_heartbeats_select on public.kiosk_heartbeats;
create policy kiosk_heartbeats_select on public.kiosk_heartbeats
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));

-- -----------------------------------------------------------------------------
-- Priset: vem ändrade senast (webben eller automaten) och när
-- -----------------------------------------------------------------------------
alter table public.kiosk_slot_prices add column if not exists price_changed_at timestamptz;
alter table public.kiosk_slot_prices add column if not exists price_source text not null default 'panel';
alter table public.kiosk_slot_prices add column if not exists device_price_ore bigint;
alter table public.kiosk_slot_prices add column if not exists device_price_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kiosk_slot_prices_price_source_check') then
    alter table public.kiosk_slot_prices
      add constraint kiosk_slot_prices_price_source_check check (price_source in ('panel', 'device'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kiosk_slot_prices_device_price_check') then
    alter table public.kiosk_slot_prices
      add constraint kiosk_slot_prices_device_price_check
      check (device_price_ore is null or device_price_ore between 0 and 9999900);
  end if;
end
$$;

-- Ett pris från webben (klientroll) stämplas här; servern sätter fälten själv (automaten).
-- Inte security definer: current_user är anroparens roll.
create or replace function private.kiosk_price_source_stamp() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' or new.price_ore is distinct from old.price_ore then
      new.price_changed_at := now();
      new.price_source := 'panel';
    else
      new.price_changed_at := old.price_changed_at;
      new.price_source := old.price_source;
    end if;
    if tg_op = 'UPDATE' then
      new.device_price_ore := old.device_price_ore;
      new.device_price_at := old.device_price_at;
    else
      new.device_price_ore := null;
      new.device_price_at := null;
    end if;
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_price_source_stamp() from public;

drop trigger if exists t12_price_source on public.kiosk_slot_prices;
create trigger t12_price_source before insert or update on public.kiosk_slot_prices
  for each row execute function private.kiosk_price_source_stamp();

-- -----------------------------------------------------------------------------
-- Facket: vem ändrade namn, dold, kapacitet, kategori, populär och nyhet senast
-- -----------------------------------------------------------------------------
alter table public.kiosk_slots add column if not exists product_changed_at timestamptz;
alter table public.kiosk_slots add column if not exists product_source text not null default 'panel';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kiosk_slots_product_source_check') then
    alter table public.kiosk_slots
      add constraint kiosk_slots_product_source_check check (product_source in ('panel', 'device'));
  end if;
end
$$;

create or replace function private.kiosk_product_source_stamp() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT'
       or new.display_name is distinct from old.display_name
       or new.hidden is distinct from old.hidden
       or new.capacity is distinct from old.capacity
       or new.category is distinct from old.category
       or new.is_popular is distinct from old.is_popular
       or new.is_new is distinct from old.is_new then
      new.product_changed_at := now();
      new.product_source := 'panel';
    else
      new.product_changed_at := old.product_changed_at;
      new.product_source := old.product_source;
    end if;
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_product_source_stamp() from public;

drop trigger if exists t12_product_source on public.kiosk_slots;
create trigger t12_product_source before insert or update on public.kiosk_slots
  for each row execute function private.kiosk_product_source_stamp();

-- Ändringsloggen för facken: som förut (antalet loggas inte).
drop trigger if exists t90_audit on public.kiosk_slots;
create trigger t90_audit after insert or update on public.kiosk_slots
  for each row execute function private.audit('quantity', 'quantity_at', 'count_status', 'count_reason');

-- -----------------------------------------------------------------------------
-- Händelsernas nya typer (NOT VALID här, valideras i 20270112000300)
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kiosk_events_kind_check_v2') then
    alter table public.kiosk_events
      add constraint kiosk_events_kind_check_v2 check (kind in (
        'order', 'refill', 'count', 'waste', 'slot_stop', 'slot_start', 'machine_stop',
        'machine_start', 'fault', 'review_local', 'command_result', 'boot',
        'price_changed', 'product_changed',
        'ota_downloaded', 'ota_installing', 'ota_installed', 'ota_rolled_back', 'ota_failed'
      )) not valid;
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- Gallring: som förut, plus stickproven äldre än 30 dagar.
-- -----------------------------------------------------------------------------
create or replace function private.kiosk_purge() returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_nonces integer;
  v_codes integer;
  v_beats integer;
begin
  delete from private.kiosk_nonces where expires_at < now();
  get diagnostics v_nonces = row_count;
  delete from private.kiosk_pairing_codes where expires_at < now() - interval '1 day';
  get diagnostics v_codes = row_count;
  delete from public.kiosk_heartbeats where at < now() - interval '30 days';
  get diagnostics v_beats = row_count;
  return v_nonces + v_codes + v_beats;
end
$$;

revoke all on function private.kiosk_purge() from public, anon, authenticated, service_role;
