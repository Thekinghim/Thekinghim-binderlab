-- =============================================================================
-- Vndy: automater, köp och fack från Vndys integrations-API (docs/vndy-api.md).
--
-- Vndy är en egen automatplattform (inte Awish). Organisationen får en token av Vndy med
-- behörigheter per automat. Servern läser (bara GET) automaterna, facken, köpen och
-- automatens hälsa var femte minut (/api/cron/awish) och skriver bara ett facks antal
-- tillbaka när en påfyllning eller inventering registreras i appen (src/server/vndy/push.ts).
--
-- Får köras om (if not exists, create or replace, drop … if exists): en halvt körd eller
-- upprepad körning ger samma resultat.
--
-- Den här migreringen:
--
-- * En datakälla "Vndy" per organisation (unikt index). Demo: nekas som förut
--   (private.demo_forbid_integration släpper bara igenom awish_csv och manual_csv).
-- * Token i Vault: public.vndy_save_token (ägare och admin) och private.vndy_read_token
--   (bara servern). Bara de fyra sista tecknen syns i data_sources.config.vndy.token.
-- * public.vndy_link_machine (ägare och admin): kopplar Vndys automat (id, t.ex.
--   VNDY-…) till en automat i Binderlab, som "Ny automat hittad" och kön för okända
--   automater. Väntande order från automaten får automaten (trigger på source_machines).
-- * public.vndy_products: Vndys varor (product id) och titeln de räknas som. Kopplas
--   automatiskt på namnet (titel eller alias), ägaren kan välja en annan titel.
-- * public.vndy_transactions: varje köp (tradeNo) en gång per datakälla, med Vndys status
--   och vad appen gjorde med det (order, väntar, hoppades över, återbetalt).
-- * public.vndy_order_products: varan och facket för varje order från Vndy (en order per
--   pack), så att en ny titel för varan ger orderna titeln.
-- * public.vndy_lanes: facken vid senaste läsningen (vara, antal, pris), per automat.
-- * public.vndy_pushes: varje sändning av antal till Vndy (per automat), med utfallet.
-- * Order i datakällan Vndy skapas bara av servern (t11_stock_gap_guard).
-- * stock_events.source 'vndy': inventeringar från Vndys fack (bara kind 'count').
--
-- RLS: ägare och admin läser (kronor finns i köpen, varorna och facken). Påfyllare läser
-- sändningarna (inga kronor). Läsare och butiker ser inget nytt. Bara servern skriver.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Datakällan: en per organisation
-- -----------------------------------------------------------------------------
create unique index if not exists data_sources_one_vndy on public.data_sources (organization_id)
  where provider = 'vndy';

-- -----------------------------------------------------------------------------
-- Varorna i Vndy och deras titel
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  product_id text not null check (char_length(product_id) between 1 and 120),
  name text check (name is null or char_length(name) <= 200),
  category text check (category is null or char_length(category) <= 120),
  price_ore bigint check (price_ore is null or price_ore between 0 and 100000000),
  title_id uuid,
  match text check (match is null or match in ('auto', 'manual')),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, data_source_id, product_id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, title_id) references public.titles (organization_id, id)
    on delete restrict,
  check ((title_id is null) = (match is null))
);

comment on table public.vndy_products is
  'Varor i Vndy (product id) och titeln de räknas som. Skrivs av servern (src/server/vndy).';
comment on column public.vndy_products.match is
  'auto = samma namn som en titel eller ett alias, manual = vald av ägaren. null = ingen titel.';

-- -----------------------------------------------------------------------------
-- Köpen
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  trade_no text not null check (char_length(trade_no) between 1 and 100),
  source_machine_id uuid not null,
  vndy_status text not null check (char_length(vndy_status) between 1 and 40),
  payment_method text check (payment_method is null or char_length(payment_method) <= 60),
  created_at_source timestamptz not null,
  completed_at timestamptz,
  total_ore bigint not null check (total_ore between 0 and 100000000),
  items jsonb not null default '[]'::jsonb check (jsonb_typeof(items) = 'array'),
  outcome text not null default 'pending' check (
    outcome in ('pending', 'imported', 'skipped', 'refunded', 'stale')
  ),
  orders integer not null default 0 check (orders >= 0),
  -- NEEDS_REFUND: pack som lämnades ut (orderna gäller bara dem). null = hela köpet.
  delivered_units integer check (delivered_units is null or delivered_units >= 0),
  refunded_at timestamptz,
  -- Återbetalt efter att orderna räknats, men orderna ligger i en stängd månad: ägaren tittar.
  refund_open boolean not null default false,
  import_id uuid,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, data_source_id, trade_no),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict,
  foreign key (organization_id, import_id) references public.imports (organization_id, id)
    on delete restrict
);

