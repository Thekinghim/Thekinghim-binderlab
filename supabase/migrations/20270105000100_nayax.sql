-- =============================================================================
-- Nayax som facit för betalda köp (Awish missar order).
--
-- Bakgrund: Awish registrerar inte alla köp (sedan 4 dec. 2026). Kortläsaren (Nayax) drar
-- pengarna för varje köp. Köpen från Nayax läses in från en fil som ägaren exporterar ur
-- Nayax Core, eller (när en token finns) från Nayax Lynx API. Servern stämmer av varje
-- avräknat köp (src/server/nayax/reconcile.ts, docs/nayax.md):
--
--   1. Awishs order finns (samma automat, samma belopp, högst 3 min isär, en mot en):
--      inget nytt, köpet markeras som matchat.
--   2. En preliminär order från saldot väntar (samma automat, belopp eller titel, tiden i
--      fönstret [stock_gap_from − 10 min, ordered_at + 10 min]): Nayax-köpet blir en order
--      med den preliminära orderns titel, och t45_stock_gap_replace ersätter den preliminära
--      (samma mekanism som när Awishs order kommer sent).
--   3. Annars: en ny order i datakällan "Nayax" (titeln gissad eller okänd).
--
-- Den här migreringen:
--
-- * public.nayax_transactions: varje köp från Nayax en gång per datakälla (Nayax
--   transaktions-id), med utfallet av avstämningen. Ägare och admin läser; bara servern
--   skriver. Samma transaktion i en ny fil ändrar inget (idempotent).
-- * En datakälla "Nayax" per organisation (unikt index). Demo: nekas som förut
--   (private.demo_forbid_integration släpper bara igenom awish_csv och manual_csv).
-- * Order i datakällan Nayax skapas bara av servern (t11_stock_gap_guard), med automat.
-- * Awish sent (t44_nayax_replace): när Awishs order för ett köp som redan lästs in från
--   Nayax kommer (samma automat, samma belopp, högst 3 min isär) ersätter den Nayax-ordern,
--   precis som en preliminär order från saldot: Nayax-ordern får replaced_by_order_id och
--   test_purchase_at (räknas inte), dess försäljningshändelse tas bort (packet dras en gång,
--   Awishs order har titeln). Stängd månad: Nayax-ordern står kvar och Awishs (sena) order
--   räknas inte. Ett rådgivande lås per organisation (samma som avstämningen tar) gör att
--   Awish-synken och en Nayax-inläsning inte missar varandra.
-- * replaced_by_order_id får nu sättas på en Nayax-order (begränsningen
--   orders_replaced_only_stock_gap ersätts av kontrollen i orders_before_update), och
--   försäljningshändelsen för en ersatt Nayax-order får tas bort (private.forbid_mutation).
-- * Token för Nayax Lynx API i Vault: public.nayax_save_token (ägare och admin) och
--   private.nayax_read_token (bara servern). Bara de fyra sista tecknen syns i config.
-- * Täckningen per automat (sales_data_until_rows) räknar inte Nayax (den gäller Awish).
-- * Assistentens vy assistant.orders: kolumnen fran_nayax sist.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Datakällan: en per organisation
-- -----------------------------------------------------------------------------
create unique index data_sources_one_nayax on public.data_sources (organization_id)
  where provider = 'nayax';

-- -----------------------------------------------------------------------------
-- Köpen från Nayax
-- -----------------------------------------------------------------------------
create table public.nayax_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  data_source_id uuid not null,
  transaction_id text not null check (char_length(transaction_id) between 1 and 100),
  source_machine_id uuid not null,
  machine_id uuid,
  paid_at timestamptz not null,
  amount_ore bigint not null check (amount_ore between 1 and 100000000),
  currency text check (currency is null or char_length(currency) <= 10),
  product text check (product is null or char_length(product) <= 200),
  payment_method text check (payment_method is null or char_length(payment_method) <= 60),
  status text not null default 'pending' check (
    status in ('pending', 'unmapped', 'matched_awish', 'replaced_gap', 'created', 'refunded')
  ),
  order_id uuid,
  title_source text check (
    title_source is null or title_source in ('awish', 'gap', 'product', 'price', 'drop', 'none')
  ),
  refunded_at timestamptz,
  import_id uuid,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  unique (organization_id, data_source_id, transaction_id),
  foreign key (organization_id, data_source_id) references public.data_sources (organization_id, id)
    on delete restrict,
  foreign key (organization_id, source_machine_id)
    references public.source_machines (organization_id, id) on delete restrict,
  foreign key (organization_id, machine_id) references public.machines (organization_id, id)
    on delete restrict,
  foreign key (organization_id, order_id) references public.orders (organization_id, id)
    on delete restrict,
  foreign key (organization_id, import_id) references public.imports (organization_id, id)
    on delete restrict,
  check (status not in ('matched_awish', 'replaced_gap', 'created') or order_id is not null)
);

