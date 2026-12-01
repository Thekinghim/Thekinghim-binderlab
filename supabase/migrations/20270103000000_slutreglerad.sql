-- =============================================================================
-- Slutreglerad betalning till en butik (store_payments.settled_in_full)
--
-- Butiken och ägaren kan komma överens om att en betalning är slutbeloppet för hela sin
-- period ("14 okt.–14 nov. är klart"). För en sådan betalning räknas varje del (en per
-- kalendermånad) som att den täcker det appen räknar att butiken ska ha för just de dagarna,
-- vad dagens uträkning än säger. Regeln står i src/server/settlements/advance.ts
-- (slutreglerad) och räknas i appen varje gång, så att den stämmer också om inköpspriser
-- ändras senare. Skillnaden mot appens uträkning visas bara för ägaren, som upplysning.
--
--   store_payments.settled_in_full  Betalningen är slutreglerad. Ägare och admin sätter och
--                                   tar bort den (en uppdatering av bara den kolumnen).
--   store_payments.settled_cover    Det som delarna räknas som per månad ({"2026-11": 342360}),
--                                   sparat av servern när betalningen markeras och när
--                                   obetalda avräkningar räknas om. Bara för butiksportalen,
--                                   som inte kan räkna själv (butiken läser aldrig inköpspriser):
--                                   portal_store_payments visar delen med det beloppet, så att
--                                   "Kvar" i portalen blir samma som ägaren betalar. Inget
--                                   annat läser kolumnen; ägarens vyer räknar beloppet på nytt.
--
-- Butiken ser aldrig att en betalning är slutreglerad eller någon skillnad: butiksrollen
-- läser inte tabellen (RLS), och portal_store_payments ger samma kolumner som förut.
--
-- Avräkningen: en avräkning får vara betald med betalningarna när delarna täcker den, eller
-- när en slutreglerad betalning har en del i månaden (appen avgör att den täcker beloppet).
--
-- Bara tillägg och utbytta funktioner. Den gamla koden läser inte de nya kolumnerna (de har
-- standardvärden) och skriver aldrig i dem.
-- =============================================================================

alter table public.store_payments
  add column settled_in_full boolean not null default false,
  add column settled_cover jsonb
    check (settled_cover is null or jsonb_typeof(settled_cover) = 'object');

comment on column public.store_payments.settled_in_full is
  'Slutreglerad: betalningen är slutbeloppet för hela perioden. Varje del räknas som det appen räknar för dagarna. Bara för ägare och admin.';
comment on column public.store_payments.settled_cover is
  'Det delarna i en slutreglerad betalning räknas som, per månad (öre). Sparas av servern för butiksportalen.';

-- En betalning ändras fortfarande inte, utom slutregleringen (och aktörskolumnen som nollas
-- när användaren raderas).
create or replace function private.store_payments_guard() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_part jsonb;
  v_prev_end date;
  v_start date;
  v_end date;
  v_month text;
  v_amount bigint;
  v_sum bigint := 0;
  v_n integer := 0;
  v_key text;
