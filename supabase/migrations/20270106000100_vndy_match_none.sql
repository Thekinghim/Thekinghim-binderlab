-- Vndy: ägaren kan säga "koppla inte" om en vara (match = 'none', ingen titel).
--
-- Den automatiska kopplingen tål små stavfel (src/server/vndy/match.ts). När ägaren tar bort
-- en fel automatisk koppling sattes match till null, och nästa hämtning kopplade samma titel
-- igen. Nu sparas valet som 'none': varan kopplas aldrig automatiskt, räknas inte i Att göra
-- och är också "Inte ett kort / ignorera" för varor som dryck. match = null är fortfarande
-- "ingen titel än, koppla på namnet".

do $$
declare
  c record;
begin
  -- De två check-villkoren på match (namnen sattes av Postgres i 20270105005100_vndy.sql).
  for c in
    select con.conname
    from pg_constraint con
    where con.conrelid = 'public.vndy_products'::regclass
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) like '%match%'
  loop
    execute format('alter table public.vndy_products drop constraint %I', c.conname);
  end loop;
end
$$;

alter table public.vndy_products
  add constraint vndy_products_match_check
    check (match is null or match in ('auto', 'manual', 'none')),
  add constraint vndy_products_title_match_check
    check ((title_id is null) = (match is null or match = 'none'));

comment on column public.vndy_products.match is
  'auto = kopplad automatiskt på namnet, manual = vald av ägaren, none = ägaren valde att inte '
  'koppla varan (ingen titel, kopplas aldrig automatiskt). null = ingen titel än.';
