-- =============================================================================
-- Målandel för butikerna: pris mot kund räknas automatiskt.
--
-- Ägarens beslut: butikerna ska få en bestämd andel (t.ex. en tredjedel) av den VERKLIGA
-- vinsten (försäljning − kortavgift − vårt inköpspris). Butikens andel vid vinstdelning
-- räknas sedan 1 nov. 2026 på pris mot kund (20261226000000_kundpris_andel.sql), så appen
-- räknar pris mot kund per titel ur priset i automaten, vårt inköpspris, kortavgiften och
-- avtalets andel (src/domain/customer-price-target.ts) och skriver det på inköpspriset.
--
--   organization_settings.store_target_enabled  På/av. null = aldrig satt (= av).
--   organization_settings.store_target_bp       Andelen i bp (3333 = exakt en tredjedel).
--   machine_sale_prices                          Priset en titel säljs för i en automat,
--                                                enligt senaste läsningen från Awish
--                                                (synken var femte minut) eller ändringen
--                                                i appens "Ändra vara".
--
-- Butikerna får aldrig veta något av detta: inställningen ligger på organization_settings
-- (ägare, admin och läsare läser, ägare och admin skriver; butiksrollen och påfyllaren når
-- inte raden) och machine_sale_prices läses bara av ägare, admin och läsare (kronor, så
-- inte påfyllaren). Butiken ser som förut bara pris mot kund som summa i sin uträkning.
--
-- Ingen audit-trigger på machine_sale_prices: raden skrivs bara när priset ändras, men den
-- är en spegel av Awish och inget användare ändrar för hand. Ändringarna av pris mot kund
-- loggas på purchase_prices (t90_audit) som alla andra ändringar.
--
-- Bara tillägg. Kolumnerna är tomma tills ägaren slår på det; den gamla koden läser dem inte.
-- =============================================================================

alter table public.organization_settings
  add column store_target_enabled boolean,
  add column store_target_bp integer
    check (store_target_bp is null or store_target_bp between 100 and 9900);

comment on column public.organization_settings.store_target_enabled is
  'Målandel för butikerna på/av (pris mot kund räknas automatiskt). null = av. Visas aldrig för butiker.';
comment on column public.organization_settings.store_target_bp is
  'Butikernas andel av den verkliga vinsten i bp; 3333 = exakt en tredjedel. Visas aldrig för butiker.';

-- Samma kolumnrätt som övriga inställningar (befintliga policyer: ägare och admin skriver).
grant update (store_target_enabled, store_target_bp)
  on table public.organization_settings to authenticated;

create table public.machine_sale_prices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  title_id uuid not null,
  price_ore bigint not null check (price_ore between 1 and 100000000),
  seen_at timestamptz not null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, title_id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, title_id) references public.titles (organization_id, id)
    on delete restrict
);

comment on table public.machine_sale_prices is
  'Priset (öre, med moms) en titel säljs för i en automat, enligt Awish. Underlag för målandelen.';

create trigger t00_forbid_org_change before update on public.machine_sale_prices
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.machine_sale_prices
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.machine_sale_prices
  for each row execute function private.stamp_update();

alter table public.machine_sale_prices alter column organization_id set statistics 0;

alter table public.machine_sale_prices enable row level security;
revoke all on table public.machine_sale_prices from anon, authenticated;
grant select, insert, update on table public.machine_sale_prices to authenticated;
revoke truncate, references, trigger on table public.machine_sale_prices
  from authenticated, service_role;

create policy machine_sale_prices_select on public.machine_sale_prices
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
-- "Ändra vara" i appen körs som användaren (ägare och admin).
create policy machine_sale_prices_insert on public.machine_sale_prices
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy machine_sale_prices_update on public.machine_sale_prices
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
