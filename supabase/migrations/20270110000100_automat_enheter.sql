-- =============================================================================
-- Binderlab Automat ("Egen app"), steg 1: enheter, koppling, fack, publicerade
-- inställningar och rådata från automaten (docs/automat-api.md).
--
-- Automaten (Android-appen) kopplas till en automat i Binderlab med en engångskod som ägaren
-- skapar under Datakällor. Enheten skickar sin publika nyckel (ECDSA P-256, SPKI DER) och
-- signerar varje anrop med den (src/server/kiosk/auth.ts). Kopplingen gäller först när
-- ägaren har bekräftat nyckelkoden (6 tecken) som visas både på automaten och i Binderlab;
-- innan dess får enheten bara skicka livstecken och läsa en tom planogram.
--
-- Sanningen: automaten äger antalet i varje fack. Binderlab äger planogrammet, priserna,
-- stoppen och besluten. Ändringar från webben går till automaten som en ny version av
-- inställningarna (kiosk_configs) och kvitteras av automaten.
--
-- Den här migreringen:
--
-- * private.kiosk_pairing_codes: engångskoder (bara sha256 sparas, 15 minuter, 5 försök).
-- * private.kiosk_nonces: skydd mot uppspelade anrop (en rad per enhet och nonce).
-- * public.kiosk_devices: enheterna, en levande per automat. Kontaktfälten skrivs bara av
--   servern. En spärrad enhet kan aldrig återställas (BL141).
-- * public.kiosk_slots: facken (utan kronor, påfyllaren läser). Antalet skrivs bara av
--   servern (BL142). Arkiveras, raderas aldrig.
-- * public.kiosk_slot_prices: priset per fack (kronor: ägare, admin, läsare).
-- * public.kiosk_machine_controls: stopp av hela automaten (och tema i steg 4).
-- * public.kiosk_configs: en rad per publicerad version; ändras aldrig utom kvittensen (BL143).
-- * public.kiosk_stock_commands: antal från webben till automaten (används från steg 2).
-- * public.kiosk_actions: granskningslogg över allt som webben gör mot automaten.
-- * public.kiosk_events: rådata från automaten (en rad per händelse och seq).
-- * RPC:er: kiosk_create_pairing_code, kiosk_confirm_device, kiosk_revoke_device
--   (ägare och admin, aldrig i en demo).
--
-- Felkoder BL141–BL149 (src/server/errors.ts).
--
-- RLS: ägare och admin ser allt. Läsaren ser allt utom loggen och rådatan. Påfyllaren ser
-- bara facken, stoppen och antalskommandona (inga kronor). Butiker ser inget. Utkasten
-- (fack, priser, stopp) skrivs av ägare och admin under RLS; resten bara av servern.
--
-- Får köras om (if not exists, create or replace, drop … if exists).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Datakällan: en per organisation ("Egen app")
-- -----------------------------------------------------------------------------
create unique index if not exists data_sources_one_kiosk on public.data_sources (organization_id)
  where provider = 'kiosk' and archived_at is null;

-- -----------------------------------------------------------------------------
-- Engångskoder (privat: aldrig läsbara för klienter)
-- -----------------------------------------------------------------------------
create table if not exists private.kiosk_pairing_codes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  -- sha256 av den normaliserade koden (src/server/kiosk/signature.ts). Koden själv sparas aldrig.
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by_device uuid,
  -- Försök med rätt kod men fel signatur; vid 5 bränns koden.
  attempts integer not null default 0 check (attempts >= 0),
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

create index if not exists kiosk_pairing_codes_machine_idx
  on private.kiosk_pairing_codes (organization_id, machine_id);

revoke all on table private.kiosk_pairing_codes from public, anon, authenticated, service_role;

-- Skydd mot uppspelning: en rad per (enhet, nonce). Gallras av larmjobbet (private.kiosk_purge).
-- /pair har inget enhets-id än och sparas inte här: engångskoden är dess skydd.
create table if not exists private.kiosk_nonces (
  device_id uuid not null,
  nonce text not null check (nonce ~ '^[A-Za-z0-9_-]{16,64}$'),
  expires_at timestamptz not null,
  primary key (device_id, nonce)
);

create index if not exists kiosk_nonces_expires on private.kiosk_nonces (expires_at);

