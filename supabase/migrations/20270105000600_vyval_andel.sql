-- =============================================================================
-- Vyknappen "Visa butikernas andel" följer personen, inte webbläsaren.
--
-- Ägaren såg 27,9 % marginal på datorn och 41,8 % på telefonen: valet sparades bara i en
-- kaka per webbläsare (binderlab-andel), så datorn visade marginalen efter butikernas andel
-- och telefonen före. Nu sparas valet på personens profil och gäller på alla enheter;
-- kakan är bara en snabb kopia (src/components/shell/store-share-sync.tsx).
--
-- profiles.store_share_view (boolean | null): null = inget valt (kakan eller standardläget
-- av gäller), true = efter butikernas andel, false = före. Bara personen själv ändrar sin
-- egen rad (profiles_update låter ägare och admin ändra andras profiler, t.ex. namnet; en
-- trigger stoppar det för just den här kolumnen, som för notisen vid försäljning).
--
-- Allt är additivt: en ny kolumn, kolumnrättigheten och en trigger.
-- =============================================================================

alter table public.profiles
  add column store_share_view boolean;

comment on column public.profiles.store_share_view is
  'Vyknappen Visa butikernas andel: true = efter andelen, false = före, null = inget valt. Bara personen själv.';

grant update (display_name, locale, weekly_summary, sale_push_since, sale_push_quiet, store_share_view)
  on table public.profiles to authenticated;

-- Bara personen själv sätter sitt val (insert eller update). Systemjobb och migreringar
-- (inte authenticated) går förbi.
create function private.guard_store_share_view()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.store_share_view is null then
      return new;
    end if;
  elsif new.store_share_view is not distinct from old.store_share_view then
    return new;
  end if;
  if new.user_id is distinct from (select auth.uid()) then
    raise exception 'Bara personen själv kan ändra sitt val av butikernas andel.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger t10_guard_store_share_view before insert or update on public.profiles
  for each row execute function private.guard_store_share_view();

revoke all on all functions in schema private from public;