comment on table public.vndy_transactions is
  'Köp från Vndy, ett per tradeNo och datakälla. outcome: pending (väntar på slutstatus), imported (order skapade; delivered_units satt = bara den utlämnade delen av NEEDS_REFUND), skipped (inget köp), refunded (återbetalt), stale (väntade längre än 30 dagar, läses inte om; visas i kortet).';

create index if not exists vndy_transactions_pending_idx on public.vndy_transactions (organization_id, data_source_id)
  where outcome = 'pending';
create index if not exists vndy_transactions_machine_idx
  on public.vndy_transactions (organization_id, source_machine_id, created_at_source);

create table if not exists public.vndy_order_products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  order_id uuid not null,
  transaction_id uuid not null,
  product_id text check (product_id is null or char_length(product_id) between 1 and 120),
  slot_no integer check (slot_no is null or slot_no between 0 and 10000),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, order_id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, order_id) references public.orders (organization_id, id)
    on delete restrict,
  foreign key (organization_id, transaction_id)
    references public.vndy_transactions (organization_id, id) on delete restrict
);

create index if not exists vndy_order_products_product_idx
  on public.vndy_order_products (organization_id, data_source_id, product_id);

-- -----------------------------------------------------------------------------
-- Facken vid senaste läsningen
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_lanes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  source_machine_id uuid not null,
  slot_no integer not null check (slot_no between 0 and 10000),
  product_id text check (product_id is null or char_length(product_id) between 1 and 120),
  name text check (name is null or char_length(name) <= 200),
  quantity integer not null check (quantity between 0 and 100000),
  price_ore bigint check (price_ore is null or price_ore between 0 and 100000000),
  hidden boolean not null default false,
  available boolean not null default true,
  read_at timestamptz not null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, source_machine_id, slot_no),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict
);

comment on table public.vndy_lanes is
  'Vndys fack vid senaste läsningen (vara, antal, pris i öre). Skrivs av servern.';

-- -----------------------------------------------------------------------------
-- Sändningarna av antal till Vndy
-- -----------------------------------------------------------------------------
create table if not exists public.vndy_pushes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  machine_id uuid not null,
  status text not null check (status in ('ok', 'nothing', 'failed')),
  -- Facken som skickades: [{slotNo, titleId, from, to, ok, error}]. Inga kronor.
  lanes jsonb not null default '[]'::jsonb check (jsonb_typeof(lanes) = 'array'),
  slots_updated integer not null default 0 check (slots_updated >= 0),
  error_kind text check (error_kind is null or char_length(error_kind) <= 40),
  error text check (error is null or char_length(error) <= 300),
  attempt integer not null default 1 check (attempt >= 1),
  next_attempt_at timestamptz,
  actor_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  check (status <> 'failed' or error is not null)
);

comment on table public.vndy_pushes is
  'Varje sändning av antal till Vndy (per automat). Senaste raden failed = automaten väntar på ett nytt försök.';

create index if not exists vndy_pushes_machine_idx on public.vndy_pushes (organization_id, machine_id, created_at desc);

