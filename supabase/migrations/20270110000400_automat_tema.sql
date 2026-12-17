-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 4: skärmens tema och bilderna till bannrarna.
--
-- * public.kiosk_themes: ett tema per automat (ägarens beslut: tema per automat, med "kopiera
--   från en annan automat" i webben). `theme` är ScreenTheme-JSON (src/server/kiosk/theme-model.ts,
--   samma fält som ScreenTheme.kt i appen) och kontrolleras i TS; databasen nekar allt som inte
--   är ett objekt eller är större än 64 kB (BL148).
-- * public.kiosk_media: våra egna uppladdade packbilder (en levande bild per titel), i den
--   publika bucketen 'kiosk-media'. Automaten hämtar bilden från bucketens publika adress;
--   webben visar den via /automater/tema/bild/{id} (CSP tillåter bara 'self').
-- * public.kiosk_machine_controls.theme_id: temat som skickas till automaten. Främmande nyckel
--   (organization_id, theme_id) som alla andra; vakten t15_theme_machine kräver att temat hör
--   till SAMMA automat.
--
-- RLS: ägare, admin och läsare läser; ägare och admin skriver (withUserDbFor). Påfyllare och
-- butiker ser inget. Inga belopp i tabellerna.
--
-- Får köras om (if not exists, create or replace, drop … if exists, skyddat add constraint).
-- =============================================================================

set lock_timeout = '5s';

-- -----------------------------------------------------------------------------
-- Temat per automat
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_themes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  name text not null check (char_length(name) between 1 and 60),
  theme jsonb not null,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

-- Ett levande tema per automat.
create unique index if not exists kiosk_themes_one_per_machine
  on public.kiosk_themes (organization_id, machine_id) where archived_at is null;

-- -----------------------------------------------------------------------------
-- Våra egna packbilder (aldrig public/packs: de bilderna skickas inte till automaten)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_media (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  title_id uuid not null,
  content_type text not null check (content_type in ('image/png', 'image/jpeg', 'image/webp')),
  byte_size integer not null check (byte_size between 1 and 3145728),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  -- "{organization_id}/{sha256}.{ext}": servern namnger filen, i organisationens egen mapp.
  storage_path text not null,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, title_id) references public.titles (organization_id, id)
    on delete restrict,
  check (storage_path = organization_id::text || '/' || sha256 || '.'
         || case content_type when 'image/png' then 'png' when 'image/jpeg' then 'jpg' else 'webp' end)
);

-- En levande bild per titel.
create unique index if not exists kiosk_media_one_per_title
  on public.kiosk_media (organization_id, title_id) where archived_at is null;

-- -----------------------------------------------------------------------------
-- Vakter. Inte security definer (current_user är anroparens roll).
-- -----------------------------------------------------------------------------
create or replace function private.kiosk_themes_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.machine_id is distinct from old.machine_id then
    raise exception using errcode = '22023', message = 'Ett tema kan inte flyttas till en annan automat.';
  end if;
  if jsonb_typeof(new.theme) <> 'object' or pg_column_size(new.theme) > 65536
     or octet_length(new.theme::text) > 65536 then
    raise exception using errcode = 'BL148', message = 'Temat är ogiltigt.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_themes_guard() from public;

-- Bilden byter aldrig titel eller fil; bara archived_at ändras.
create or replace function private.kiosk_media_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.title_id is distinct from old.title_id
     or new.storage_path is distinct from old.storage_path
     or new.sha256 is distinct from old.sha256
     or new.content_type is distinct from old.content_type
     or new.byte_size is distinct from old.byte_size then
    raise exception using errcode = '22023', message = 'En bild ändras inte. Ladda upp en ny.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_media_guard() from public;

drop trigger if exists t10_guard on public.kiosk_themes;
create trigger t10_guard before insert or update on public.kiosk_themes
  for each row execute function private.kiosk_themes_guard();

drop trigger if exists t10_guard on public.kiosk_media;
create trigger t10_guard before update on public.kiosk_media
  for each row execute function private.kiosk_media_guard();

do $$
declare
  t text;
begin
  foreach t in array array['kiosk_themes', 'kiosk_media'] loop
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

drop trigger if exists t90_audit on public.kiosk_themes;
create trigger t90_audit after insert or update on public.kiosk_themes
  for each row execute function private.audit();
drop trigger if exists t90_audit on public.kiosk_media;
create trigger t90_audit after insert or update on public.kiosk_media
  for each row execute function private.audit();

-- -----------------------------------------------------------------------------
-- Rättigheter och RLS: ägare, admin och läsare läser; ägare och admin skriver.
-- -----------------------------------------------------------------------------
grant insert (organization_id, machine_id, name, theme) on table public.kiosk_themes to authenticated;
grant update (name, theme, archived_at) on table public.kiosk_themes to authenticated;
drop policy if exists kiosk_themes_select on public.kiosk_themes;
create policy kiosk_themes_select on public.kiosk_themes
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_themes_insert on public.kiosk_themes;
create policy kiosk_themes_insert on public.kiosk_themes
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_themes_update on public.kiosk_themes;
create policy kiosk_themes_update on public.kiosk_themes
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

grant insert (organization_id, title_id, content_type, byte_size, sha256, storage_path)
  on table public.kiosk_media to authenticated;
grant update (archived_at) on table public.kiosk_media to authenticated;
drop policy if exists kiosk_media_select on public.kiosk_media;
create policy kiosk_media_select on public.kiosk_media
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_media_insert on public.kiosk_media;
create policy kiosk_media_insert on public.kiosk_media
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_media_update on public.kiosk_media;
create policy kiosk_media_update on public.kiosk_media
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- Styrningen pekar på automatens tema (samma automat). Ägare och admin sätter det.
-- -----------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kiosk_machine_controls_theme_fk') then
    alter table public.kiosk_machine_controls
      add constraint kiosk_machine_controls_theme_fk foreign key (organization_id, theme_id)
      references public.kiosk_themes (organization_id, id) on delete restrict;
  end if;
end
$$;

-- Temat måste höra till samma automat. Inte security definer: anroparen (ägare, admin eller
-- servern) läser temat med sina egna rättigheter; syns det inte nekas det.
create or replace function private.kiosk_controls_theme_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.theme_id is not null and not exists (
    select 1 from public.kiosk_themes t
    where t.organization_id = new.organization_id and t.id = new.theme_id
      and t.machine_id = new.machine_id
  ) then
    raise exception using errcode = '23503', message = 'Temat hör till en annan automat.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_controls_theme_guard() from public;

drop trigger if exists t15_theme_machine on public.kiosk_machine_controls;
create trigger t15_theme_machine before insert or update of theme_id, machine_id on public.kiosk_machine_controls
  for each row execute function private.kiosk_controls_theme_guard();

grant insert (theme_id) on table public.kiosk_machine_controls to authenticated;
grant update (theme_id) on table public.kiosk_machine_controls to authenticated;

-- -----------------------------------------------------------------------------
-- Publika bucketen för automatens bilder (automaten hämtar utan inloggning). Inga policyer för
-- klienter: bara servern laddar upp, med systemnyckeln.
-- -----------------------------------------------------------------------------
do $$
begin
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise notice 'Schemat storage saknas: bucket kiosk-media skapas inte.';
    return;
  end if;

  insert into storage.buckets (id, name, public)
  values ('kiosk-media', 'kiosk-media', true)
  on conflict (id) do nothing;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'storage' and table_name = 'buckets' and column_name = 'file_size_limit'
  ) then
    execute $q$update storage.buckets
      set file_size_limit = 3145728,
          allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp']
      where id = 'kiosk-media'$q$;
  end if;
end
$$;
