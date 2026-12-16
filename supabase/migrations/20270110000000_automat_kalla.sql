-- =============================================================================
-- Binderlab Automat ("Egen app"): ny typ av datakälla 'kiosk'.
--
-- Datakällan "Egen app" håller våra egna automater med Binderlabs app: enheten kopplas med
-- en engångskod och signerar varje anrop med sin egen nyckel (ECDSA P-256). Se
-- 20270110000100_automat_enheter.sql och docs/automat-api.md.
--
-- Egen migrering: ett nytt enum-värde kan inte användas i samma transaktion som det läggs
-- till i (nästa migrering använder det). Värdet läggs sist, samma ordning som i
-- src/db/schema.ts.
-- =============================================================================

alter type public.data_source_provider add value if not exists 'kiosk';
