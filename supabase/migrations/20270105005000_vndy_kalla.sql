-- =============================================================================
-- Vndy som automatplattform: ny typ av datakälla 'vndy'.
--
-- Datakällan "Vndy" håller automaterna, köpen och facken från Vndys integrations-API
-- (https://api.vndy.se/api/v1, en token per kund). Se 20270105005100_vndy.sql och
-- docs/vndy-api.md.
--
-- Egen migrering: ett nytt enum-värde kan inte användas i samma transaktion som det läggs
-- till i (nästa migrering använder det). Värdet läggs sist, samma ordning som i
-- src/db/schema.ts.
-- =============================================================================

alter type public.data_source_provider add value if not exists 'vndy';