begin
  if tg_op = 'UPDATE' then
    -- Slutregleringen först: den kan ändras av ägaren (authenticated), som inte får anropa
    -- is_actor_anonymization.
    if (to_jsonb(new) - 'settled_in_full' - 'settled_cover' - 'updated_at')
       is not distinct from (to_jsonb(old) - 'settled_in_full' - 'settled_cover' - 'updated_at') then
      if not new.settled_in_full then
        new.settled_cover := null;
      end if;
      if new.settled_cover is not null then
        for v_key in select jsonb_object_keys(new.settled_cover) loop
          if v_key !~ '^\d{4}-(0[1-9]|1[0-2])$'
             or jsonb_typeof(new.settled_cover -> v_key) <> 'number'
             or (new.settled_cover ->> v_key) !~ '^\d+$' then
            raise exception using errcode = 'BL082', message = 'Slutregleringen har fel form.';
          end if;
        end loop;
      end if;
      return new;
    end if;
    if private.is_actor_anonymization(to_jsonb(old), to_jsonb(new)) then
      return new;
    end if;
    raise exception using
      errcode = 'BL082',
      message = 'En betalning ändras inte. Ta bort den och registrera den igen.';
  end if;
  if new.paid_on > ((now() at time zone 'Europe/Stockholm')::date + 1) then
    raise exception using errcode = '22023', message = 'Betaldagen kan inte vara i framtiden.';
  end if;
  if not new.settled_in_full then
    new.settled_cover := null;
  end if;
  for v_part in select e from jsonb_array_elements(new.parts) e loop
    v_n := v_n + 1;
    if jsonb_typeof(v_part) <> 'object'
       or jsonb_typeof(v_part -> 'amountOre') <> 'number'
       or jsonb_typeof(v_part -> 'start') <> 'string'
       or jsonb_typeof(v_part -> 'end') <> 'string'
       or jsonb_typeof(v_part -> 'month') <> 'string'
       or (v_part ->> 'month') !~ '^\d{4}-(0[1-9]|1[0-2])$'
       or (v_part ->> 'start') !~ '^\d{4}-\d{2}-\d{2}$'
       or (v_part ->> 'end') !~ '^\d{4}-\d{2}-\d{2}$'
       or (v_part ->> 'amountOre') !~ '^\d+$' then
      raise exception using errcode = 'BL082', message = 'Betalningens delar har fel form.';
    end if;
    v_start := (v_part ->> 'start')::date;
    v_end := (v_part ->> 'end')::date;
    v_month := v_part ->> 'month';
    v_amount := (v_part ->> 'amountOre')::bigint;
    if to_char(v_start, 'YYYY-MM') <> v_month or to_char(v_end, 'YYYY-MM') <> v_month
       or v_end < v_start
       or (v_prev_end is null and v_start <> new.period_start)
       or (v_prev_end is not null and v_start <> v_prev_end + 1) then
      raise exception using
        errcode = 'BL082',
        message = 'Betalningens delar ska följa perioden, en kalendermånad i taget.';
    end if;
    v_prev_end := v_end;
    v_sum := v_sum + v_amount;
  end loop;
  if v_n = 0 or v_prev_end <> new.period_end then
    raise exception using
      errcode = 'BL082',
      message = 'Betalningens delar ska följa perioden, en kalendermånad i taget.';
  end if;
  if v_sum <> new.amount_ore then
    raise exception using errcode = 'BL082', message = 'Delarna ska tillsammans bli beloppet.';
  end if;
  return new;
end
$$;

grant update (settled_in_full, settled_cover) on table public.store_payments to authenticated;

