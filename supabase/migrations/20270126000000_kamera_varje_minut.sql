-- =============================================================================
-- Rörelsenotisen hämtar händelserna varje minut (förut var femte). Läsningen är liten: ingen
-- inloggning hos kameratjänsten (src/server/kamera/inbox.ts). private.kamera_cron_tick()
-- anropar fortfarande appen bara när något är på tur.
-- =============================================================================

do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null
     and to_regnamespace('net') is not null then
    begin
      -- Samma namn: schemat byts ut.
      perform cron.schedule('binderlab-kamera', '* * * * *', 'select private.kamera_cron_tick()');
    exception when others then
      raise warning 'Kamerans schema (pg_cron) kunde inte ändras: %', sqlerrm;
    end;
  end if;
end
$$;
