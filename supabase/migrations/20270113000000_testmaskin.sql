-- =============================================================================
-- Testmaskin: en automat som bara används för att testa (den kan stå i en butik men säljer
-- inget på riktigt).
--
-- machines.is_test = true betyder:
--   * larmar aldrig (offline, gammal data, tomt) och står aldrig under Kräver åtgärd,
--   * räknas inte som i drift, inte i vinstlistan, förlorad vinst per dag eller Fyll på,
--   * köp som görs medan den är testmaskin blir testköp (orders.test_purchase_at, samma
--     regel som "Markera som testköp"): de sparas, syns i Order med etiketten "Testköp" och
--     på automatens sida, men räknas inte i intäkt, vinst, butikens andel, avräkning,
--     bokföring eller rapporter. Lagret dras som vanligt (packet har lämnat automaten).
--     Köp från tiden innan den blev testmaskin ändras inte. Ägaren kan ångra ett enskilt
--     testköp i Order.
--
-- Bara ägare och admin får ändra den (machines_update gäller redan, RLS oförändrad).
-- Ändringen loggas av den befintliga t90_audit på public.machines.
--
-- Idempotent (if not exists, create or replace, drop trigger if exists): filen får köras
-- flera gånger.
-- Säkert medan den gamla koden kör: den läser kolumnerna med namn och skriver inte den nya
-- (standardvärdet false gäller).
-- =============================================================================

alter table public.machines
  add column if not exists is_test boolean not null default false;

comment on column public.machines.is_test is
  'Testmaskin: larmar inte och räknas inte i drift eller påfyllning. Köpen blir testköp (räknas inte i försäljningen).';

-- -----------------------------------------------------------------------------
-- Köp på en testmaskin blir testköp: när ordern sparas (import, Nayax, saldot, appen) och
-- när en order utan automat kopplas till en testmaskin. En order i en stängd månad som får
-- automat i efterhand ändras inte (samma regel som set_test_purchase). Tidpunkten sätts av
-- databasen. Körs efter t10_prepare (business_date) och före AFTER-triggrarna (ersättning
-- av preliminära order och Nayax-order, försäljningshändelsen).
-- -----------------------------------------------------------------------------
create or replace function private.orders_mark_test_machine() returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if new.machine_id is null or new.test_purchase_at is not null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.machine_id is not null
       or private.is_closed_day(new.organization_id, new.business_date) then
      return new;
    end if;
  end if;
  if exists (
    select 1 from public.machines m
    where m.organization_id = new.organization_id and m.id = new.machine_id and m.is_test
  ) then
    new.test_purchase_at := now();
  end if;
  return new;
end
$$;

revoke all on function private.orders_mark_test_machine() from public;

drop trigger if exists t12_test_machine on public.orders;
create trigger t12_test_machine before insert or update of machine_id on public.orders
  for each row execute function private.orders_mark_test_machine();
