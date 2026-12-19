-- =============================================================================
-- Platsdelning direkt i Binderlab ("Var är vi", /plats), utan någon annan app: telefonens
-- webbläsare skickar platsen medan Binderlab är öppet, inloggad som personen själv.
--
-- - private.location_sharing: en rad per person som har GODKÄNT att dela sin plats (med
--   texten personen godkände). Bara då sparas personens plats (private.member_locations,
--   bara den senaste). Man ser bara andra om man själv delar (ömsesidigt godkännande).
--   Slutar man dela raderas båda raderna.
-- - member_locations får riktning och fart (pilen och "kör, 50 km/h" på kartan).
-- - private.location_tokens (nycklarna för appen OwnTracks) tas bort: ingen extra app.
-- - Ligger i schemat private: ingen klientroll kan läsa eller skriva. Servern kontrollerar
--   rollen (ägare och admin) innan något läses eller skrivs.
-- =============================================================================

set lock_timeout = '5s';

create table if not exists private.location_sharing (
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null,
  started_at timestamptz not null default now(),
  consent_text text not null check (char_length(consent_text) between 10 and 1000),
  primary key (organization_id, user_id)
);

comment on table private.location_sharing is
  'Personer som delar sin plats på /plats (Var är vi). Bara servern har åtkomst.';

revoke all on table private.location_sharing from public, anon, authenticated, service_role;

drop table if exists private.location_tokens;

alter table private.member_locations
  add column if not exists heading_deg integer check (heading_deg is null or heading_deg between 0 and 359),
  add column if not exists speed_kmh integer check (speed_kmh is null or speed_kmh between 0 and 400);
drop function if exists private.location_tokens_guard();

-- Platser som skickades via OwnTracks hör inte till någon som delar på det nya sättet.
delete from private.member_locations;