alter table public.nayax_transactions alter column organization_id set statistics 0;

comment on table public.nayax_transactions is
  'Köp från Nayax (kortläsaren), ett per transaktions-id och datakälla, med avstämningen mot Awish. Skrivs av servern.';
comment on column public.nayax_transactions.order_id is
  'Awishs order som matchade (matched_awish) eller Nayax-ordern som skapades (created, replaced_gap).';
comment on column public.nayax_transactions.title_source is
  'Varifrån titeln kom: awish, gap (preliminär order), product (Nayax varunamn), price (unikt pris i automaten), drop (saldot), none.';

create index nayax_transactions_open_idx on public.nayax_transactions (organization_id, data_source_id)
  where status in ('pending', 'unmapped');
create index nayax_transactions_order_idx on public.nayax_transactions (organization_id, order_id)
  where order_id is not null;
create index nayax_transactions_machine_idx
  on public.nayax_transactions (organization_id, machine_id, paid_at);

create trigger t00_forbid_org_change before update on public.nayax_transactions
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.nayax_transactions
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.nayax_transactions
  for each row execute function private.stamp_update();

alter table public.nayax_transactions enable row level security;
revoke all on table public.nayax_transactions from anon, authenticated, service_role;
grant select on table public.nayax_transactions to authenticated;
grant select, insert, update on table public.nayax_transactions to service_role;

-- Ägare och admin (kronor och kortdata: inte läsare, påfyllare eller butiker).
create policy nayax_transactions_select on public.nayax_transactions
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- Ersättningsbar order: preliminär från saldot eller från Nayax.
-- -----------------------------------------------------------------------------
create function private.is_nayax_source(p_organization_id uuid, p_data_source_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.data_sources ds
    where ds.organization_id = p_organization_id and ds.id = p_data_source_id
      and ds.provider = 'nayax'
  )
$$;

revoke all on function private.is_nayax_source(uuid, uuid) from public, anon, authenticated;

alter table public.orders drop constraint orders_replaced_only_stock_gap;

-- -----------------------------------------------------------------------------
-- Insert: order från saldot och från Nayax skapas bara av servern.
-- (Annars som i 20270104000100_saknade_kop.sql.)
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
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- En importerad order ändras aldrig. Undantag som förut; ersättningen får nu också gälla
-- en Nayax-order. (Annars som i 20270104000100_saknade_kop.sql.)
-- -----------------------------------------------------------------------------
create or replace function private.orders_before_update() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_changed text[] := private.changed_keys(to_jsonb(old), to_jsonb(new));
  v_system boolean := pg_trigger_depth() > 1;
