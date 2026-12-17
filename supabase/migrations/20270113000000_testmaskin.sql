-- =============================================================================
-- Testmaskin: en automat som bara används för att testa (den kan stå i en butik men säljer
-- inget på riktigt).
--
-- machines.is_test = true betyder:
--   * larmar aldrig (offline, gammal data, tomt) och står aldrig under Kräver åtgärd,
--   * räknas inte som i drift, inte i vinstlistan, förlorad vinst per dag eller Fyll på,
--   * försäljning som ändå sker sparas som vanligt och syns på automatens egen sida.
--
-- Bara ägare och admin får ändra den (machines_update gäller redan, RLS oförändrad).
-- Ändringen loggas av den befintliga t90_audit på public.machines.
--
-- Idempotent (if not exists): filen får köras flera gånger.
-- Säkert medan den gamla koden kör: den läser kolumnerna med namn och skriver inte den nya
-- (standardvärdet false gäller).
-- =============================================================================

alter table public.machines
  add column if not exists is_test boolean not null default false;

comment on column public.machines.is_test is
  'Testmaskin: larmar inte och räknas inte i försäljning, drift eller påfyllning.';
