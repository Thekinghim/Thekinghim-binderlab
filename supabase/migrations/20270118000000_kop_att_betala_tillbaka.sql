-- =============================================================================
-- Köp som ska betalas tillbaka till kunder (butiksrapporten och avräkningen).
--
-- Ett köp hos Vndy med status NEEDS_REFUND: kunden har betalat men varan kom (kanske) inte
-- ut. Hela köpet blev order (src/server/vndy/import.ts), och orderna räknas tills Vndy
-- betalar tillbaka (då blir de testköp). Butiksrapporten och avräkningen ska inte ge butiken
-- ersättning för dem medan de väntar: rapporten tar bort orderna ur butikens försäljning och
-- visar köpen på en egen rad (src/server/reports/sources.ts, queryCustomerRefundsDue).
--
-- Varför en funktion: vndy_transactions och vndy_order_products kan bara läsas av ägare och
-- admin (20270105005100_vndy.sql), men rapporterna och avräkningarna räknas också av läsaren
-- (förhandsvisningen, Utbetalning). Utan funktionen skulle läsaren få andra belopp än ägaren.
-- Funktionen ger bara det rapporten behöver (orderna, automaten, dagen, köpnumret och
-- beloppet), inga varor, fack, priser eller rådata från Vndy.
--
-- Behörighet: security definer med search_path = ''. En inloggad (eller rollen
-- authenticated/anon) måste vara ägare, admin eller läsare i organisationen (samma roller
-- som policyn orders_select), annars 42501. Systemet (jobben, utan inloggad användare)
-- släpps igenom. Bara EXECUTE för authenticated och service_role.
--
-- Vilka köp:
--   * outcome 'imported' med status NEEDS_REFUND (väntar på att Vndy betalar tillbaka), eller
--   * outcome 'refunded' med refund_open (återbetalt i en stängd månad: orderna räknas kvar)
--     och needs_refund_at satt: köpet stod som NEEDS_REFUND när det betalades tillbaka. Ett
--     vanligt köp (varan kom ut) som betalas tillbaka efter att månaden stängts hålls inte
--     utanför: butiken har redan fått sin del, och det är inget köp där varan inte kom ut;
--   * delivered_units är null (dagens regel: hela köpet blev order; med den äldre regeln blev
--     bara de utlämnade packen order, och dem behåller kunden);
--   * orderna räknas (test_purchase_at är null, som COUNTED_ORDER) och har affärsdag i
--     [p_start, p_end].
-- En rad per köp (köpdagen är ordernas första affärsdag i perioden).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- needs_refund_at: när köpet senast blev NEEDS_REFUND (status skrivs över av nästa status
-- från Vndy, så den behövs för att veta vad ett återbetalt köp var innan). Sätts av en
-- trigger när statusen blir NEEDS_REFUND och nollas när varan kom ut (DISPENSED, COMPLETED,
-- FREE_VEND_DISPENSED, samma klasser som src/server/vndy/parse.ts). Andra statusar
-- (REFUNDED, CHARGE_VOIDED, väntande) behåller värdet.
-- -----------------------------------------------------------------------------
alter table public.vndy_transactions add column needs_refund_at timestamptz;

comment on column public.vndy_transactions.needs_refund_at is
  'När köpet senast fick status NEEDS_REFUND (null = aldrig, eller varan kom ut efteråt). Sätts av triggern vndy_transactions_needs_refund.';

create function private.vndy_transactions_needs_refund()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  s text := upper(btrim(new.vndy_status));
begin
  if s = 'NEEDS_REFUND' then
    new.needs_refund_at := coalesce(
      case when tg_op = 'UPDATE' then old.needs_refund_at end,
      new.needs_refund_at,
      clock_timestamp()
    );
  elsif s in ('DISPENSED', 'COMPLETED', 'FREE_VEND_DISPENSED') then
    new.needs_refund_at := null;
  elsif tg_op = 'UPDATE' then
    new.needs_refund_at := old.needs_refund_at;
  end if;
  return new;
end
$$;

create trigger vndy_transactions_needs_refund
  before insert or update on public.vndy_transactions
  for each row execute function private.vndy_transactions_needs_refund();

-- Köp som står som NEEDS_REFUND nu. Redan återbetalda köp går inte att avgöra (statusen är
-- överskriven): de räknas som förut.
update public.vndy_transactions
  set needs_refund_at = coalesce(updated_at, created_at)
  where upper(btrim(vndy_status)) = 'NEEDS_REFUND';

create function private.report_customer_refunds_due(
  p_organization_id uuid,
  p_start date,
  p_end date
)
returns table (
  order_ids uuid[],
  machine_id uuid,
  business_date date,
  trade_no text,
  amount_ore bigint,
  packs integer,
  paid_at timestamptz,
  refunded boolean
)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  -- Klienten (som i private.orders_stock_gap_insert_guard): en inloggad, eller rollen
  -- authenticated/anon. Systemet (postgres, service_role) har ingen inloggad användare.
  if ((select auth.uid()) is not null
      or session_user in ('anon', 'authenticated')
      or coalesce(current_setting('role', true), 'none') in ('anon', 'authenticated'))
     and not private.has_role(p_organization_id, 'owner', 'admin', 'viewer') then
    raise exception using errcode = '42501', message = 'Bara ägare, admin och läsare ser order.';
  end if;
  if p_start is null or p_end is null or p_end < p_start then
    raise exception using errcode = '22023', message = 'Ogiltig period.';
  end if;

  return query
    select array_agg(o.id order by o.id),
           (array_agg(o.machine_id order by o.business_date, o.id))[1],
           min(o.business_date),
           t.trade_no,
           sum(o.amount_ore)::bigint,
           count(*)::integer,
           t.created_at_source,
           (t.outcome = 'refunded')
    from public.vndy_transactions t
    join public.vndy_order_products v
      on v.organization_id = t.organization_id and v.transaction_id = t.id
    join public.orders o
      on o.organization_id = v.organization_id and o.id = v.order_id
    where t.organization_id = p_organization_id
      and t.delivered_units is null
      and ((t.outcome = 'imported' and upper(btrim(t.vndy_status)) = 'NEEDS_REFUND')
           or (t.outcome = 'refunded' and t.refund_open and t.needs_refund_at is not null))
      and o.test_purchase_at is null
      and o.business_date between p_start and p_end
    -- En rad per köp, också om köpets order har fått olika affärsdagar.
    group by t.id, t.trade_no, t.created_at_source, t.outcome
    order by min(o.business_date), t.created_at_source, t.trade_no;
end
$$;

revoke all on function private.report_customer_refunds_due(uuid, date, date) from public, anon;
grant execute on function private.report_customer_refunds_due(uuid, date, date)
  to authenticated, service_role;
