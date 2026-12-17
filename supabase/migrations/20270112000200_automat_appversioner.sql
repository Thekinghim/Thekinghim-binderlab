-- =============================================================================
-- Binderlab Automat ("Egen app"), synk del B: appversioner (OTA) utan adb
-- (docs/automat-api.md, GET /api/automat/v1/release och händelserna ota_*).
--
-- * public.kiosk_app_releases: en uppladdad APK per version (organisationens egna). Servern
--   läser versionCode, versionName, paketnamnet och signerarens certifikat (sha256) ur filen
--   och räknar filens sha256 (src/server/kiosk/apk.ts). Ingen nedgradering: versionCode måste
--   vara högre än alla tidigare. En annan signerare än förra versionens kräver ett uttryckligt
--   ja (signer_change_confirmed). paused_at: ett misslyckat byte pausar versionen för alla
--   automater tills ägaren fortsätter.
-- * public.kiosk_app_rollouts: ägarens "Godkänn för <automat>" och läget per automat (från
--   händelserna ota_* och livstecknets versionCode). Högst ett pågående byte per automat.
-- * Privata bucketen 'kiosk-apk'. Webbläsaren laddar upp direkt till lagringen med en signerad
--   adress (aldrig genom en route: filen är större än Vercels gräns); automaten hämtar med en
--   signerad adress som gäller 15 minuter.
--
-- RLS: ägare, admin och läsare läser (inga kronor). Bara servern skriver.
--
-- Får köras om (if not exists, create or replace, drop … if exists).
-- =============================================================================

set lock_timeout = '5s';

create table if not exists public.kiosk_app_releases (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  version_code integer not null check (version_code between 1 and 2100000000),
  version_name text not null check (char_length(version_name) between 1 and 40),
  package_name text not null check (char_length(package_name) between 1 and 200),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint not null check (size_bytes between 1 and 209715200),
  signer_sha256 text not null check (signer_sha256 ~ '^[0-9a-f]{64}$'),
  -- "{organization_id}/{uppladdningens id}.apk" i 'kiosk-apk'.
  storage_path text not null check (char_length(storage_path) <= 300),
  notes text check (notes is null or char_length(notes) <= 500),
  signer_change_confirmed boolean not null default false,
  uploaded_by uuid references auth.users (id) on delete set null,
  paused_at timestamptz,
  paused_reason text check (paused_reason is null or char_length(paused_reason) <= 300),
  yanked_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, version_code),
  unique (organization_id, sha256),
  check (storage_path like organization_id::text || '/%')
);

comment on table public.kiosk_app_releases is
  'Binderlab Automat: uppladdade appversioner (APK i den privata bucketen kiosk-apk). Bara servern skriver.';

create table if not exists public.kiosk_app_rollouts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  release_id uuid not null,
  machine_id uuid not null,
  status text not null default 'approved' check (status in (
    'approved', 'downloaded', 'installing', 'installed', 'rolled_back', 'failed', 'cancelled'
  )),
  approved_at timestamptz not null default now(),
  approved_by uuid references auth.users (id) on delete set null,
  downloaded_at timestamptz,
  installing_at timestamptz,
  installed_at timestamptz,
  failed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid references auth.users (id) on delete set null,
  from_version_code integer,
  -- Automatens orsak (download_failed, signer_mismatch, health_timeout …) och steget.
  reason text check (reason is null or char_length(reason) <= 60),
  stage text check (stage is null or char_length(stage) <= 20),
  detail text check (detail is null or char_length(detail) <= 300),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_:-]{8,160}$'),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, release_id) references public.kiosk_app_releases (organization_id, id)
    on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

comment on table public.kiosk_app_rollouts is
  'Binderlab Automat: en godkänd appversion för en automat och läget (ota_*-händelser). Bara servern skriver.';

-- Högst ett pågående byte per automat.
create unique index if not exists kiosk_app_rollouts_one_active
  on public.kiosk_app_rollouts (organization_id, machine_id)
  where status in ('approved', 'downloaded', 'installing');
create index if not exists kiosk_app_rollouts_release_idx
  on public.kiosk_app_rollouts (organization_id, release_id);

-- Versionens fil och innehåll ändras aldrig; bara anteckningen, pausen och indragningen.
drop trigger if exists t10_append_only on public.kiosk_app_releases;
create trigger t10_append_only before update on public.kiosk_app_releases
  for each row execute function private.kiosk_append_only_guard(
    'notes', 'paused_at', 'paused_reason', 'yanked_at');

-- Bytet: versionen, automaten och godkännandet ändras aldrig; bara läget.
drop trigger if exists t10_append_only on public.kiosk_app_rollouts;
create trigger t10_append_only before update on public.kiosk_app_rollouts
  for each row execute function private.kiosk_append_only_guard(
    'status', 'downloaded_at', 'installing_at', 'installed_at', 'failed_at', 'cancelled_at',
    'cancelled_by', 'from_version_code', 'reason', 'stage', 'detail');

do $$
declare
  t text;
begin
  foreach t in array array['kiosk_app_releases', 'kiosk_app_rollouts'] loop
    execute format('alter table public.%I alter column organization_id set statistics 0', t);
    execute format('drop trigger if exists t00_forbid_org_change on public.%I', t);
    execute format('drop trigger if exists t20_stamp_insert on public.%I', t);
    execute format('drop trigger if exists t20_stamp_update on public.%I', t);
    execute format('drop trigger if exists t99_forbid_delete on public.%I', t);
    execute format(
      'create trigger t00_forbid_org_change before update on public.%I
         for each row execute function private.forbid_org_change()', t);
    execute format(
      'create trigger t20_stamp_insert before insert on public.%I
         for each row execute function private.stamp_insert()', t);
    execute format(
      'create trigger t20_stamp_update before update on public.%I
         for each row execute function private.stamp_update()', t);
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

drop trigger if exists t90_audit on public.kiosk_app_releases;
create trigger t90_audit after insert or update on public.kiosk_app_releases
  for each row execute function private.audit();
drop trigger if exists t90_audit on public.kiosk_app_rollouts;
create trigger t90_audit after insert or update on public.kiosk_app_rollouts
  for each row execute function private.audit();

drop policy if exists kiosk_app_releases_select on public.kiosk_app_releases;
create policy kiosk_app_releases_select on public.kiosk_app_releases
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_app_rollouts_select on public.kiosk_app_rollouts;
create policy kiosk_app_rollouts_select on public.kiosk_app_rollouts
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));

-- -----------------------------------------------------------------------------
-- Privata bucketen för appens APK-filer. Inga policyer för klienter: servern skapar de
-- signerade adresserna (uppladdning från webbläsaren, hämtning för automaten) och läser filen.
-- -----------------------------------------------------------------------------
do $$
begin
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise notice 'Schemat storage saknas: bucket kiosk-apk skapas inte.';
    return;
  end if;

  insert into storage.buckets (id, name, public)
  values ('kiosk-apk', 'kiosk-apk', false)
  on conflict (id) do nothing;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit'
  ) then
    execute $q$update storage.buckets
      set public = false,
          file_size_limit = 209715200,
          allowed_mime_types = array['application/vnd.android.package-archive', 'application/octet-stream']
      where id = 'kiosk-apk'$q$;
  end if;
end
$$;