create policy store_payments_update on public.store_payments
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- Samma vakt som 20261221000000, men "betald med betalningarna" godtas också när en
-- slutreglerad betalning har en del i månaden: den delen räknas som butikens andel för sina
-- dagar (appen räknar det och avgör att avräkningen är täckt).
create or replace function private.store_settlements_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.paid_on is not null then
      raise exception using errcode = 'BL080', message = 'En ny avräkning kan inte vara betald.';
    end if;
    new.paid_by := null;
    new.paid_marked_at := null;
    new.paid_from_payments := false;
    return new;
  end if;
  if (new.store_id, new.month) is distinct from (old.store_id, old.month) then
    raise exception using errcode = 'BL080', message = 'Avräkningens butik och månad ändras inte.';
  end if;
  if old.paid_on is not null and new.paid_on is not null
     and (new.amount_ore, new.statement, new.calc_version, new.computed_at,
          new.corrections, new.paid_amount_ore, new.paid_from_payments)
         is distinct from (old.amount_ore, old.statement, old.calc_version, old.computed_at,
                           old.corrections, old.paid_amount_ore, old.paid_from_payments) then
    raise exception using errcode = 'BL081', message = 'Avräkningen är betald och räknas inte om.';
  end if;
  if new.paid_on is distinct from old.paid_on then
    if new.paid_on is not null and old.paid_on is null
       and (new.amount_ore, new.statement, new.corrections)
           is distinct from (old.amount_ore, old.statement, old.corrections) then
      raise exception using errcode = 'BL081', message = 'Markera som betald utan att ändra beloppet.';
    end if;
    if new.paid_on is not null
       and new.paid_on > ((now() at time zone 'Europe/Stockholm')::date + 1) then
      raise exception using errcode = '22023', message = 'Betaldatumet kan inte vara i framtiden.';
    end if;
    -- Betald med betalningarna bara när butikens betalningar för månaden täcker beloppet,
    -- eller en slutreglerad betalning gäller dagar i månaden.
    if new.paid_on is not null and new.paid_from_payments
       and coalesce((
         select sum((part ->> 'amountOre')::bigint)
         from public.store_payments p
         cross join lateral jsonb_array_elements(p.parts) part
         where p.organization_id = new.organization_id
           and p.store_id = new.store_id
           and part ->> 'month' = to_char(new.month, 'YYYY-MM')
       ), 0) < greatest(new.amount_ore, 1)
       and not exists (
         select 1
         from public.store_payments p
         cross join lateral jsonb_array_elements(p.parts) part
         where p.organization_id = new.organization_id
           and p.store_id = new.store_id
           and p.settled_in_full
           and part ->> 'month' = to_char(new.month, 'YYYY-MM')
       ) then
      raise exception using
        errcode = 'BL081',
        message = 'Avräkningen kan bara vara betald med betalningar som täcker den.';
    end if;
    if new.paid_on is null then
      if old.corrected_ore <> 0 then
        raise exception using
          errcode = 'BL081',
          message = 'Skillnaden ligger som rättelse på en senare avräkning. Ta bort rättelsen först.';
      end if;
      new.paid_by := null;
      new.paid_marked_at := null;
      new.paid_amount_ore := null;
      new.live_amount_ore := null;
      new.live_checked_at := null;
      new.paid_from_payments := false;
    else
      new.paid_by := auth.uid();
      new.paid_marked_at := now();
    end if;
  else
    new.paid_by := old.paid_by;
    new.paid_marked_at := old.paid_marked_at;
    if new.paid_on is null and new.paid_amount_ore is not null then
      raise exception using errcode = 'BL081', message = 'Betalt belopp sätts när avräkningen markeras som betald.';
    end if;
    if new.paid_on is null and new.paid_from_payments then
      raise exception using errcode = 'BL081', message = 'En obetald avräkning är inte betald med betalningar.';
    end if;
  end if;
  return new;
end
$$;

-- -----------------------------------------------------------------------------
-- Butiksportalen: samma kolumner som förut. En del av en slutreglerad betalning visas med
-- det den räknas som (settled_cover), annars det som betalades. Butiken får aldrig veta
-- att betalningen är slutreglerad.
-- -----------------------------------------------------------------------------
create or replace function public.portal_store_payments(p_store_id uuid)
returns table (
  payment_id uuid,
  paid_on date,
  month date,
  part_start date,
  part_end date,
  amount_ore bigint
)
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_org uuid := private.portal_require_store(p_store_id);
begin
  return query
    select x.id, x.paid_on, x.month, x.part_start, x.part_end, x.amount_ore
    from (
      select p.id, p.paid_on,
             (part ->> 'start')::date - (extract(day from (part ->> 'start')::date)::int - 1) as month,
             (part ->> 'start')::date as part_start, (part ->> 'end')::date as part_end,
             case
               when p.settled_in_full and p.settled_cover ? (part ->> 'month')
                 then (p.settled_cover ->> (part ->> 'month'))::bigint
               else (part ->> 'amountOre')::bigint
             end as amount_ore
      from public.store_payments p
      cross join lateral jsonb_array_elements(p.parts) part
      where p.organization_id = v_org
        and p.store_id = p_store_id
    ) x
    where x.amount_ore > 0
    order by x.part_start desc
    limit 200;
end
$$;

revoke all on function public.portal_store_payments(uuid) from public, anon;
grant execute on function public.portal_store_payments(uuid) to authenticated;
