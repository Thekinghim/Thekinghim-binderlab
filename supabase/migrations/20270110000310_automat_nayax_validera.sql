-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 3b: validera nayax_transactions_status_check_v2 och ta
-- bort den gamla kontrollen (som inte tillåter 'kiosk'). Se 20270110000290_automat_nayax_kontroll.sql.
--
-- VALIDATE tar SHARE UPDATE EXCLUSIVE: läsning, import och avstämning fortsätter medan tabellen
-- gås igenom. Borttagningen är bara katalogen (inget genomgående av tabellen).
-- =============================================================================

set lock_timeout = '5s';

alter table public.nayax_transactions validate constraint nayax_transactions_status_check_v2;
alter table public.nayax_transactions drop constraint if exists nayax_transactions_status_check;

reset lock_timeout;
