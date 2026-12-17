-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 2a: stock_events.source 'kiosk' (kontrollen).
--
-- Den nya kontrollen läggs till NOT VALID i en egen migrering. Driftsättningen kör varje fil
-- som en transaktion, så ACCESS EXCLUSIVE-låset som "add constraint" tar släpps när den här
-- lilla filen committas, utan att tabellen gås igenom. Valideringen (SHARE UPDATE EXCLUSIVE:
-- försäljning och påfyllningar fortsätter under genomgången) och borttagningen av den gamla
-- kontrollen görs i 20270110000210_automat_lager.sql.
-- =============================================================================

set lock_timeout = '5s';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.stock_events'::regclass and conname = 'stock_events_source_check_v2'
  ) then
    alter table public.stock_events
      add constraint stock_events_source_check_v2
        check (
          source is null
          or (source = 'awish' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
          or (source = 'vndy' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
          or (source = 'kiosk' and (kind in ('count', 'waste') or (kind = 'adjustment' and quantity < 0)))
        ) not valid;
  end if;
end
$$;