revoke all on table private.kiosk_nonces from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Enheterna (mönster: public.sync_tokens, 20261102235600_tillagg_sync_tokens.sql)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  -- Källautomaten per AUTOMAT (external_id = machines.id), samma rad för varje enhet som
  -- kopplas till automaten: anslutningen (machine_connectivity) får aldrig en gammal tvilling.
  source_machine_id uuid not null,
  machine_id uuid not null,
  -- Publika nyckeln som SPKI DER (EC P-256) och dess sha256.
  public_key bytea not null check (octet_length(public_key) between 64 and 200),
  key_fingerprint text not null unique check (key_fingerprint ~ '^[0-9a-f]{64}$'),
  label text check (label is null or char_length(label) <= 80),
  paired_at timestamptz not null default now(),
  -- Den som skapade engångskoden.
  paired_by uuid references auth.users (id) on delete set null,
  -- Ägaren bekräftade nyckelkoden. null = bara livstecken och tom planogram.
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users (id) on delete set null,
  -- Steg 3: köp före den här tiden blir aldrig order (Nayax äger dem).
  orders_from timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references auth.users (id) on delete set null,
  -- Kontaktfälten: bara servern skriver dem (t10_guard).
  last_seen_at timestamptz,
  app_version text check (app_version is null or char_length(app_version) <= 40),
  mode text check (mode is null or mode in ('SIMULATOR', 'REAL')),
  latch jsonb check (latch is null or (jsonb_typeof(latch) = 'object' and pg_column_size(latch) <= 2000)),
  last_fault text check (last_fault is null or char_length(last_fault) <= 200),
  outbox_len integer check (outbox_len is null or outbox_len >= 0),
  -- Högsta seq i en obruten följd från automaten. Sätts till nextSeq − 1 vid kopplingen.
  last_seq bigint not null default 0 check (last_seq >= 0),
  applied_revision integer,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict,
  check ((revoked_at is null) or (revoked_at >= paired_at))
);

comment on table public.kiosk_devices is
  'Binderlab Automat: kopplade enheter (en levande per automat). Nyckeln och kopplingen ändras aldrig; en spärrad enhet förblir spärrad (BL141). Kontaktfälten skrivs av servern.';

-- Högst en levande enhet per automat (BL145 i koden).
create unique index if not exists kiosk_devices_live_machine
  on public.kiosk_devices (organization_id, machine_id) where revoked_at is null;

-- -----------------------------------------------------------------------------
-- Facken: planogrammet utan kronor (påfyllaren läser). Utkast som webben redigerar.
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_slots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_code text not null check (slot_code ~ '^[A-Z][0-9]{1,2}$'),
  motor_addr integer not null check (motor_addr between 0 and 255),
  motor_slot integer not null check (motor_slot between 0 and 255),
  -- null = tomt fack eller inte till salu.
  title_id uuid,
  display_name text check (display_name is null or char_length(display_name) <= 80),
  category text check (category is null or category in ('booster', 'box', 'graded')),
  is_popular boolean not null default false,
  is_new boolean not null default false,
  capacity integer check (capacity is null or capacity between 1 and 999),
  hidden boolean not null default false,
  -- Nödstopp av facket; rör aldrig lagret.
  stopped_at timestamptz,
  stopped_reason text check (stopped_reason is null or char_length(stopped_reason) <= 200),
  -- Facken arkiveras, raderas aldrig.
  archived_at timestamptz,
  -- Automatens antal (bara servern skriver, BL142).
  quantity integer check (quantity is null or quantity between 0 and 999),
  quantity_at timestamptz,
  count_status text check (count_status is null or count_status in ('raknat', 'uppskattat', 'behover_raknas')),
  count_reason text check (count_reason is null or count_reason in ('manuell', 'inventering', 'granskning')),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, title_id) references public.titles (organization_id, id)
    on delete restrict
);

comment on table public.kiosk_slots is
  'Binderlab Automat: facken (planogrammets utkast, utan kronor). Antalet (quantity, count_*) skrivs bara av servern från automatens händelser.';

-- Unikt bara bland levande fack, så att ett arkiverat facks kod kan användas igen.
create unique index if not exists kiosk_slots_live_code
  on public.kiosk_slots (organization_id, machine_id, slot_code) where archived_at is null;
create unique index if not exists kiosk_slots_live_motor
  on public.kiosk_slots (organization_id, machine_id, motor_addr, motor_slot) where archived_at is null;

-- -----------------------------------------------------------------------------
-- Priset per fack (kronor: aldrig påfyllaren)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_slot_prices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_id uuid not null,
  -- Samma tak som automatens PlanogramLoader.MAX_PRICE_ORE. 0 = inte till salu.
  price_ore bigint not null check (price_ore between 0 and 9999900),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, slot_id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, slot_id) references public.kiosk_slots (organization_id, id)
    on delete restrict
);

