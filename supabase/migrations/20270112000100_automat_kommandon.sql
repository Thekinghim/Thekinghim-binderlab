-- =============================================================================
-- Binderlab Automat ("Egen app"), synk del B: fjärrkommandon till automaten
-- (docs/automat-api.md, GET/POST /api/automat/v1/commands).
--
-- * public.kiosk_device_commands: ett kommando per knapptryck i Styrning → Fjärrstyrning
--   (synka nu, starta om appen, starta om automaten, testa fack, återuppta efter fel, läs
--   diagnostik, hämta loggar, skärmbild). Skapas bara av servern efter att rollen (ägare eller
--   admin) kontrollerats; idempotensnyckel per klick. Livscykel: queued → delivered (hämtat) →
--   deferred ⇄ running → succeeded | failed | unsupported; servern sätter expired och cancelled.
--   Högst ett pågående kommando per typ (och fack) och automat.
-- * Privata bucketen 'kiosk-device-uploads' för automatens loggar och skärmbilder. Automaten
--   laddar upp med en kortlivad signerad adress; webben visar filen via
--   /automater/<kod>/styrning/fil/<id> (inloggning och roll kontrolleras där).
-- * kiosk_actions får typerna 'device_command' och 'device_command_cancel'.
--
-- RLS: ägare, admin och läsare läser (inga kronor). Bara servern skriver.
--
-- Får köras om (if not exists, create or replace, drop … if exists).
-- =============================================================================

set lock_timeout = '5s';

create table if not exists public.kiosk_device_commands (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  device_id uuid not null,
  kind text not null check (kind in (
    'sync_now', 'restart_app', 'reboot', 'test_vend', 'resume_after_fault', 'read_diagnostics',
    'upload_logs', 'screenshot'
  )),
  args jsonb not null default '{}'::jsonb
    check (jsonb_typeof(args) = 'object' and pg_column_size(args) <= 4096),
  -- Facket för test_vend (för "ett pågående per fack").
  slot_code text check (slot_code is null or slot_code ~ '^[A-Z][0-9]{1,2}$'),
  status text not null default 'queued' check (status in (
    'queued', 'delivered', 'deferred', 'running', 'succeeded', 'failed', 'unsupported',
    'expired', 'cancelled'
  )),
  expires_at timestamptz not null,
  delivered_at timestamptz,
  started_at timestamptz,
  done_at timestamptz,
  cancelled_at timestamptz,
  result jsonb check (result is null or (jsonb_typeof(result) = 'object' and pg_column_size(result) <= 40000)),
  reason_code text check (reason_code is null or reason_code ~ '^[a-z_]{1,40}$'),
  detail text check (detail is null or char_length(detail) <= 300),
  -- Filen i 'kiosk-device-uploads' (upload_logs, screenshot): "{organization_id}/{machine_id}/{id}.{ext}".
  upload_path text check (upload_path is null or char_length(upload_path) <= 300),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_:-]{8,160}$'),
  actor_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, device_id) references public.kiosk_devices (organization_id, id)
    on delete restrict,
  check (kind <> 'test_vend' or slot_code is not null)
);

comment on table public.kiosk_device_commands is
  'Binderlab Automat: fjärrkommandon (ägare och admin skapar via servern). Bara servern skriver; ändras bara framåt.';

-- Högst ett pågående kommando per typ (och fack) och automat.
create unique index if not exists kiosk_device_commands_one_open
  on public.kiosk_device_commands (organization_id, machine_id, kind, coalesce(slot_code, ''))
  where status in ('queued', 'delivered', 'deferred', 'running');
create index if not exists kiosk_device_commands_device_open
  on public.kiosk_device_commands (organization_id, device_id, created_at)
  where status in ('queued', 'delivered', 'deferred', 'running');
create index if not exists kiosk_device_commands_machine_idx
  on public.kiosk_device_commands (organization_id, machine_id, created_at desc);

alter table public.kiosk_device_commands alter column organization_id set statistics 0;
drop trigger if exists t00_forbid_org_change on public.kiosk_device_commands;
drop trigger if exists t20_stamp_insert on public.kiosk_device_commands;
drop trigger if exists t20_stamp_update on public.kiosk_device_commands;
drop trigger if exists t99_forbid_delete on public.kiosk_device_commands;
create trigger t00_forbid_org_change before update on public.kiosk_device_commands
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.kiosk_device_commands
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.kiosk_device_commands
  for each row execute function private.stamp_update();
create trigger t99_forbid_delete before delete on public.kiosk_device_commands
  for each row execute function private.forbid_delete();

-- Kommandot (typ, argument, enhet, fack, nyckel) ändras aldrig; bara läget och svaret.
drop trigger if exists t10_append_only on public.kiosk_device_commands;
create trigger t10_append_only before update on public.kiosk_device_commands
  for each row execute function private.kiosk_append_only_guard(
    'status', 'delivered_at', 'started_at', 'done_at', 'cancelled_at', 'result', 'reason_code',
    'detail');

alter table public.kiosk_device_commands enable row level security;
revoke all on table public.kiosk_device_commands from anon, authenticated, service_role;
grant select on table public.kiosk_device_commands to authenticated;
grant select, insert, update on table public.kiosk_device_commands to service_role;

drop policy if exists kiosk_device_commands_select on public.kiosk_device_commands;
create policy kiosk_device_commands_select on public.kiosk_device_commands
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));

-- -----------------------------------------------------------------------------
-- Loggen får typerna för fjärrkommandon och appversioner.
-- -----------------------------------------------------------------------------
-- Läggs NOT VALID (inget långt lås medan tabellen gås igenom) och valideras i
-- 20270112000300_automat_handelser_validera.sql. Byts bara när de nya typerna saknas, så att en
-- omkörning inte gör en redan validerad kontroll ogiltig igen.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.kiosk_actions'::regclass and conname = 'kiosk_actions_kind_check'
      and pg_get_constraintdef(oid) like '%app_rollout_cancel%'
  ) then
    alter table public.kiosk_actions drop constraint if exists kiosk_actions_kind_check;
    alter table public.kiosk_actions add constraint kiosk_actions_kind_check check (kind in (
      'pair_code', 'pair', 'confirm', 'revoke', 'publish', 'stop_machine', 'start_machine',
      'stop_slot', 'start_slot', 'stock_command', 'review_decision', 'theme', 'event_conflict',
      'orders_from', 'device_command', 'device_command_cancel', 'app_rollout', 'app_rollout_cancel'
    )) not valid;
  end if;
end
$$;

-- -----------------------------------------------------------------------------
-- Privata bucketen för automatens loggar och skärmbilder. Inga policyer för klienter: bara
-- servern skapar signerade adresser och läser, med systemnyckeln.
-- -----------------------------------------------------------------------------
do $$
begin
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise notice 'Schemat storage saknas: bucket kiosk-device-uploads skapas inte.';
    return;
  end if;

  insert into storage.buckets (id, name, public)
  values ('kiosk-device-uploads', 'kiosk-device-uploads', false)
  on conflict (id) do nothing;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit'
  ) then
    execute $q$update storage.buckets
      set public = false,
          file_size_limit = 26214400,
          allowed_mime_types = array['application/zip', 'image/png']
      where id = 'kiosk-device-uploads'$q$;
  end if;
end
$$;
