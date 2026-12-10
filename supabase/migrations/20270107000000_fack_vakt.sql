-- =============================================================================
-- Fackvakt för Vndy: kapacitet och räknestatus per fack, historik per fack
-- (src/server/vndy/lane-settings.ts, src/server/vndy/lane-model.ts, docs/vndy-api.md)
--
-- * public.vndy_lane_settings: Binderlabs egna uppgifter per fack i en Vndy-automat:
--   kapaciteten (hur många pack som får plats) och räknestatusen ('raknat', 'uppskattat',
--   'behover_raknas'). Vndy vet inte kapaciteten, så den sätts här och används av Fyll på
--   ("Fullt", "ta med N st"). Inga kronor. Ägare, admin och påfyllare skriver; läsaren läser.
--   Nyckeln är Binderlabs automat och facknumret, så att uppgifterna finns kvar om automaten
--   kopplas om i Vndy.
-- * public.vndy_lane_events: historiken per fack. Vid varje läsning jämförs facken med förra
--   läsningen och ändringar sparas: vara, pris, dold, tillgänglig, borttaget fack, stora
--   oförklarade hopp i antalet, och köp som Vndy markerat NEEDS_REFUND. Vanliga köp sparas
--   inte. Källan: 'binderlab' (vår sändning), 'kop' (ett köp) eller 'utanfor' (ändrat i Vndy
--   av någon annan). Har priser: bara ägare och admin läser. Bara servern skriver.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Kapacitet och räknestatus per fack
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_lane_settings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_no integer not null check (slot_no between 0 and 10000),
  capacity integer check (capacity is null or capacity between 1 and 999),
  count_status text check (count_status is null
                           or count_status in ('raknat', 'uppskattat', 'behover_raknas')),
  count_status_at timestamptz,
  count_status_by uuid references auth.users (id) on delete set null,
  count_reason text check (count_reason is null
                           or count_reason in ('manuell', 'inventering', 'needs_refund')),
  count_trade_no text check (count_trade_no is null or char_length(count_trade_no) <= 120),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, slot_no),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

comment on table public.vndy_lane_settings is
  'Binderlabs uppgifter per fack i en Vndy-automat: kapacitet (pack som får plats) och räknestatus. Inga kronor.';
comment on column public.vndy_lane_settings.slot_no is 'Facknumret i Vndy.';
comment on column public.vndy_lane_settings.capacity is
  'Pack som får plats i facket (1–999). null = okänd: Fyll på säger aldrig "fullt".';
comment on column public.vndy_lane_settings.count_status is
  'raknat (räknat exakt), uppskattat (ungefärligt antal) eller behover_raknas. null = ingen status.';
comment on column public.vndy_lane_settings.count_status_at is 'När räknestatusen ändrades (sätts av databasen).';
comment on column public.vndy_lane_settings.count_status_by is
  'Vem som ändrade räknestatusen (sätts av databasen; null = servern).';
comment on column public.vndy_lane_settings.count_reason is
  'Varför statusen sattes: manuell, inventering eller needs_refund (köpet blev inte helt utlämnat).';
comment on column public.vndy_lane_settings.count_trade_no is 'Köpet (tradeNo) som gjorde att facket behöver räknas.';

-- Räknestatusens tid och person sätts av databasen när statusen ändras (ingen klient kan
-- skriva någon annans namn).
create or replace function private.vndy_lane_settings_status() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' or new.count_status is distinct from old.count_status
     or new.count_reason is distinct from old.count_reason then
    new.count_status_at := case when new.count_status is null then null else now() end;
    new.count_status_by := case when new.count_status is null then null else auth.uid() end;
  else
    new.count_status_at := old.count_status_at;
    new.count_status_by := old.count_status_by;
  end if;
  if new.count_status is distinct from 'behover_raknas' then
    new.count_trade_no := null;
  end if;
  return new;
end
$$;

create trigger t00_forbid_org_change before update on public.vndy_lane_settings
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.vndy_lane_settings
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.vndy_lane_settings
  for each row execute function private.stamp_update();
create trigger t30_count_status before insert or update on public.vndy_lane_settings
  for each row execute function private.vndy_lane_settings_status();
create trigger t90_audit after insert or update or delete on public.vndy_lane_settings
  for each row execute function private.audit();

alter table public.vndy_lane_settings alter column organization_id set statistics 0;
alter table public.vndy_lane_settings enable row level security;
revoke all on table public.vndy_lane_settings from anon, authenticated, service_role;
grant select on table public.vndy_lane_settings to authenticated;
-- Tid och person för statusen sätts av triggern ovan; vid ändring bara kapacitet och status.
grant insert on table public.vndy_lane_settings to authenticated;
grant update (capacity, count_status, count_reason) on table public.vndy_lane_settings to authenticated;
grant select, insert, update on table public.vndy_lane_settings to service_role;