-- -----------------------------------------------------------------------------
-- Automatens stopp (och tema i steg 4)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_machine_controls (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  stopped_at timestamptz,
  stopped_reason text check (stopped_reason is null or char_length(stopped_reason) <= 200),
  -- Steg 4 (20270110000400): FK till kiosk_themes läggs till där.
  theme_id uuid,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

-- -----------------------------------------------------------------------------
-- Publicerade inställningar: det automaten hämtar. En rad per version, ändras aldrig.
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_configs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  revision integer not null check (revision >= 1),
  -- Exakt det GET /config svarar (har priser).
  body jsonb not null check (jsonb_typeof(body) = 'object' and pg_column_size(body) <= 262144),
  -- sha256 av innehållet (src/server/kiosk/config-model.ts configFingerprint).
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('planogram', 'stop', 'command', 'decision', 'theme', 'pairing')),
  published_at timestamptz not null default now(),
  published_by uuid references auth.users (id) on delete set null,
  -- Kvittensen från automaten (POST /config/ack), per version.
  acked_at timestamptz,
  ack_status text check (ack_status is null or ack_status in ('applied', 'rejected')),
  ack_detail jsonb check (ack_detail is null or pg_column_size(ack_detail) <= 65536),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, machine_id, revision),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  check ((acked_at is null) = (ack_status is null))
);

-- -----------------------------------------------------------------------------
-- Antal från webben till automaten (blir lagerhändelser först när automaten kvitterat)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_stock_commands (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  slot_id uuid not null,
  kind text not null check (kind in ('refill', 'count', 'waste')),
  -- refill/waste: antal pack; count: det räknade antalet.
  quantity integer not null check (quantity between 0 and 999),
  -- Jämförs med automatens antal (CAS). Krävs för refill/waste: en ändring är inte idempotent.
  expected_quantity integer check (expected_quantity is null or expected_quantity between 0 and 999),
  origin text not null default 'panel' check (origin in ('panel', 'lager', 'fyll_pa')),
  -- created_at + 24 h; ett väntande kommando som gått ut avbryts, används aldrig sent.
  expires_at timestamptz not null,
  from_location_id uuid,
  note text check (note is null or char_length(note) <= 200),
  status text not null default 'pending' check (status in ('pending', 'applied', 'conflict', 'cancelled')),
  config_revision integer,
  applied_at timestamptz,
  device_quantity integer check (device_quantity is null or device_quantity between 0 and 999),
  stock_event_id uuid,
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9_-]{8,128}$'),
  actor_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, slot_id) references public.kiosk_slots (organization_id, id)
    on delete restrict,
  foreign key (organization_id, from_location_id)
    references public.stock_locations (organization_id, id) on delete restrict,
  check (kind = 'count' or expected_quantity is not null)
);

create index if not exists kiosk_stock_commands_pending_idx
  on public.kiosk_stock_commands (organization_id, machine_id) where status = 'pending';

-- -----------------------------------------------------------------------------
-- Granskningslogg: allt som webben gör mot automaten (mönster: public.awish_actions).
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_actions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  machine_id uuid not null,
  actor_id uuid references auth.users (id) on delete set null,
  actor_role text check (actor_role is null or char_length(actor_role) <= 40),
  kind text not null check (kind in (
    'pair_code', 'pair', 'confirm', 'revoke', 'publish', 'stop_machine', 'start_machine',
    'stop_slot', 'start_slot', 'stock_command', 'review_decision', 'theme', 'event_conflict'
  )),
  -- Kan ha price_ore: bara ägare och admin läser.
  request jsonb not null default '{}'::jsonb
    check (jsonb_typeof(request) = 'object' and pg_column_size(request) <= 20000),
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 200),
  status text not null check (status in ('ok', 'failed', 'blocked')),
  error text check (error is null or char_length(error) <= 300),
  config_revision integer,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

create index if not exists kiosk_actions_machine_idx
  on public.kiosk_actions (organization_id, machine_id, created_at desc);

