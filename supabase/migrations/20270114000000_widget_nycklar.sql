-- =============================================================================
-- Widgetnycklar: en personlig nyckel som en widget på telefonens hemskärm (iPhone, appen
-- Scriptable) använder för att hämta dagens försäljning från GET /api/widget/v1/idag.
--
-- - private.widget_tokens: en rad per nyckel. Bara nyckelns sha256 sparas (och de första
--   tecknen, så att ägaren känner igen den); själva nyckeln visas en gång när den skapas.
-- - Ligger i schemat private: ingen klientroll kan läsa eller skriva. Servern skapar, spärrar
--   och läser raderna efter att ha kontrollerat rollen (ägare och admin skapar; varje anrop
--   kontrollerar att personen fortfarande får se kronor i organisationen, som inte är en demo).
-- - En spärrad nyckel förblir spärrad (triggern nedan); raderna raderas inte.
-- =============================================================================

set lock_timeout = '5s';

create table if not exists private.widget_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null,
  label text not null default '' check (char_length(label) <= 60),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text not null check (token_prefix ~ '^[A-Za-z0-9_-]{4,16}$'),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

create index if not exists widget_tokens_owner_idx
  on private.widget_tokens (organization_id, user_id, created_at desc);

comment on table private.widget_tokens is
  'Personliga nycklar för telefonens widget (GET /api/widget/v1/idag). Bara sha256 av nyckeln sparas. Skrivs och läses av servern efter rollkontroll; ingen klientroll har åtkomst.';

revoke all on table private.widget_tokens from public, anon, authenticated, service_role;

-- En spärrad nyckel kan inte öppnas igen, och nyckeln, organisationen och personen ändras aldrig.
create or replace function private.widget_tokens_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.token_hash is distinct from old.token_hash
     or new.token_prefix is distinct from old.token_prefix
     or new.organization_id is distinct from old.organization_id
     or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at then
    raise exception 'En widgetnyckel kan inte ändras, bara spärras.' using errcode = 'P0001';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'En spärrad widgetnyckel förblir spärrad.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function private.widget_tokens_guard() from public, anon, authenticated;

drop trigger if exists t10_guard on private.widget_tokens;
create trigger t10_guard before update on private.widget_tokens
  for each row execute function private.widget_tokens_guard();
