-- =============================================================================
-- Binderlab Automat: validerar händelsernas nya typkontroll (kiosk_events_kind_check_v2, lagd
-- som NOT VALID i 20270112000000_automat_halsa.sql) och tar bort den gamla, så att
-- price_changed, product_changed och ota_* kan sparas. Validerar också loggens typkontroll
-- (kiosk_actions_kind_check, NOT VALID i 20270112000100_automat_kommandon.sql). Valideringen tar bara ett
-- SHARE UPDATE EXCLUSIVE-lås (skrivningar fortsätter medan tabellen gås igenom).
--
-- Får köras om (validate på en redan giltig kontroll gör ingenting; drop … if exists).
-- =============================================================================

set lock_timeout = '5s';

alter table public.kiosk_events validate constraint kiosk_events_kind_check_v2;
alter table public.kiosk_events drop constraint if exists kiosk_events_kind_check;
alter table public.kiosk_actions validate constraint kiosk_actions_kind_check;