-- -----------------------------------------------------------------------------
-- Rådata från automaten (logg och källa för projektionen)
-- -----------------------------------------------------------------------------
create table if not exists public.kiosk_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  device_id uuid not null,
  machine_id uuid not null,
  seq bigint not null check (seq >= 1),
  event_id uuid not null,
  kind text not null check (kind in (
    'order', 'refill', 'count', 'waste', 'slot_stop', 'slot_start', 'machine_stop',
    'machine_start', 'fault', 'review_local', 'command_result', 'boot'
  )),
  occurred_at timestamptz not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) <= 32768),
  -- occurred_at är redan flyttad så här mycket (automatens klocka gick fel).
  clock_shift_ms bigint not null default 0,
  received_at timestamptz not null default now(),
  projected_at timestamptz,
  projection_error text check (projection_error is null or char_length(projection_error) <= 300),
  -- Försök att projicera; efter 5 parkeras händelsen (visas i loggen) och de senare går vidare.
  projection_attempts integer not null default 0 check (projection_attempts >= 0),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, device_id, seq),
  unique (organization_id, device_id, event_id),
  foreign key (organization_id, device_id) references public.kiosk_devices (organization_id, id)
    on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict
);

create index if not exists kiosk_events_unprojected_idx
  on public.kiosk_events (organization_id, device_id, seq) where projected_at is null;

-- -----------------------------------------------------------------------------
-- Triggerfunktioner
-- -----------------------------------------------------------------------------

-- Enheten: nyckel och koppling ändras aldrig, spärren är för alltid, bekräftelsen sätts en
-- gång. Klientroller får bara ändra namnet och spärra (kolumnrättigheterna nedan). Inte
-- security definer: current_user är då anroparens roll (inuti en definer-RPC är det ägaren).
create or replace function private.kiosk_devices_guard() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_client boolean := current_user in ('anon', 'authenticated');
begin
  if tg_op = 'INSERT' then
    if v_client then
      raise exception using errcode = '42501', message = 'Enheter kopplas bara av servern.';
    end if;
    return new;
  end if;
  if new.public_key is distinct from old.public_key
     or new.key_fingerprint is distinct from old.key_fingerprint
     or new.machine_id is distinct from old.machine_id
     or new.data_source_id is distinct from old.data_source_id
     or new.source_machine_id is distinct from old.source_machine_id
     or new.paired_at is distinct from old.paired_at
     or new.paired_by is distinct from old.paired_by and new.paired_by is not null then
    raise exception using errcode = 'BL141', message = 'En kopplad enhet kan inte ändras, bara spärras.';
  end if;
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception using errcode = 'BL141', message = 'En spärrad enhet kan inte återställas. Koppla automaten igen.';
  end if;
  if old.confirmed_at is not null
     and (new.confirmed_at is distinct from old.confirmed_at
          or (new.confirmed_by is distinct from old.confirmed_by and new.confirmed_by is not null)) then
    raise exception using errcode = 'BL141', message = 'Kopplingen är redan bekräftad.';
  end if;
  if v_client then
    if new.confirmed_at is distinct from old.confirmed_at
       or new.confirmed_by is distinct from old.confirmed_by
       or new.orders_from is distinct from old.orders_from
       or new.last_seen_at is distinct from old.last_seen_at
       or new.app_version is distinct from old.app_version
       or new.mode is distinct from old.mode
       or new.latch is distinct from old.latch
       or new.last_fault is distinct from old.last_fault
       or new.outbox_len is distinct from old.outbox_len
       or new.last_seq is distinct from old.last_seq
       or new.applied_revision is distinct from old.applied_revision then
      raise exception using errcode = 'BL142', message = 'Bara servern kan ändra det här på enheten.';
    end if;
    if old.revoked_at is null and new.revoked_at is not null then
      new.revoked_at := now();
      new.revoked_by := auth.uid();
    else
      new.revoked_by := old.revoked_by;
    end if;
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_devices_guard() from public;

-- Facken: antalet skrivs bara av servern; facket byter aldrig automat. Inte security definer.
create or replace function private.kiosk_slots_client_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.machine_id is distinct from old.machine_id then
    raise exception using errcode = '22023', message = 'Ett fack kan inte flyttas till en annan automat.';
  end if;
  if current_user in ('anon', 'authenticated') and (
       tg_op = 'INSERT' and (new.quantity is not null or new.quantity_at is not null
                             or new.count_status is not null or new.count_reason is not null)
       or tg_op = 'UPDATE' and (new.quantity is distinct from old.quantity
                                or new.quantity_at is distinct from old.quantity_at
                                or new.count_status is distinct from old.count_status
                                or new.count_reason is distinct from old.count_reason)
     ) then
    raise exception using errcode = 'BL142', message = 'Antalet i facket kommer från automaten.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_slots_client_guard() from public;

