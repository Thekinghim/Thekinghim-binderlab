-- =============================================================================
-- Utlägg och önskade pengar till partnern (Pengar → Utbetalningar).
--
-- kind 'outlay':  partnern har betalt något åt företaget (t.ex. swishat en kund vars vara
--                 inte kom ut). Företaget ska betala tillbaka beloppet.
-- kind 'request': partnern behöver pengar senast en dag. Det är ingen ny skuld: det tas från
--                 pengarna för varorna. amount_max_ore = övre gränsen när beloppet är ett spann.
--
-- Rader räknas aldrig in i försäljning, vinst eller utbetalningarnas fördelning. En rad
-- arkiveras, raderas aldrig. Bara ägare och admin läser och skriver; ändringar loggas.
-- Bara tillägg: ingen befintlig kod läser tabellen.
-- =============================================================================

create table public.partner_advances (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  kind text not null check (kind in ('outlay', 'request')),
  title text not null check (char_length(btrim(title)) between 1 and 200),
  note text check (char_length(note) <= 500),
  amount_ore bigint not null check (amount_ore between 1 and 10000000000),
  amount_max_ore bigint check (amount_max_ore <= 10000000000),
  happened_on date not null,
  due_on date,
  paid_ore bigint not null default 0,
  paid_on date,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  check (amount_max_ore is null or (kind = 'request' and amount_max_ore > amount_ore)),
  check (paid_ore between 0 and coalesce(amount_max_ore, amount_ore)),
  check ((paid_ore = 0) = (paid_on is null))
);

comment on table public.partner_advances is
  'Partnerns utlägg att betala tillbaka och pengar partnern behöver senast en dag.';

create index partner_advances_org_idx
  on public.partner_advances (organization_id, happened_on)
  where archived_at is null;

create trigger t00_forbid_org_change before update on public.partner_advances
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.partner_advances
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.partner_advances
  for each row execute function private.stamp_update();
create trigger t90_audit after insert or update or delete on public.partner_advances
  for each row execute function private.audit();

alter table public.partner_advances enable row level security;
alter table public.partner_advances alter column organization_id set statistics 0;
revoke all on table public.partner_advances from anon, authenticated, service_role;
grant select, insert, update on table public.partner_advances to authenticated;
grant select, insert, update on table public.partner_advances to service_role;

create policy partner_advances_select on public.partner_advances
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy partner_advances_insert on public.partner_advances
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
create policy partner_advances_update on public.partner_advances
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