begin
  if private.is_actor_anonymization(to_jsonb(old), to_jsonb(new)) then
    return new;
  end if;
  if not (v_changed <@ array['title_id', 'machine_id', 'test_purchase_at', 'replaced_by_order_id', 'updated_at']) then
    raise exception using
      errcode = 'BL007',
      message = 'En importerad order ändras inte.',
      detail = format('Ändrade kolumner: %s', array_to_string(v_changed, ', '));
  end if;
  if old.title_id is not null and new.title_id is null then
    raise exception using errcode = 'BL007', message = 'Orderns titel kan inte tas bort.';
  end if;
  if old.machine_id is not null and new.machine_id is distinct from old.machine_id then
    raise exception using errcode = 'BL007', message = 'Orderns automat kan inte ändras.';
  end if;
  if new.replaced_by_order_id is distinct from old.replaced_by_order_id then
    if not v_system or old.replaced_by_order_id is not null
       or (old.stock_gap_from is null
           and not private.is_nayax_source(old.organization_id, old.data_source_id)) then
      raise exception using errcode = 'BL007', message = 'Ersättningen sätts bara av databasen.';
    end if;
  end if;
  if new.test_purchase_at is distinct from old.test_purchase_at then
    -- Stängd månad: bara databasens egen ersättning får utesluta en sen riktig order vars
    -- ersatta order (från saldot eller Nayax) redan räknas i den stängda månaden.
    if private.is_closed_day(new.organization_id, new.business_date)
       and not (
         v_system
         and old.test_purchase_at is null
         and new.test_purchase_at is not null
         and exists (
           select 1 from public.orders p
           where p.organization_id = new.organization_id
             and p.replaced_by_order_id = new.id
             and p.test_purchase_at is null
         )
       ) then
      raise exception using errcode = 'BL004',
        message = 'Månaden är stängd. Öppna den först för att ändra testköp.';
    end if;
    -- Tidpunkten sätts av databasen; en markerad order markeras inte om.
    if new.test_purchase_at is not null then
      new.test_purchase_at := coalesce(old.test_purchase_at, now());
    end if;
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- Append-only, med det kontrollerade undantaget: försäljningshändelsen för en ersatt
-- order (preliminär från saldot eller från Nayax) tas bort av ersättningstriggern.
-- (Annars som i 20270104000100_saknade_kop.sql.)
-- -----------------------------------------------------------------------------
create or replace function private.forbid_mutation() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_order_title uuid;
  v_system boolean := current_user not in ('anon', 'authenticated', 'service_role')
                      and pg_trigger_depth() > 1;
begin
  if tg_op = 'DELETE' then
    if private.purge_allowed() then
      return old;
    end if;
    if v_system and tg_table_name = 'stock_events' then
      v_old := to_jsonb(old);
      if v_old ->> 'kind' = 'sale' and exists (
        select 1 from public.orders o
        where o.organization_id = (v_old ->> 'organization_id')::uuid
          and o.id = (v_old ->> 'order_id')::uuid
          and o.replaced_by_order_id is not null
          and (o.stock_gap_from is not null
               or private.is_nayax_source(o.organization_id, o.data_source_id))
      ) then
        return old;
      end if;
    end if;
    raise exception using
      errcode = 'BL002',
      message = format('%s är append-only: rader kan inte raderas', tg_table_name);
  end if;

  v_old := to_jsonb(old);
  v_new := to_jsonb(new);

  -- Nästlade if-satser: is_actor_anonymization får bara utvärderas i
  -- systemkontext (klientroller har inte EXECUTE på den).
  if v_system then
    if private.is_actor_anonymization(v_old, v_new) then
      return new;
    end if;
  end if;

  if v_system
     and tg_table_name = 'stock_events'
     and v_old ->> 'kind' = 'sale'
     and private.changed_keys(v_old, v_new) = array['title_id'] then
    select o.title_id into v_order_title
    from public.orders o
    where o.organization_id = (v_old ->> 'organization_id')::uuid
      and o.id = (v_old ->> 'order_id')::uuid;
    if v_order_title is not null and v_order_title = (v_new ->> 'title_id')::uuid then
      return new;
    end if;
  end if;

  raise exception using
    errcode = 'BL002',
    message = format('%s är append-only: rader kan inte ändras', tg_table_name),
    hint = 'Rätta med en ny rad.';
end
$$;

-- -----------------------------------------------------------------------------
-- Awish sent: Awishs order ersätter Nayax-ordern för samma köp.
-- -----------------------------------------------------------------------------
create function private.orders_replace_nayax() returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_provider text;
  v_nayax public.orders;