-- Priset och antalskommandot gäller ett fack i samma automat. Security definer: kontrollen
-- ska ge samma svar oavsett vad anroparen ser.
create or replace function private.kiosk_slot_machine_check() returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.kiosk_slots s
    where s.organization_id = new.organization_id and s.id = new.slot_id
      and s.machine_id = new.machine_id
  ) then
    raise exception using errcode = '22023', message = 'Facket hör till en annan automat.';
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_slot_machine_check() from public, anon;

-- Append-only utom de angivna kolumnerna (och updated_at), för alla roller (BL143).
create or replace function private.kiosk_append_only_guard() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_mutable text[] := coalesce(tg_argv::text[], '{}') || array['updated_at'];
begin
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception using
      errcode = 'BL143',
      message = format('Rader i %s ändras inte (bara %s).', tg_table_name, array_to_string(tg_argv::text[], ', '));
  end if;
  return new;
end
$$;

revoke all on function private.kiosk_append_only_guard() from public;

-- -----------------------------------------------------------------------------
-- Triggrar: stämplar, ingen flytt mellan organisationer, ingen radering
-- -----------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['kiosk_devices', 'kiosk_slots', 'kiosk_slot_prices',
                           'kiosk_machine_controls', 'kiosk_configs', 'kiosk_stock_commands',
                           'kiosk_actions', 'kiosk_events'] loop
    execute format('alter table public.%I alter column organization_id set statistics 0', t);
    execute format('drop trigger if exists t00_forbid_org_change on public.%I', t);
    execute format('drop trigger if exists t20_stamp_insert on public.%I', t);
    execute format('drop trigger if exists t20_stamp_update on public.%I', t);
    execute format('drop trigger if exists t99_forbid_delete on public.%I', t);
    execute format(
      'create trigger t00_forbid_org_change before update on public.%I
         for each row execute function private.forbid_org_change()', t);
    execute format(
      'create trigger t20_stamp_insert before insert on public.%I
         for each row execute function private.stamp_insert()', t);
    execute format(
      'create trigger t20_stamp_update before update on public.%I
         for each row execute function private.stamp_update()', t);
    execute format(
      'create trigger t99_forbid_delete before delete on public.%I
         for each row execute function private.forbid_delete()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated, service_role', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('grant select, insert, update on table public.%I to service_role', t);
  end loop;
end
$$;

drop trigger if exists t10_guard on public.kiosk_devices;
create trigger t10_guard before insert or update on public.kiosk_devices
  for each row execute function private.kiosk_devices_guard();

drop trigger if exists t10_client_guard on public.kiosk_slots;
create trigger t10_client_guard before insert or update on public.kiosk_slots
  for each row execute function private.kiosk_slots_client_guard();

drop trigger if exists t15_slot_machine on public.kiosk_slot_prices;
create trigger t15_slot_machine before insert or update of slot_id, machine_id on public.kiosk_slot_prices
  for each row execute function private.kiosk_slot_machine_check();

drop trigger if exists t15_slot_machine on public.kiosk_stock_commands;
create trigger t15_slot_machine before insert or update of slot_id, machine_id on public.kiosk_stock_commands
  for each row execute function private.kiosk_slot_machine_check();

drop trigger if exists t10_append_only on public.kiosk_configs;
create trigger t10_append_only before update on public.kiosk_configs
  for each row execute function private.kiosk_append_only_guard('acked_at', 'ack_status', 'ack_detail');

drop trigger if exists t10_append_only on public.kiosk_events;
create trigger t10_append_only before update on public.kiosk_events
  for each row execute function private.kiosk_append_only_guard(
    'projected_at', 'projection_error', 'projection_attempts');

drop trigger if exists t10_append_only on public.kiosk_actions;
create trigger t10_append_only before update on public.kiosk_actions
  for each row execute function private.kiosk_append_only_guard('status', 'error');

-- Ändringsloggen: kontaktfälten och automatens antal loggas inte (varje livstecken och
-- händelse skulle annars ge en rad). Rådatan, loggen och kvittensen loggas inte alls: de är
-- själva loggen. Inställningarnas innehåll (body) ligger kvar i kiosk_configs.
drop trigger if exists t90_audit on public.kiosk_devices;
create trigger t90_audit after insert or update on public.kiosk_devices
  for each row execute function private.audit(
    'public_key', 'last_seen_at', 'app_version', 'mode', 'latch', 'last_fault', 'outbox_len',
    'last_seq', 'applied_revision');
drop trigger if exists t90_audit on public.kiosk_slots;
create trigger t90_audit after insert or update on public.kiosk_slots
  for each row execute function private.audit('quantity', 'quantity_at', 'count_status', 'count_reason');
drop trigger if exists t90_audit on public.kiosk_slot_prices;
create trigger t90_audit after insert or update on public.kiosk_slot_prices
  for each row execute function private.audit();
drop trigger if exists t90_audit on public.kiosk_machine_controls;
create trigger t90_audit after insert or update on public.kiosk_machine_controls
  for each row execute function private.audit();
drop trigger if exists t90_audit on public.kiosk_configs;
create trigger t90_audit after insert or update on public.kiosk_configs
  for each row execute function private.audit('body', 'acked_at', 'ack_status', 'ack_detail');
drop trigger if exists t90_audit on public.kiosk_stock_commands;
create trigger t90_audit after insert or update on public.kiosk_stock_commands
  for each row execute function private.audit();

-- -----------------------------------------------------------------------------
-- Rättigheter och RLS
-- -----------------------------------------------------------------------------
-- Enheterna: ägare, admin och läsare läser; ägare och admin byter namn och spärrar.
grant update (label, revoked_at) on table public.kiosk_devices to authenticated;
drop policy if exists kiosk_devices_select on public.kiosk_devices;
create policy kiosk_devices_select on public.kiosk_devices
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_devices_update on public.kiosk_devices;
create policy kiosk_devices_update on public.kiosk_devices
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Facken: alla utom butiker läser (inga kronor); ägare och admin skriver utkastet.
grant insert (organization_id, machine_id, slot_code, motor_addr, motor_slot, title_id,
              display_name, category, is_popular, is_new, capacity, hidden, stopped_at,
              stopped_reason, archived_at)
  on table public.kiosk_slots to authenticated;
grant update (slot_code, motor_addr, motor_slot, title_id, display_name, category, is_popular,
              is_new, capacity, hidden, stopped_at, stopped_reason, archived_at)
  on table public.kiosk_slots to authenticated;
drop policy if exists kiosk_slots_select on public.kiosk_slots;
create policy kiosk_slots_select on public.kiosk_slots
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer', 'refiller'))));
drop policy if exists kiosk_slots_insert on public.kiosk_slots;
create policy kiosk_slots_insert on public.kiosk_slots
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_slots_update on public.kiosk_slots;
create policy kiosk_slots_update on public.kiosk_slots
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Priserna: ägare, admin och läsare läser; ägare och admin skriver.
grant insert (organization_id, machine_id, slot_id, price_ore)
  on table public.kiosk_slot_prices to authenticated;
grant update (price_ore) on table public.kiosk_slot_prices to authenticated;
drop policy if exists kiosk_slot_prices_select on public.kiosk_slot_prices;
create policy kiosk_slot_prices_select on public.kiosk_slot_prices
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));
drop policy if exists kiosk_slot_prices_insert on public.kiosk_slot_prices;
create policy kiosk_slot_prices_insert on public.kiosk_slot_prices
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_slot_prices_update on public.kiosk_slot_prices;
create policy kiosk_slot_prices_update on public.kiosk_slot_prices
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Stoppen: alla utom butiker läser; ägare och admin skriver (temat i steg 4).
grant insert (organization_id, machine_id, stopped_at, stopped_reason)
  on table public.kiosk_machine_controls to authenticated;
grant update (stopped_at, stopped_reason) on table public.kiosk_machine_controls to authenticated;
drop policy if exists kiosk_machine_controls_select on public.kiosk_machine_controls;
create policy kiosk_machine_controls_select on public.kiosk_machine_controls
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer', 'refiller'))));
drop policy if exists kiosk_machine_controls_insert on public.kiosk_machine_controls;
create policy kiosk_machine_controls_insert on public.kiosk_machine_controls
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_machine_controls_update on public.kiosk_machine_controls;
create policy kiosk_machine_controls_update on public.kiosk_machine_controls
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Publicerade inställningar (har priser): ägare, admin och läsare. Bara servern skriver.
drop policy if exists kiosk_configs_select on public.kiosk_configs;
create policy kiosk_configs_select on public.kiosk_configs
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer'))));

-- Antalskommandona (inga kronor): alla utom butiker läser. Bara servern skriver.
drop policy if exists kiosk_stock_commands_select on public.kiosk_stock_commands;
create policy kiosk_stock_commands_select on public.kiosk_stock_commands
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer', 'refiller'))));

-- Loggen och rådatan (kan ha priser): bara ägare och admin.
drop policy if exists kiosk_actions_select on public.kiosk_actions;
create policy kiosk_actions_select on public.kiosk_actions
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));
drop policy if exists kiosk_events_select on public.kiosk_events;
create policy kiosk_events_select on public.kiosk_events
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- Nyckelkoden: de 6 första tecknen (Crockford base32) av nyckelns sha256. Samma som
-- keyCodeOf i src/server/kiosk/signature.ts (de första 30 bitarna).
-- -----------------------------------------------------------------------------
create or replace function private.kiosk_key_code(p_fingerprint text) returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  v_alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_bits bigint;
  v_out text := '';
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    return null;
  end if;
  v_bits := ('x' || substr(p_fingerprint, 1, 8))::bit(32)::bigint;
  for i in 0..5 loop
    v_out := v_out || substr(v_alphabet, (((v_bits >> (27 - 5 * i)) & 31) + 1)::int, 1);
  end loop;
  return v_out;
