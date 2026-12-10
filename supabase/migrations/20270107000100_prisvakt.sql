-- =============================================================================
-- Prisvakt för Vndy (src/server/vndy/price-guard.ts, docs/vndy-api.md)
--
-- Vid varje läsning av facken jämförs priset i varje fack med titelns inköpspris. Säljer ett
-- fack under inköpspriset, eller långt under titelns vanliga pris i de andra automaterna,
-- skapas ett larm (public.alerts, typen price_guard, nyckeln 'price_guard:<automat>:<fack>')
-- som syns på Drift och i Att göra för ägare och admin. Inget stoppas i automaten och inget
-- skrivs till Vndy.
--
-- * public.vndy_price_acks: "OK, avsiktligt". Ägaren godkänner priset för ett fack med en
--   viss vara och ett visst pris. Så länge varan och priset är samma larmar vakten inte.
--   Byts varan eller priset larmar den igen. En rad per fack (ersätts vid nytt godkännande).
--   Har priser: bara ägare och admin.
-- =============================================================================

create table if not exists public.vndy_price_acks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_no integer not null check (slot_no between 0 and 10000),
  product_id text not null check (char_length(product_id) between 1 and 120),
  price_ore bigint not null check (price_ore between 0 and 100000000),
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, slot_no),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

comment on table public.vndy_price_acks is
  'Prisvakten: "OK, avsiktligt" per Vndy-fack. Larmar inte så länge facket har samma vara och samma pris.';
comment on column public.vndy_price_acks.slot_no is 'Facknumret i Vndy.';
comment on column public.vndy_price_acks.product_id is 'Varan i Vndy när priset godkändes.';
comment on column public.vndy_price_acks.price_ore is 'Priset (öre) som godkändes.';
comment on column public.vndy_price_acks.note is 'Varför priset är avsiktligt (valfritt).';

create trigger t00_forbid_org_change before update on public.vndy_price_acks
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.vndy_price_acks
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.vndy_price_acks
  for each row execute function private.stamp_update();
create trigger t90_audit after insert or update or delete on public.vndy_price_acks
  for each row execute function private.audit();

alter table public.vndy_price_acks alter column organization_id set statistics 0;
alter table public.vndy_price_acks enable row level security;
revoke all on table public.vndy_price_acks from anon, authenticated, service_role;
grant select, insert, delete on table public.vndy_price_acks to authenticated;
grant update (product_id, price_ore, note) on table public.vndy_price_acks to authenticated;
grant select, insert, update, delete on table public.vndy_price_acks to service_role;

-- Priser: bara ägare och admin.
create policy vndy_price_acks_select on public.vndy_price_acks for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy vndy_price_acks_insert on public.vndy_price_acks for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy vndy_price_acks_update on public.vndy_price_acks for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy vndy_price_acks_delete on public.vndy_price_acks for delete to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Prisvaktens öppna larm per automat stängs med en sökning på nyckeln.
create index if not exists alerts_price_guard_open
  on public.alerts (organization_id, incident_key)
  where kind = 'price_guard' and status = 'open';
