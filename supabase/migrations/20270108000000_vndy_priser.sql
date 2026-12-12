-- =============================================================================
-- Priser i Vndy från Binderlab (src/server/vndy/price-set.ts, docs/vndy-api.md "Priser")
--
-- Ägaren eller admin sätter försäljningspriset för en vara i en Vndy-automat på automatens
-- sida (fliken Lager, "Priser i Vndy"). Alla synliga fack med varan får priset. Upp till
-- 1000 kr skrivs fackets pris (PUT …/slots/{n}/price), över 1000 kr går det via planogrammets
-- utkast (bara när utkastet är tomt).
--
-- * public.vndy_price_changes: loggen. En rad per ändring: vem, när, automaten, varan, det nya
--   priset, vägen och facken med gammalt och nytt pris och utfallet per fack
--   ([{slotNo, from, to, ok, after, error}]). Har priser: bara ägare och admin läser. Bara
--   servern skriver (systemrollen).
--
-- Får köras om.
-- =============================================================================

create table if not exists public.vndy_price_changes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  machine_id uuid not null,
  product_id text not null check (char_length(product_id) between 1 and 120),
  product_name text check (product_name is null or char_length(product_name) <= 200),
  price_ore bigint not null check (price_ore between 1 and 100000000),
  route text not null check (route in ('slot', 'planogram')),
  -- Facken: [{slotNo, from, to, ok, after, error}] (öre).
  lanes jsonb not null default '[]'::jsonb check (jsonb_typeof(lanes) = 'array'),
  status text not null check (status in ('pending', 'ok', 'partial', 'failed')),
  error text check (error is null or char_length(error) <= 300),
  actor_id uuid references auth.users (id) on delete set null,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  check (status not in ('partial', 'failed') or error is not null)
);

comment on table public.vndy_price_changes is
  'Varje prisändring i en Vndy-automat från Binderlab: vem, när, varan, facken med gammalt och nytt pris och utfallet. Bara ägare och admin läser.';
comment on column public.vndy_price_changes.product_id is 'Varan i Vndy (productId).';
comment on column public.vndy_price_changes.price_ore is 'Det nya priset (öre).';
comment on column public.vndy_price_changes.route is
  'slot (fackets pris, upp till 1000 kr) eller planogram (planogrammets utkast, över 1000 kr).';
comment on column public.vndy_price_changes.lanes is
  'Facken: [{slotNo, from, to, ok, after, error}], from/to/after i öre. after = priset när facken lästes efteråt.';
comment on column public.vndy_price_changes.status is
  'pending (skickas), ok, partial (en del av facken) eller failed.';
comment on column public.vndy_price_changes.actor_id is 'Användaren som ändrade priset.';

create index if not exists vndy_price_changes_machine_idx
  on public.vndy_price_changes (organization_id, machine_id, created_at desc);

alter table public.vndy_price_changes alter column organization_id set statistics 0;
drop trigger if exists t00_forbid_org_change on public.vndy_price_changes;
drop trigger if exists t20_stamp_insert on public.vndy_price_changes;
drop trigger if exists t20_stamp_update on public.vndy_price_changes;
create trigger t00_forbid_org_change before update on public.vndy_price_changes
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.vndy_price_changes
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.vndy_price_changes
  for each row execute function private.stamp_update();

alter table public.vndy_price_changes enable row level security;
revoke all on table public.vndy_price_changes from anon, authenticated, service_role;
grant select on table public.vndy_price_changes to authenticated;
grant select, insert, update on table public.vndy_price_changes to service_role;

-- Priser: bara ägare och admin läser. Ingen skrivning som användare.
drop policy if exists vndy_price_changes_select on public.vndy_price_changes;
create policy vndy_price_changes_select on public.vndy_price_changes
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
