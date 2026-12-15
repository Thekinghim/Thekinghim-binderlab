-- Vndy: pack som inte kom ut (NEEDS_REFUND).
--
-- Ett köp med NEEDS_REFUND räknas bara med de utlämnade packen (docs/vndy-api.md). Order som
-- redan skapats för ett pack som inte kom ut rättas av servern (src/server/vndy/import.ts):
-- ordern räknas inte i intäkten (test_purchase_at, samma mekanism som testköp och återbetalda
-- köp) och dess försäljning tas tillbaka i saldot med en ny rad (stock_events 'adjustment' +1,
-- källan 'vndy', samma tid som försäljningen). Kommer packet ut ändå (Vndy sätter DISPENSED)
-- ångras rättelsen på samma sätt (test_purchase_at null, 'adjustment' −1).
--
--   vndy_order_products.not_delivered_at   när servern rättade ordern (null = packet kom ut).
--                                          Bara servern skriver (ingen klient har skrivrätt
--                                          på tabellen, se 20270105005100_vndy.sql).
--
-- Bara tillägg; får köras om.

alter table public.vndy_order_products add column if not exists not_delivered_at timestamptz;

comment on column public.vndy_order_products.not_delivered_at is
  'NEEDS_REFUND: packet kom inte ut, ordern räknas inte (testköp) och försäljningen är återförd i saldot. Sätts bara av servern.';

-- Rättelsen i saldot: källan 'vndy' får nu också stå på en återföring av en försäljning
-- (adjustment +1 när packet inte kom ut, −1 när det kom ut ändå), alltid med noteringen
-- "Vndy: packet kom …". Klientroller kan fortfarande inte skriva source (t06_client_source).
alter table public.stock_events
  drop constraint if exists stock_events_source_check,
  add constraint stock_events_source_check
    check (
      source is null
      or (source = 'awish' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
      or (source = 'vndy' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
      or (source = 'vndy' and kind = 'adjustment' and quantity = 1
          and note like 'Vndy: packet kom %')
    );

comment on column public.stock_events.source is
  'Inventeringens källa: null = registrerad i Binderlab, ''awish'' = Awish-synken (count, eller adjustment = Awish-påfyllning ur vårt lager), ''vndy'' = Vndys fack (count, adjustment < 0 = Vndy-påfyllning ur vårt lager, eller adjustment ±1 med noteringen "Vndy: packet kom …" = försäljning återförd när ett pack inte kom ut, NEEDS_REFUND).';