-- Läsaren ser kapaciteten och statusen (inga belopp). Butiker och butikspåfyllare ser inget.
create policy vndy_lane_settings_select on public.vndy_lane_settings for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'refiller', 'viewer'))));
create policy vndy_lane_settings_insert on public.vndy_lane_settings for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'refiller'))));
create policy vndy_lane_settings_update on public.vndy_lane_settings for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'refiller'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'refiller'))));

-- -----------------------------------------------------------------------------
-- Historik per fack
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_lane_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  source_machine_id uuid not null,
  slot_no integer not null check (slot_no between 0 and 10000),
  kind text not null check (kind in ('vara', 'pris', 'dold', 'tillganglig', 'antal', 'nytt',
                                     'borttaget', 'kop_avbrutet')),
  source text not null check (source in ('binderlab', 'kop', 'utanfor')),
  old_product_id text check (old_product_id is null or char_length(old_product_id) <= 120),
  new_product_id text check (new_product_id is null or char_length(new_product_id) <= 120),
  old_name text check (old_name is null or char_length(old_name) <= 200),
  new_name text check (new_name is null or char_length(new_name) <= 200),
  old_price_ore bigint check (old_price_ore is null or old_price_ore between 0 and 100000000),
  new_price_ore bigint check (new_price_ore is null or new_price_ore between 0 and 100000000),
  old_flag boolean,
  new_flag boolean,
  old_quantity integer check (old_quantity is null or old_quantity between 0 and 100000),
  new_quantity integer check (new_quantity is null or new_quantity between 0 and 100000),
  explained_units integer check (explained_units is null or explained_units between -100000 and 100000),
  -- Vår sändning (vndy_pushes.id). Ingen främmande nyckel: id:t finns innan raden sparas.
  push_id uuid,
  trade_no text check (trade_no is null or char_length(trade_no) <= 120),
  prev_read_at timestamptz,
  read_at timestamptz not null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict
);

comment on table public.vndy_lane_events is
  'Historik per Vndy-fack: ändrad vara, pris, dold, tillgänglig, borttaget fack, stora hopp i antalet och avbrutna köp. Vanliga köp sparas inte.';
comment on column public.vndy_lane_events.kind is
  'vara, pris, dold, tillganglig, antal (oförklarat hopp eller vår sändning), nytt (nytt fack), borttaget, kop_avbrutet (NEEDS_REFUND).';
comment on column public.vndy_lane_events.source is
  'binderlab (vår sändning), kop (ett köp) eller utanfor (ändrat i Vndy av någon annan).';
comment on column public.vndy_lane_events.old_flag is 'Före: dold (kind dold) eller tillgänglig (kind tillganglig).';
comment on column public.vndy_lane_events.new_flag is 'Efter: dold (kind dold) eller tillgänglig (kind tillganglig).';
comment on column public.vndy_lane_events.explained_units is
  'Antal: pack som köpen (och vår sändning) förklarar mellan läsningarna.';
comment on column public.vndy_lane_events.push_id is 'Vår sändning (vndy_pushes.id) som ändrade antalet.';
comment on column public.vndy_lane_events.trade_no is 'Köpet (tradeNo) för kop_avbrutet.';
comment on column public.vndy_lane_events.prev_read_at is 'Förra läsningen som ändringen jämförs med.';
comment on column public.vndy_lane_events.read_at is 'Läsningen där ändringen syntes.';

create index if not exists vndy_lane_events_slot_idx
  on public.vndy_lane_events (organization_id, source_machine_id, slot_no, read_at desc);
-- En sändning räknas bara en gång per fack.
create unique index if not exists vndy_lane_events_push_slot
  on public.vndy_lane_events (organization_id, push_id, slot_no) where push_id is not null;

create trigger t00_forbid_org_change before update on public.vndy_lane_events
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.vndy_lane_events
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.vndy_lane_events
  for each row execute function private.stamp_update();

alter table public.vndy_lane_events alter column organization_id set statistics 0;
alter table public.vndy_lane_events enable row level security;
revoke all on table public.vndy_lane_events from anon, authenticated, service_role;
grant select on table public.vndy_lane_events to authenticated;
-- Servern skriver; gamla rader tas bort efter en tid (src/server/vndy/stock.ts).
grant select, insert, update, delete on table public.vndy_lane_events to service_role;

-- Priser finns i historiken: bara ägare och admin.
create policy vndy_lane_events_select on public.vndy_lane_events for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
