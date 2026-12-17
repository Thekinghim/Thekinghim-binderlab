-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 3a: nayax_transactions.status 'kiosk' (kontrollen).
--
-- 'kiosk': Nayax-köpet låg i automatens försäljningsfönster (ingen order från Nayax; ordern kommer
-- från automaten, order_id pekar på den om automaten skickade Nayax transaktions-id). Se
-- src/server/nayax/reconcile.ts (KIOSK_SELLS) och 20270110000300_automat_forsaljning.sql.
--
-- Den nya kontrollen läggs till NOT VALID i en egen liten migrering (samma mönster som
-- stock_events_source_check_v2 i 20270110000200/0210): ACCESS EXCLUSIVE-låset som "add
-- constraint" tar släpps när filen committas, utan att tabellen gås igenom. Valideringen
-- (SHARE UPDATE EXCLUSIVE: Nayax-importen och avstämningen fortsätter under genomgången) och
-- borttagningen av den gamla kontrollen görs i 20270110000310_automat_nayax_validera.sql. Den
-- nya regeln är strikt lösare än den gamla, så valideringen kan inte misslyckas.
-- =============================================================================

set lock_timeout = '5s';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.nayax_transactions'::regclass
      and conname = 'nayax_transactions_status_check_v2'
  ) then
    alter table public.nayax_transactions
      add constraint nayax_transactions_status_check_v2 check (
        status in ('pending', 'unmapped', 'matched_awish', 'replaced_gap', 'created', 'refunded', 'kiosk')
      ) not valid;
  end if;
end
$$;

reset lock_timeout;
