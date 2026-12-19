-- =============================================================================
-- Platsdelning ("Var är vi", /plats): ägare och admin kan dela sin plats med varandra i
-- realtid. Telefonen skickar platsen med den fria appen OwnTracks (även när telefonen är låst)
-- till POST /api/plats/v1/owntracks.
--
-- - private.location_tokens: personliga nycklar för OwnTracks. Bara sha256 sparas; själva
--   nyckeln finns bara i inställningslänken som visas en gång. En spärrad nyckel förblir
--   spärrad. Högst en aktiv nyckel per person och organisation.
-- - private.member_locations: bara den SENASTE platsen per person (ingen historik). Raden
--   raderas när personen slutar dela.
-- - Ligger i schemat private: ingen klientroll kan läsa eller skriva. Servern kontrollerar
--   rollen (ägare och admin) innan något läses eller skrivs.
-- =============================================================================

set lock_timeout = '5s';

create table if not exists private.location_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text not null check (token_prefix ~ '^[A-Za-z0-9_-]{4,16}$'),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

create unique index if not exists location_tokens_one_active
  on private.location_tokens (organization_id, user_id) where revoked_at is null;

comment on table private.location_tokens is
  'Personliga nycklar för platsdelning (OwnTracks, POST /api/plats/v1/owntracks). Bara sha256 sparas. Bara servern har åtkomst.';

revoke all on table private.location_tokens from public, anon, authenticated, service_role;

create or replace function private.location_tokens_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.token_hash is distinct from old.token_hash
     or new.token_prefix is distinct from old.token_prefix
     or new.organization_id is distinct from old.organization_id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception 'En platsnyckel kan inte ändras, bara spärras.' using errcode = 'P0001';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'En spärrad platsnyckel förblir spärrad.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function private.location_tokens_guard() from public, anon, authenticated;

drop trigger if exists t10_guard on private.location_tokens;
create trigger t10_guard before update on private.location_tokens
  for each row execute function private.location_tokens_guard();

create table if not exists private.member_locations (
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  accuracy_m integer check (accuracy_m is null or accuracy_m between 0 and 100000),
  battery_pct integer check (battery_pct is null or battery_pct between 0 and 100),
  recorded_at timestamptz not null,
  received_at timestamptz not null default now(),
  primary key (organization_id, user_id)
);

comment on table private.member_locations is
  'Senaste platsen per person som delar sin plats (/plats). Ingen historik; raderas när personen slutar dela. Bara servern har åtkomst.';

revoke all on table private.member_locations from public, anon, authenticated, service_role;
