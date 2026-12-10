-- =============================================================================
-- Fackvakt för Vndy: granskningens rättningar (bara tillägg, 20270107000000_fack_vakt.sql
-- ändras inte)
--
-- * public.vndy_lane_settings: orsaken 'needs_refund' ("köpet blev inte utlämnat") och ett köp
--   (count_trade_no) sätts bara av servern (synken, utan inloggad användare). Förut kunde en
--   påfyllare skriva dem direkt via PostgREST, som om Vndy sagt det. Nu ger det ett fel. En
--   användare som bara ändrar kapaciteten på ett fack som redan väntar på räkning efter ett köp
--   ändrar inte orsaken och stoppas inte. (Tid och person för statusen och created_by sätts
--   redan av triggrarna; insert gäller fortfarande hela raden, eftersom klienter som Drizzle
--   skickar alla kolumner med default.)
-- =============================================================================

create or replace function private.vndy_lane_settings_status() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Bara servern (ingen inloggad användare) anger att ett köp inte blev utlämnat.
  if auth.uid() is not null then
    if new.count_reason = 'needs_refund'
       and (tg_op = 'INSERT' or old.count_reason is distinct from 'needs_refund') then
      raise exception using errcode = '42501',
        message = 'Orsaken "köpet blev inte utlämnat" sätts bara av synken.';
    end if;
    if new.count_trade_no is not null
       and (tg_op = 'INSERT' or new.count_trade_no is distinct from old.count_trade_no) then
      raise exception using errcode = '42501',
        message = 'Köpet för ett fack sätts bara av synken.';
    end if;
  end if;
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
