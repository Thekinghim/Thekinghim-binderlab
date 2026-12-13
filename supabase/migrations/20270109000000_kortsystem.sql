-- =============================================================================
-- Kortsystem: vilket system som drar pengarna i automaten och betalar ut dem.
--
-- Två system används: Nayax (kortläsaren, standard) och Loomis Pay (kortterminal). Varje
-- automat har ett kortsystem (machines.payment_provider) och varje utbetalning kommer från
-- ett (payouts.provider), så att Ekonomi kan visa sålt och inkommet per system.
--
--   'nayax'   Nayax (standard, allt som finns i dag)
--   'loomis'  Loomis Pay
--
-- Alla befintliga automater och utbetalningar blir 'nayax' (standardvärdet): inget ändras
-- förrän en automat sätts till Loomis. En utbetalning från Loomis får ingen uträkning under
-- Pengar → Utbetalningar (den kedjan gäller Nayax) och stäms inte av mot Nayax försäljning.
--
-- payouts_guard (t10_guard) gäller ändringar; en ny kolumn med standardvärde rör inga rader.
-- RLS och rättigheter oförändrade (tabellernas befintliga policyer gäller).
--
-- Idempotent (if not exists): filen får köras för hand i produktionen före koden och sedan en
-- gång till av migreringsskriptet.
--
-- Säkert medan den gamla koden kör: den läser kolumnerna med namn och skriver inte de nya
-- (standardvärdet 'nayax' gäller).
-- =============================================================================

alter table public.machines
  add column if not exists payment_provider text not null default 'nayax'
    constraint machines_payment_provider_check check (payment_provider in ('nayax', 'loomis'));

comment on column public.machines.payment_provider is
  'Kortsystemet som drar pengarna i automaten: nayax (standard) eller loomis (Loomis Pay).';

alter table public.payouts
  add column if not exists provider text not null default 'nayax'
    constraint payouts_provider_check check (provider in ('nayax', 'loomis'));

comment on column public.payouts.provider is
  'Kortsystemet som betalade ut: nayax (standard) eller loomis (Loomis Pay).';

create index if not exists payouts_provider_idx on public.payouts (organization_id, provider, period_end)
  where archived_at is null;
