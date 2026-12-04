-- =============================================================================
-- Saknade köp från saldot: ny typ av datakälla 'awish_stock_gap'.
--
-- Datakällan "Saknade köp (från saldot)" håller de preliminära order som Awish-synken
-- skapar när Awish saldo i en automat sjunker mer än Awish orderlista förklarar (Awish
-- har missat att registrera köp). Se 20270104000100_saknade_kop.sql och docs/berakningar.md.
--
-- Egen migrering: ett nytt enum-värde kan inte användas i samma transaktion som det
-- läggs till i (nästa migrering använder det). Värdet läggs sist, samma ordning som i
-- src/db/schema.ts.
-- =============================================================================

alter type public.data_source_provider add value if not exists 'awish_stock_gap';
