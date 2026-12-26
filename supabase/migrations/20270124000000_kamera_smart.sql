-- =============================================================================
-- Smarta funktioner för kameran vid automaten (src/server/kamera/smart.ts)
--
-- * public.camera_smart: en rad per automat. Kameravakten (ser automaten ut som den ska?),
--   hyllorna (ser ett fack tomt ut fast det ska finnas packar?) och rörelsenotisen.
--   `reference` är 64 x 36 gråvärden av hur det såg ut när allt var bra: inga bilder sparas.
-- * public.camera_events: när kameran såg en rörelse (tid och sort, ingen bild). 30 dagar.
-- * Kamerans mottagare för händelser ('push') ligger i Vault som de andra uppgifterna.
-- * private.kamera_cron_tick() var femte minut. Anropar appen bara när något ska göras.
--
-- Bara ägare och admin läser. Bara servern skriver, efter att ha kontrollerat rollen.
-- =============================================================================

create table public.camera_smart (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  watch_on boolean not null default false,
  shelf_on boolean not null default false,
  motion_on boolean not null default false,
  motion_from time not null default '22:00',
  motion_to time not null default '07:00',
  -- Vem som får rörelsenotisen (den som slog på den).
  motion_user_ids uuid[] not null default '{}',
  -- { screen: {x,y,w,h}, glass: {x,y,w,h} }, andelar av bilden.
  areas jsonb check (areas is null or jsonb_typeof(areas) = 'object'),
  -- Gråvärden (base64): det normala, och den senast tagna medan rutorna ställs in.
  reference text check (reference is null or char_length(reference) <= 4000),
  candidate text check (candidate is null or char_length(candidate) <= 4000),
  -- Senaste läget (smart-model.ts, SmartState).
  state jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object'),
  -- När nästa kontroll och nästa hämtning av händelser ska göras.
  check_at timestamptz,
  motion_at timestamptz,
  -- Räknas upp vid varje ändring: en kontroll som pågick medan inställningen ändrades kastas.
  version integer not null default 0,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  check (not (watch_on or shelf_on) or (areas is not null and reference is not null))
);
comment on table public.camera_smart is
  'Kamerans smarta funktioner per automat: kameravakten, hyllorna och rörelsenotisen. Inga bilder.';

create table public.camera_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  kind text not null check (kind in ('person', 'motion')),
  at timestamptz not null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, kind, at),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);
comment on table public.camera_events is
  'När kameran vid automaten såg en rörelse: tid och sort, aldrig en bild. Sparas i 30 dagar.';

create trigger t00_forbid_org_change before update on public.camera_smart
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.camera_smart
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.camera_smart
  for each row execute function private.stamp_update();
create trigger t00_forbid_org_change before update on public.camera_events
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.camera_events
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.camera_events
  for each row execute function private.stamp_update();

alter table public.camera_smart enable row level security;
alter table public.camera_events enable row level security;
revoke all on table public.camera_smart, public.camera_events
  from anon, authenticated, service_role;
grant select on table public.camera_smart, public.camera_events to authenticated;
grant select, insert, update, delete on table public.camera_smart, public.camera_events
  to service_role;

create policy camera_smart_select on public.camera_smart for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy camera_events_select on public.camera_events for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Kameralarmen (och facken i dem) läses bara av ägare och admin, som kameran själv.
create policy alerts_select_camera on public.alerts as restrictive for select to authenticated
  using (
    kind <> 'camera_watch'
    or organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
  );

-- AI-loggen: läsningen av hyllorna räknas in i månadens tak.
alter table public.ai_runs drop constraint if exists ai_runs_purpose_check;
alter table public.ai_runs add constraint ai_runs_purpose_check
  check (purpose in ('advisor', 'payout_read', 'payout_summary', 'camera_shelf'));

-- Vault: en sort till ('push').
create or replace function private.kamera_secret_read(p_organization_id uuid, p_kind text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from vault.decrypted_secrets s
  where p_kind in ('login', 'session', 'svar', 'push')
    and s.name = p_organization_id::text || '/kamera-' || p_kind
$$;

create or replace function private.kamera_secret_save(p_organization_id uuid, p_kind text, p_value jsonb)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := p_organization_id::text || '/kamera-' || p_kind;
  v_secret_id uuid;
begin
  if p_kind is null or p_kind not in ('login', 'session', 'svar', 'push') then
    raise exception 'Okänd uppgift för kameran.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.organizations o where o.id = p_organization_id) then
    raise exception 'Organisationen finns inte.' using errcode = 'P0002';
  end if;
  -- En i taget per hemlighet, så att två samtidiga sparningar inte skapar samma namn.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_name, 0));
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(
      coalesce(p_value, '{}'::jsonb)::text, v_name, 'Binderlab: kameran vid automaten'
    );
  else
    perform vault.update_secret(v_secret_id, coalesce(p_value, '{}'::jsonb)::text);
  end if;
end
$$;

revoke all on function private.kamera_secret_read(uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function private.kamera_secret_save(uuid, text, jsonb)
  from public, anon, authenticated, service_role;

create function private.kamera_cron_tick()
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.camera_smart c
    where ((c.watch_on or c.shelf_on) and c.check_at <= now())
       or (c.motion_on and c.motion_at <= now())
  ) then
    return null;
  end if;
  return private.cron_call('kamera', '/api/cron/kamera', 280000);
end
$$;
revoke all on function private.kamera_cron_tick() from public, anon, authenticated, service_role;

do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null
     and to_regnamespace('net') is not null then
    begin
      if exists (select 1 from cron.job where jobname = 'binderlab-kamera') then
        perform cron.unschedule('binderlab-kamera');
      end if;
      perform cron.schedule('binderlab-kamera', '3-59/5 * * * *', 'select private.kamera_cron_tick()');
    exception when others then
      raise warning 'Kamerans schema (pg_cron) kunde inte skapas: %', sqlerrm;
    end;
  end if;
end
$$;