begin
  if new.machine_id is null or new.stock_gap_from is not null then
    return null;
  end if;
  -- Bara när ordern just fick automat (ny order, eller kopplad i kön).
  if tg_op = 'UPDATE' and old.machine_id is not null then
    return null;
  end if;
  select ds.provider::text into v_provider
  from public.data_sources ds
  where ds.organization_id = new.organization_id and ds.id = new.data_source_id;
  if v_provider is null or v_provider not in ('awish_grpc', 'awish_web', 'awish_csv', 'awish_extension') then
    return null;
  end if;
  -- Samma lås som avstämningen (src/server/nayax/reconcile.ts), före allt annat i ordern (även
  -- försäljningshändelsen i t50): en Nayax-order som skapas samtidigt syns här när låset är
  -- taget (ny ögonblicksbild per sats), och låsen tas alltid i samma ordning.
  perform pg_advisory_xact_lock(hashtextextended('binderlab:nayax-match:' || new.organization_id::text, 0));
  if exists (
    select 1 from public.orders p
    where p.organization_id = new.organization_id and p.replaced_by_order_id = new.id
  ) then
    return null;
  end if;
  -- Ett köp som avstämningen redan matchat mot den här ordern ersätter inget.
  if exists (
    select 1 from public.nayax_transactions n
    where n.organization_id = new.organization_id and n.order_id = new.id
      and n.status = 'matched_awish'
  ) then
    return null;
  end if;

  select p.* into v_nayax
  from public.orders p
  join public.data_sources ds on ds.organization_id = p.organization_id and ds.id = p.data_source_id
  where p.organization_id = new.organization_id
    and ds.provider = 'nayax'
    and p.replaced_by_order_id is null
    and p.machine_id = new.machine_id
    and p.amount_ore = new.amount_ore
    and p.ordered_at between new.ordered_at - interval '3 minutes' and new.ordered_at + interval '3 minutes'
  order by abs(extract(epoch from (p.ordered_at - new.ordered_at))), p.ordered_at, p.id
  limit 1
  for update of p;
  if v_nayax.id is null then
    return null;
  end if;

  if private.is_closed_day(v_nayax.organization_id, v_nayax.business_date) then
    -- Den stängda månaden ändras inte: Nayax-ordern räknas kvar där, och Awishs (sena)
    -- order räknas inte, så att köpet räknas en gång.
    update public.orders p
    set replaced_by_order_id = new.id
    where p.organization_id = v_nayax.organization_id and p.id = v_nayax.id;
    if v_nayax.test_purchase_at is null then
      update public.orders o
      set test_purchase_at = now()
      where o.organization_id = new.organization_id and o.id = new.id
        and o.test_purchase_at is null;
    end if;
  else
    update public.orders p
    set replaced_by_order_id = new.id,
        test_purchase_at = coalesce(p.test_purchase_at, now())
    where p.organization_id = v_nayax.organization_id and p.id = v_nayax.id;
  end if;

  -- Packet dras en gång (samma regel som för en preliminär order från saldot): Awishs
  -- försäljningshändelse (t50_sale_event) ersätter Nayax-orderns, utom när en inventering
  -- ligger mellan Awishs ordertid och Nayax-händelsen.
  delete from public.stock_events e
  where e.organization_id = v_nayax.organization_id
    and e.order_id = v_nayax.id
    and e.kind = 'sale'
    and not exists (
      select 1 from public.stock_events c
      where c.organization_id = e.organization_id
        and c.location_id = e.location_id
        and c.title_id = e.title_id
        and c.kind = 'count'
        and c.occurred_at > new.ordered_at
        and (c.occurred_at, c.seq) < (e.occurred_at, e.seq)
    );
  return null;
end
$$;

revoke all on function private.orders_replace_nayax() from public;

create trigger t44_nayax_replace after insert or update of machine_id on public.orders
  for each row execute function private.orders_replace_nayax();

-- -----------------------------------------------------------------------------
-- set_test_purchase: en ersatt order ändras inte (annars som i 20270104000100_saknade_kop.sql).
-- -----------------------------------------------------------------------------
create or replace function public.set_test_purchase(
  p_organization_id uuid,
  p_order_id uuid,
  p_test boolean
)
returns timestamptz
language plpgsql security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if not private.has_role(p_organization_id, 'owner', 'admin') then
    raise exception using errcode = '42501', message = 'Bara ägare och admin kan markera testköp.';
  end if;
  if p_order_id is null or p_test is null then
    raise exception using errcode = '22023', message = 'Ange order och om den är ett testköp.';
  end if;

  select * into v_order
  from public.orders o
  where o.organization_id = p_organization_id and o.id = p_order_id
  for update;
  if v_order.id is null then
    raise exception using errcode = '22023', message = 'Ordern finns inte.';
  end if;

  if p_test = (v_order.test_purchase_at is not null) then
    return v_order.test_purchase_at;
  end if;

  if v_order.replaced_by_order_id is not null then
    raise exception using errcode = '22023',
      message = case when v_order.stock_gap_from is not null
                     then 'Köpet från saldot är ersatt av en annan order och räknas redan inte.'
                     else 'Köpet från Nayax är ersatt av Awishs order och räknas redan inte.' end;
  end if;

  update public.orders o
  set test_purchase_at = case when p_test then now() end
  where o.organization_id = p_organization_id and o.id = p_order_id
  returning o.test_purchase_at into v_order.test_purchase_at;

  return v_order.test_purchase_at;
