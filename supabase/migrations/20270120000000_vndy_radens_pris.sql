-- =============================================================================
-- Engångsrättning: köp från Vndy med flera varor fick fel belopp per vara.
--
-- Vndys finalPrice är radens pris (alla pack av varan), men lästes som pris per pack. Köpets
-- summa var rätt, men flera av en vara tog pengar från de andra varorna i samma köp.
-- src/server/vndy/parse.ts är rättad för nya köp; här rättas de sparade.
--
-- * Bara köp vars rader summerar till köpets belopp och vars alla order finns kvar med samma
--   summa. Köpets summa ändras aldrig (kontrolleras nedan, annars rullas allt tillbaka).
-- * Köp i stängda månader rörs inte.
-- * Order är annars låsta (t10_immutable). Låset lyfts bara i den här transaktionen, och varje
--   ändring loggas som vanligt (t90_audit).
-- =============================================================================
set local lock_timeout = '10s';

alter table public.orders disable trigger t10_immutable;

do $$
declare
  v_before numeric;
  v_after numeric;
  v_changed integer;
begin
  create temporary table vndy_row_fix on commit drop as
  with item as (
    select t.id as tx_id, t.organization_id, t.data_source_id, t.trade_no, t.total_ore,
           i.ord as item_no,
           (i.item ->> 'finalPriceOre')::bigint as row_ore,
           (i.item ->> 'quantity')::integer as qty
    from public.vndy_transactions t
    cross join lateral jsonb_array_elements(t.items) with ordinality as i(item, ord)
    where t.outcome in ('imported', 'refunded') and t.delivered_units is null and t.total_ore > 0
  ), ok as (
    select tx_id from item
    group by tx_id, total_ore
    having count(*) > 1 and max(qty) > 1
       and bool_and(row_ore is not null and row_ore >= 0 and qty >= 1)
       and sum(row_ore) = total_ore
  ), pack as (
    select i.tx_id, i.total_ore, o.id as order_id, o.organization_id, o.business_date,
           o.amount_ore as old_ore,
           -- Radens pris delat på antalet; ören som blir över på de första packen.
           i.row_ore / i.qty + case when k.n <= i.row_ore % i.qty then 1 else 0 end as new_ore
    from item i
    join ok using (tx_id)
    cross join lateral generate_series(1, i.qty) as k(n)
    left join public.orders o
      on o.organization_id = i.organization_id and o.data_source_id = i.data_source_id
     and o.external_id = i.trade_no || ':' || i.item_no || ':' || k.n
  ), whole as (
    select tx_id from pack
    group by tx_id, total_ore
    having bool_and(order_id is not null)
       and sum(old_ore) = total_ore and sum(new_ore) = total_ore
       and not bool_or(private.is_closed_day(organization_id, business_date))
  )
  select p.tx_id, p.order_id, p.old_ore, p.new_ore
  from pack p join whole using (tx_id)
  where p.old_ore <> p.new_ore;

  if exists (select 1 from vndy_row_fix group by tx_id having sum(old_ore) <> sum(new_ore)) then
    raise exception 'Ett köps summa skulle ändras. Inget rättas.';
  end if;

  select coalesce(sum(amount_ore), 0) into v_before from public.orders;
  update public.orders o set amount_ore = f.new_ore from vndy_row_fix f where o.id = f.order_id;
  get diagnostics v_changed = row_count;
  select coalesce(sum(amount_ore), 0) into v_after from public.orders;
  if v_before <> v_after then
    raise exception 'Försäljningens summa ändrades. Inget rättas.';
  end if;
  raise notice 'Rättade % order i % köp.', v_changed,
    (select count(distinct tx_id) from vndy_row_fix);
end
$$;

alter table public.orders enable trigger t10_immutable;
