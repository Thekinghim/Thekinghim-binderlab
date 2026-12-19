-- =============================================================================
-- Platsdelning även när Binderlab är stängt ("Var är vi", /plats): iPhones inbyggda app
-- Genvägar skickar platsen i bakgrunden (automationer) till POST /api/plats/v1/genvag.
--
-- - private.location_shortcut_keys: en personlig nyckel per person (bara sha256 sparas;
--   själva nyckeln visas en gång). En spärrad nyckel förblir spärrad. Högst en aktiv.
-- - Nyckeln gäller bara medan personen har godkänt att dela (private.location_sharing) och
--   fortfarande är ägare eller admin. Slutar man dela spärras nyckeln.
-- - Ligger i schemat private: bara servern har åtkomst.
-- =============================================================================

set lock_timeout = '5s';

create table if not exists private.location_shortcut_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text not null check (token_prefix ~ '^[A-Za-z0-9_-]{4,16}$'),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

create unique index if not exists location_shortcut_keys_one_active
  on private.location_shortcut_keys (organization_id, user_id) where revoked_at is null;

comment on table private.location_shortcut_keys is
  'Personliga nycklar för iPhones Genvägar (POST /api/plats/v1/genvag). Bara sha256 sparas. Bara servern har åtkomst.';

revoke all on table private.location_shortcut_keys from public, anon, authenticated, service_role;

create or replace function private.location_shortcut_keys_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.token_hash is distinct from old.token_hash
     or new.token_prefix is distinct from old.token_prefix
     or new.organization_id is distinct from old.organization_id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception 'En genvägsnyckel kan inte ändras, bara spärras.' using errcode = 'P0001';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'En spärrad genvägsnyckel förblir spärrad.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function private.location_shortcut_keys_guard() from public, anon, authenticated;

drop trigger if exists t10_guard on private.location_shortcut_keys;
create trigger t10_guard before update on private.location_shortcut_keys
  for each row execute function private.location_shortcut_keys_guard();