end
$$;

revoke all on function private.kiosk_key_code(text) from public, anon;

-- -----------------------------------------------------------------------------
-- Datakällan "Egen app": skapas eller hämtas (en per organisation). Bara servern.
-- -----------------------------------------------------------------------------
create or replace function private.kiosk_ensure_source(p_organization_id uuid) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text;
begin
  select ds.id into v_id from public.data_sources ds
  where ds.organization_id = p_organization_id and ds.provider = 'kiosk' and ds.archived_at is null;
  if v_id is not null then
    return v_id;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('binderlab:kiosk-source:' || p_organization_id::text, 0));
  select ds.id into v_id from public.data_sources ds
  where ds.organization_id = p_organization_id and ds.provider = 'kiosk' and ds.archived_at is null;
  if v_id is not null then
    return v_id;
  end if;
  foreach v_name in array array['Egen app', 'Egen app (automat)', 'Binderlab Automat'] loop
    begin
      insert into public.data_sources (organization_id, provider, name, source_timezone)
      values (p_organization_id, 'kiosk', v_name, 'Europe/Stockholm')
      returning id into v_id;
      return v_id;
    exception when unique_violation then
      -- Namnet finns redan för en annan källa: nästa namn.
      null;
    end;
  end loop;
  raise exception using errcode = '23505', message = 'Datakällan Egen app kunde inte skapas.';