-- -----------------------------------------------------------------------------
-- Gemensamt: stämplar, ingen flytt mellan organisationer, RLS
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['vndy_products', 'vndy_transactions', 'vndy_order_products',
                           'vndy_lanes', 'vndy_pushes'] loop
    execute format('alter table public.%I alter column organization_id set statistics 0', t);
    execute format('drop trigger if exists t00_forbid_org_change on public.%I', t);
    execute format('drop trigger if exists t20_stamp_insert on public.%I', t);
    execute format('drop trigger if exists t20_stamp_update on public.%I', t);
    execute format(
      'create trigger t00_forbid_org_change before update on public.%I
         for each row execute function private.forbid_org_change()', t);
    execute format(
      'create trigger t20_stamp_insert before insert on public.%I
         for each row execute function private.stamp_insert()', t);
    execute format(
      'create trigger t20_stamp_update before update on public.%I
         for each row execute function private.stamp_update()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated, service_role', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('grant select, insert, update on table public.%I to service_role', t);
  end loop;
end
$$;

-- Facken skrivs om vid varje läsning (en rad per fack, ersätts när facket försvinner).
grant delete on table public.vndy_lanes to service_role;

-- Ägare och admin: kronor (köp, priser) och kopplingen.
drop policy if exists vndy_products_select on public.vndy_products;
create policy vndy_products_select on public.vndy_products
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists vndy_transactions_select on public.vndy_transactions;
create policy vndy_transactions_select on public.vndy_transactions
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists vndy_order_products_select on public.vndy_order_products;
create policy vndy_order_products_select on public.vndy_order_products
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists vndy_lanes_select on public.vndy_lanes;
create policy vndy_lanes_select on public.vndy_lanes
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
-- Sändningarna har inga kronor: påfyllaren ser om antalen kom fram.
drop policy if exists vndy_pushes_select on public.vndy_pushes;
-- Bara ägare och admin (servern läser sändningarna med systemrollen; påfyllaren behöver dem inte).
create policy vndy_pushes_select on public.vndy_pushes
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- Insert: order från saldot, Nayax och Vndy skapas bara av servern.
-- (Annars som i 20270105000100_nayax.sql.)
-- -----------------------------------------------------------------------------
create or replace function private.orders_stock_gap_insert_guard() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_provider text;
  v_client boolean;
begin
  if new.replaced_by_order_id is not null then
    raise exception using errcode = 'BL007', message = 'Ersättningen sätts bara av databasen.';
  end if;
  select ds.provider::text into v_provider
  from public.data_sources ds
  where ds.organization_id = new.organization_id and ds.id = new.data_source_id;
  -- session_user: rollen som loggade in (en klient är authenticated/anon även inuti
  -- security definer-funktioner).
  v_client := session_user in ('anon', 'authenticated')
              or current_setting('role', true) in ('anon', 'authenticated');
  if v_provider = 'awish_stock_gap' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från saldot skapas bara av synken.';
    end if;
    if new.stock_gap_from is null or new.machine_id is null or new.title_id is null then
      raise exception using errcode = '22023',
        message = 'En order från saldot ska ha automat, titel och förra läsningens tid.';
    end if;
  elsif new.stock_gap_from is not null then
    raise exception using errcode = '22023',
      message = 'Bara order från saldot har förra läsningens tid.';
  elsif v_provider = 'nayax' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från Nayax skapas bara av servern.';
    end if;
    if new.machine_id is null then
      raise exception using errcode = '22023', message = 'En order från Nayax ska ha automat.';
    end if;
  elsif v_provider = 'vndy' then
    if v_client then
      raise exception using errcode = '42501', message = 'Order från Vndy skapas bara av servern.';
    end if;
    if new.source_machine_id is null then
      raise exception using errcode = '22023', message = 'En order från Vndy ska ha Vndys automat.';
    end if;
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- Inventeringar från Vndys fack: stock_events.source 'vndy' (count, och adjustment < 0 = påfyllning
-- enligt Vndy ur vårt lager, som Awish).
-- -----------------------------------------------------------------------------
alter table public.stock_events
  drop constraint if exists stock_events_source_check,
  add constraint stock_events_source_check
    check (
      source is null
      or (source = 'awish' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
      or (source = 'vndy' and (kind = 'count' or (kind = 'adjustment' and quantity < 0)))
    );

comment on column public.stock_events.source is
  'Inventeringens källa: null = registrerad i Binderlab, ''awish'' = Awish-synken (count, eller adjustment = Awish-påfyllning ur vårt lager), ''vndy'' = Vndys fack (count, eller adjustment = Vndy-påfyllning ur vårt lager).';

-- -----------------------------------------------------------------------------
-- Token för Vndy (Vault). Samma mönster som nayax_save_token.
-- -----------------------------------------------------------------------------
create or replace function public.vndy_save_token(
  p_organization_id uuid,
  p_data_source_id uuid,
  p_token text
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_secret_id uuid;
  v_token text := nullif(btrim(coalesce(p_token, '')), '');
  v_hints jsonb;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får spara token för Vndy.'
      using errcode = '42501';
  end if;
  perform 1
  from public.data_sources ds
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id
    and ds.provider = 'vndy' and ds.archived_at is null
  for update;
  if not found then
    raise exception 'Datakällan finns inte.' using errcode = 'P0002';
  end if;
  if v_token is null then
    raise exception 'Klistra in token från Vndy.' using errcode = '22023';
  end if;
  if char_length(v_token) > 4000 or v_token ~ '[[:cntrl:][:space:]]' then
    raise exception 'Token får vara högst 4000 tecken utan mellanslag eller radbrytningar.'
      using errcode = '22023';
  end if;
  if v_token !~ '^vndy_' then
    raise exception 'En token från Vndy börjar med vndy_. Kopiera hela token från Vndy.'
      using errcode = '22023';
  end if;

  v_name := p_organization_id::text || '/vndy:' || p_data_source_id::text;
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(
      jsonb_build_object('token', v_token)::text,
      v_name,
      'Binderlab: Vndy API-token för en datakälla'
    );
  else
    perform vault.update_secret(v_secret_id, jsonb_build_object('token', v_token)::text);
  end if;

  v_hints := jsonb_build_object(
    'tokenLast4', private.awish_secret_hint(v_token),
    'savedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
  -- Ny token: läget från förra token (fel, behörigheter) gäller inte längre.
  update public.data_sources ds
  set secret_ref = v_name,
      status = 'active',
      config = jsonb_set(
        ds.config,
        '{vndy}',
        (coalesce(ds.config -> 'vndy', '{}'::jsonb) - 'lastError' - 'lastErrorAt' - 'lastErrorKind')
          || jsonb_build_object('token', v_hints)
      )
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id;
  return v_hints;
end
$$;

revoke all on function public.vndy_save_token(uuid, uuid, text) from public, anon;
grant execute on function public.vndy_save_token(uuid, uuid, text) to authenticated;

-- Servern (systemrollen) läser token inför ett anrop till Vndy.
create or replace function private.vndy_read_token(p_data_source_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb ->> 'token'
  from public.data_sources ds
  join vault.decrypted_secrets s on s.name = ds.secret_ref
  where ds.id = p_data_source_id and ds.provider = 'vndy'
    and ds.secret_ref like ds.organization_id::text || '/vndy:%'
$$;

revoke all on function private.vndy_read_token(uuid) from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Koppla Vndys automat till en automat i Binderlab (ägare och admin).
-- Samma regel som "Ny automat hittad" (src/server/machines/new-machines.ts) och kön för
-- okända automater: en källautomat kopplas en gång, aldrig om; automaten får inte redan ha
-- en källautomat. Svarar källautomatens id. Ingen hemlighet, inga kronor.
-- -----------------------------------------------------------------------------
create or replace function public.vndy_link_machine(
  p_organization_id uuid,
  p_vndy_machine_id text,
  p_machine_id uuid
) returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_source_machine_id uuid;
  v_current uuid;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får koppla automater från Vndy.'
      using errcode = '42501';
  end if;
  perform 1 from public.machines m
  where m.organization_id = p_organization_id and m.id = p_machine_id and m.archived_at is null;
  if not found then
    raise exception 'Automaten finns inte.' using errcode = 'P0002';
  end if;
  select sm.id, sm.machine_id into v_source_machine_id, v_current
  from public.source_machines sm
  join public.data_sources ds
    on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
  where sm.organization_id = p_organization_id
    and sm.external_id = btrim(coalesce(p_vndy_machine_id, ''))
    and ds.provider = 'vndy' and ds.archived_at is null
  for update of sm;
  if v_source_machine_id is null then
    raise exception 'Vndys automat finns inte än. Hämta från Vndy först.' using errcode = 'P0002';
  end if;
  if v_current = p_machine_id then
    return v_source_machine_id;
  end if;
  if v_current is not null then
    raise exception 'Vndys automat är redan kopplad till en annan automat.' using errcode = '23505';
  end if;
  if exists (
    select 1 from public.source_machines sm
    where sm.organization_id = p_organization_id and sm.machine_id = p_machine_id
  ) then
    raise exception 'Automaten är redan kopplad till en annan källa.' using errcode = '23505';
  end if;
  update public.source_machines set machine_id = p_machine_id
  where organization_id = p_organization_id and id = v_source_machine_id;
  return v_source_machine_id;
end
$$;

revoke all on function public.vndy_link_machine(uuid, text, uuid) from public, anon;
grant execute on function public.vndy_link_machine(uuid, text, uuid) to authenticated;
