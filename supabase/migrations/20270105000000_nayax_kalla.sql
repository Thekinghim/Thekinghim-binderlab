-- =============================================================================
-- Nayax som facit för betalda köp: ny typ av datakälla 'nayax'.
--
-- Datakällan "Nayax" håller köpen som kortläsaren (Nayax) har dragit men som Awish saknar,
-- inlästa från en exporterad fil (Nayax Core) eller från Nayax Lynx API. Se
-- 20270105000100_nayax.sql och docs/nayax.md.
--
-- Egen migrering: ett nytt enum-värde kan inte användas i samma transaktion som det läggs
-- till i (nästa migrering använder det). Värdet läggs sist, samma ordning som i
-- src/db/schema.ts.
-- =============================================================================

alter type public.data_source_provider add value if not exists 'nayax';