end
$$;

revoke all on function private.kiosk_ensure_source(uuid) from public, anon, authenticated, service_role;

-- Gallring: nonces som gått ut och engångskoder äldre än ett dygn. Körs av larmjobbet.
create or replace function private.kiosk_purge() returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_nonces integer;
  v_codes integer;
begin
  delete from private.kiosk_nonces where expires_at < now();
  get diagnostics v_nonces = row_count;
  delete from private.kiosk_pairing_codes where expires_at < now() - interval '1 day';
  get diagnostics v_codes = row_count;
  return v_nonces + v_codes;
end
$$;

revoke all on function private.kiosk_purge() from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Engångskod för att koppla en automat (ägare och admin, aldrig i en demo).
-- Koden skapas i TS; bara dess sha256 når databasen. Tidigare oanvända koder för automaten
-- tas bort. Svarar kodens id.
-- -----------------------------------------------------------------------------
create or replace function public.kiosk_create_pairing_code(
  p_organization_id uuid,
  p_machine_id uuid,
  p_code_hash text
) returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_role text;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får koppla automater.' using errcode = '42501';
  end if;
  if exists (select 1 from public.organizations o where o.id = p_organization_id and o.is_demo) then
    raise exception using errcode = 'BL092',
      message = 'Det här är en demo – kopplingar till Awish och andra tjänster är avstängda.';
  end if;
  if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Ogiltig kod.' using errcode = '22023';
  end if;
  perform 1 from public.machines m
  where m.organization_id = p_organization_id and m.id = p_machine_id and m.archived_at is null
  for update;
  if not found then
    raise exception 'Automaten finns inte.' using errcode = 'P0002';
  end if;
  if exists (
    select 1 from public.kiosk_devices d
    where d.organization_id = p_organization_id and d.machine_id = p_machine_id
      and d.revoked_at is null
  ) then
    raise exception using errcode = 'BL145',
      message = 'Automaten har redan en kopplad enhet. Spärra den först.';
  end if;
  delete from private.kiosk_pairing_codes c
  where c.organization_id = p_organization_id and c.machine_id = p_machine_id and c.used_at is null;
  insert into private.kiosk_pairing_codes (organization_id, machine_id, code_hash, expires_at, created_by)
  values (p_organization_id, p_machine_id, p_code_hash, now() + interval '15 minutes', auth.uid())
  returning id into v_id;
  select m.role::text into v_role from public.memberships m
  where m.organization_id = p_organization_id and m.user_id = auth.uid();
  insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
                                    request, idempotency_key, status)
  values (p_organization_id, p_machine_id, auth.uid(), v_role, 'pair_code', '{}'::jsonb,
          'pair_code:' || v_id::text, 'ok');
  return v_id;
