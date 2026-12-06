-- =============================================================================
-- Samlad butiksrapport: mottagaren är butiksägarens bolag (kontakt och fakturaadress i
-- public.store_owners). Ny mottagartyp, i en egen fil som 20270105000300. Bara tillägg.
-- =============================================================================

alter type public.report_recipient_kind add value if not exists 'store_group';
