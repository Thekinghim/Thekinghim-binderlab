-- =============================================================================
-- Automatens utseende: ett tredje utseende, 'vndy' (Vndys breda spiralautomat med glasfront,
-- 6 hyllor × 10 fack, i vår svarta stjärndekor). Bara bilden av automaten (MachineGlyph).
--
--   'stjarnor'  svart kiosk med gula stjärnor och blå strålar (standard)
--   'gul'       gul kiosk med vit blixt
--   'vndy'      Vndy-automat med glasfront (60 fack), sidopanel med skärm och vårt ordmärke
--
-- Ingen data sätts här. Vid driftsättning: sätt Vndy-automaten (BL-005, Söt och salt Kungälv)
-- till 'vndy' för hand.
--
-- Idempotent: villkoret tas bort och läggs till igen. Säkert medan den gamla koden kör: den
-- läser bara 'stjarnor' och 'gul' (okänt värde ritas som 'stjarnor').
-- =============================================================================

alter table public.machines drop constraint if exists machines_appearance_check;

alter table public.machines
  add constraint machines_appearance_check check (appearance in ('stjarnor', 'gul', 'vndy'));

comment on column public.machines.appearance is
  'Automatens utseende: stjarnor (svart med stjärnor, standard), gul eller vndy (glasfront, 60 fack). null = stjarnor.';