end
$$;

revoke all on function public.kiosk_create_pairing_code(uuid, uuid, text) from public, anon;
grant execute on function public.kiosk_create_pairing_code(uuid, uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- Bekräfta kopplingen: nyckelkoden som automaten visar måste stämma (ägare och admin).
-- -----------------------------------------------------------------------------
create or replace function public.kiosk_confirm_device(
  p_organization_id uuid,
  p_device_id uuid,
  p_key_code text
) returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_device record;
  v_role text;
  v_code text := upper(regexp_replace(coalesce(p_key_code, ''), '[\s-]', '', 'g'));
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får bekräfta en automat.' using errcode = '42501';
  end if;
  select d.id, d.machine_id, d.key_fingerprint, d.confirmed_at, d.revoked_at into v_device
  from public.kiosk_devices d
  where d.organization_id = p_organization_id and d.id = p_device_id
  for update;
  if v_device.id is null or v_device.revoked_at is not null then
    raise exception 'Enheten finns inte eller är spärrad.' using errcode = 'P0002';
  end if;
  if v_device.confirmed_at is not null then
    return false;
  end if;
  v_code := translate(v_code, 'OIL', '011');
  if v_code is distinct from private.kiosk_key_code(v_device.key_fingerprint) then
    raise exception using errcode = 'BL144',
      message = 'Koden stämmer inte med den som automaten visar. Spärra enheten om du är osäker.';
  end if;
  update public.kiosk_devices
  set confirmed_at = now(), confirmed_by = auth.uid()
  where organization_id = p_organization_id and id = p_device_id;
  select m.role::text into v_role from public.memberships m
  where m.organization_id = p_organization_id and m.user_id = auth.uid();
  insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
                                    request, idempotency_key, status)
  values (p_organization_id, v_device.machine_id, auth.uid(), v_role, 'confirm',
          jsonb_build_object('deviceId', p_device_id), 'confirm:' || p_device_id::text, 'ok')
  on conflict (organization_id, idempotency_key) do nothing;
  return true;
end
$$;

revoke all on function public.kiosk_confirm_device(uuid, uuid, text) from public, anon;
grant execute on function public.kiosk_confirm_device(uuid, uuid, text) to authenticated;

-- -----------------------------------------------------------------------------
-- Spärra en enhet (ägare och admin). Går inte att ångra: koppla automaten igen.
-- -----------------------------------------------------------------------------
create or replace function public.kiosk_revoke_device(
  p_organization_id uuid,
  p_device_id uuid
) returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_machine uuid;
  v_role text;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får spärra en automat.' using errcode = '42501';
  end if;
  update public.kiosk_devices
  set revoked_at = now(), revoked_by = auth.uid()
  where organization_id = p_organization_id and id = p_device_id and revoked_at is null
  returning machine_id into v_machine;
  if v_machine is null then
    if exists (select 1 from public.kiosk_devices d
               where d.organization_id = p_organization_id and d.id = p_device_id) then
      return false;
    end if;
    raise exception 'Enheten finns inte.' using errcode = 'P0002';
  end if;
  select m.role::text into v_role from public.memberships m
  where m.organization_id = p_organization_id and m.user_id = auth.uid();
  insert into public.kiosk_actions (organization_id, machine_id, actor_id, actor_role, kind,
                                    request, idempotency_key, status)
  values (p_organization_id, v_machine, auth.uid(), v_role, 'revoke',
          jsonb_build_object('deviceId', p_device_id), 'revoke:' || p_device_id::text, 'ok')
  on conflict (organization_id, idempotency_key) do nothing;
  return true;
end
$$;

revoke all on function public.kiosk_revoke_device(uuid, uuid) from public, anon;
grant execute on function public.kiosk_revoke_device(uuid, uuid) to authenticated;