end
$$;

revoke all on function public.set_test_purchase(uuid, uuid, boolean) from public, anon;
grant execute on function public.set_test_purchase(uuid, uuid, boolean) to authenticated;

-- -----------------------------------------------------------------------------
-- Token för Nayax Lynx API (Vault). Samma mönster som awish_save_credentials.
-- -----------------------------------------------------------------------------
create function public.nayax_save_token(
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
    raise exception 'Bara ägare och administratörer får spara token för Nayax.'
      using errcode = '42501';
  end if;
  perform 1
  from public.data_sources ds
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id
    and ds.provider = 'nayax' and ds.archived_at is null
  for update;
  if not found then
    raise exception 'Datakällan finns inte.' using errcode = 'P0002';
  end if;
  if v_token is null then
    raise exception 'Klistra in token från Nayax.' using errcode = '22023';
  end if;
  if char_length(v_token) > 4000 or v_token ~ '[[:cntrl:][:space:]]' then
    raise exception 'Token får vara högst 4000 tecken utan mellanslag eller radbrytningar.'
      using errcode = '22023';
  end if;

  v_name := p_organization_id::text || '/nayax:' || p_data_source_id::text;
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(
      jsonb_build_object('token', v_token)::text,
      v_name,
      'Binderlab: Nayax Lynx API-token för en datakälla'
    );
  else
    perform vault.update_secret(v_secret_id, jsonb_build_object('token', v_token)::text);
  end if;

  v_hints := jsonb_build_object(
    'tokenLast4', private.awish_secret_hint(v_token),
    'savedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  );
  update public.data_sources ds
  set secret_ref = v_name,
      config = jsonb_set(
        ds.config,
        '{nayax}',
        coalesce(ds.config -> 'nayax', '{}'::jsonb) || jsonb_build_object('token', v_hints)
      )
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id;
  return v_hints;
end
$$;

revoke all on function public.nayax_save_token(uuid, uuid, text) from public, anon;
grant execute on function public.nayax_save_token(uuid, uuid, text) to authenticated;

-- Servern (systemrollen) läser token inför ett anrop till Nayax.
create function private.nayax_read_token(p_data_source_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb ->> 'token'
  from public.data_sources ds
  join vault.decrypted_secrets s on s.name = ds.secret_ref
  where ds.id = p_data_source_id and ds.provider = 'nayax'
    and ds.secret_ref like ds.organization_id::text || '/nayax:%'
$$;

revoke all on function private.nayax_read_token(uuid) from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Täckningen per automat (private.sales_data_until_rows) räknar bara Awishs källor: varken
-- saldot eller Nayax säger hur långt Awish-datat räcker. Annars som i
-- 20270104000100_saknade_kop.sql.
-- -----------------------------------------------------------------------------
create or replace function private.sales_data_until_rows(p_organization_id uuid, p_at timestamptz)
returns table (
  machine_id uuid,
  data_source_id uuid,
  source_name text,
  manual boolean,
  data_until timestamptz,
  synced_at timestamptz,
  last_order_at timestamptz
)
language sql stable security definer
set search_path = ''
as $$
  with src as (
    select d.id, d.name, d.provider,
           (d.provider in ('awish_csv', 'manual_csv')) as manual,
           greatest(
             d.last_synced_at,
             (select max(i.finished_at) from public.imports i
              where i.organization_id = d.organization_id and i.data_source_id = d.id
                and i.status = 'succeeded' and i.finished_at <= p_at)
           ) as synced_at,
           (select max(o.ordered_at) from public.orders o
            where o.organization_id = d.organization_id and o.data_source_id = d.id
              and o.ordered_at <= p_at and o.ordered_at > p_at - interval '70 days') as last_order_at
    from public.data_sources d
    where d.organization_id = p_organization_id and d.archived_at is null
      and d.provider not in ('awish_stock_gap', 'nayax')
  ),
  cov as (
    select src.*,
           case when src.manual then src.last_order_at
                else least(greatest(src.synced_at, src.last_order_at), p_at) end as until_at
    from src
  ),
  latest as (
    select distinct on (o.machine_id) o.machine_id, o.data_source_id, o.ordered_at
    from public.orders o
    where o.organization_id = p_organization_id and o.machine_id is not null
      and o.stock_gap_from is null
      and o.data_source_id in (select src.id from src)
      and o.ordered_at <= p_at and o.ordered_at > p_at - interval '70 days'
    order by o.machine_id, o.ordered_at desc
  ),
  fallback as (
    select * from cov where cov.until_at is not null order by cov.until_at desc limit 1
  )
  select m.id,
         coalesce(c.id, f.id),
         coalesce(c.name, f.name),
         coalesce(c.manual, f.manual),
         coalesce(c.until_at, f.until_at),
         coalesce(c.synced_at, f.synced_at),
         l.ordered_at
  from public.machines m
  left join latest l on l.machine_id = m.id
  left join cov c on c.id = l.data_source_id
  left join fallback f on c.id is null
  where m.organization_id = p_organization_id and m.archived_at is null
    and ((select auth.uid()) is null
         or private.has_role(p_organization_id, 'owner', 'admin', 'viewer', 'refiller'))
$$;

-- -----------------------------------------------------------------------------
-- Assistentens vy: en ny kolumn sist (create or replace får bara lägga till sist).
--   fran_nayax  ordern lästes in från Nayax (Awish saknade köpet). ersatt_av_awish gäller
--               nu också en Nayax-order som Awishs order ersatt.
-- -----------------------------------------------------------------------------
create or replace view assistant.orders with (security_invoker = true) as
select
  o.organization_id,
  o.id as order_id,
  o.business_date as datum,
  (o.ordered_at at time zone org.timezone) as tid,
  (o.ordered_at at time zone org.timezone)::time as klockslag,
  extract(hour from (o.ordered_at at time zone org.timezone))::integer as timme,
  extract(isodow from o.business_date)::integer as veckodag,
  (array['måndag', 'tisdag', 'onsdag', 'torsdag', 'fredag', 'lördag', 'söndag'])[
    extract(isodow from o.business_date)::integer
  ] as veckodag_namn,
  extract(week from o.business_date)::integer as iso_vecka,
  m.code as automat_kod,
  m.name as automat,
  pl.butik,
  pl.ort,
  coalesce(tm.name, t.name) as titel,
  coalesce(tm.series, t.series) as serie,
  coalesce(tm.own_product, t.own_product, false) as eget_pack,
  o.raw_title as awish_namn,
  round(o.amount_ore / 100.0, 2) as belopp_kr,
  round(pp.unit_cost_ore / 100.0, 2) as inkop_kr,
  round(pp.customer_price_ore / 100.0, 2) as kundpris_kr,
  (o.test_purchase_at is not null) as ar_testkop,
  (o.amount_ore = 100) as ar_1kr,
  o.payment_method as betalsatt,
  (o.stock_gap_from is not null) as fran_saldot,
  (o.replaced_by_order_id is not null) as ersatt_av_awish,
  (ds.provider = 'nayax') as fran_nayax
from public.orders o
join public.organizations org on org.id = o.organization_id
join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
left join public.titles t on t.organization_id = o.organization_id and t.id = o.title_id
left join public.titles tm on tm.organization_id = t.organization_id and tm.id = t.merged_into_id
left join lateral (
  select s.name as butik, s.city as ort
  from public.machine_placements p
  join public.stores s on s.organization_id = p.organization_id and s.id = p.store_id
  where p.organization_id = o.organization_id
    and p.machine_id = o.machine_id
    and p.valid_from <= o.business_date
    and (p.valid_to is null or p.valid_to >= o.business_date)
  order by p.valid_from desc
  limit 1
) pl on true
left join lateral (
  select x.unit_cost_ore, x.customer_price_ore
  from public.purchase_prices x
  where x.organization_id = o.organization_id
    and x.title_id = coalesce(tm.id, o.title_id)
    and x.valid_from <= o.business_date
  order by x.valid_from desc
  limit 1
) pp on true
where o.organization_id = any (array(select private.orgs_with_role('owner', 'admin')));
