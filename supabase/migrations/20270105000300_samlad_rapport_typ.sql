-- =============================================================================
-- Samlad butiksrapport (en rapport till butiksägaren för alla dess butiker): ny rapporttyp.
-- Bara ett tillägg i enumen; ett nytt enumvärde ligger i en egen fil (det kan inte användas
-- i samma transaktion som det läggs till). Kolumnerna kommer i 20270105000500.
-- =============================================================================

alter type public.report_kind add value if not exists 'store_group_statement';
