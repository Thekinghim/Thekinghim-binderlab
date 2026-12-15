-- =============================================================================
-- De långa jobben anropas 4 minuter efter Awish-synken, inte 2.
--
-- pg_cron anropar appen genom pg_net (private.cron_call). Bokföringen (:37), kontrollen
-- (:52) och veckosammanfattningen (:07) gick två minuter efter Awish-synken (*/5) och fick
-- nästan alltid "Error in the HTTP2 framing layer" utan att nå appen: anslutningen från
-- synken hade legat oanvänd i ungefär en minut, servern hade stängt den, och pg_net
-- (libcurl) återanvände den ändå. Gick synken inte igenom (anslutningen stängdes av
-- tidsgränsen) lyckades jobbet: alla lyckade anrop de senaste 14 dagarna kom efter ett
-- misslyckat Awish-anrop. AI-jobbet (:43) och Awish-versionen (:41) fick svar.
--
-- Fyra minuter efter synken (:x4 / :x9) har anslutningen legat oanvänd längre än libcurls
-- gräns (118 s), så pg_net öppnar en ny. Samma tillfällen per dygn som förut.
-- Misslyckas det blir det en varning, inte ett avbrott.
-- =============================================================================

do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null
     and to_regnamespace('net') is not null then
    begin
      if exists (select 1 from cron.job where jobname = 'binderlab-kontroll') then
        perform cron.unschedule('binderlab-kontroll');
      end if;
      perform cron.schedule('binderlab-kontroll', '54 3-9 * * *', 'select private.kontroll_cron_tick()');
    exception when others then
      raise warning 'Kontrollens schema (pg_cron) kunde inte ändras: %', sqlerrm;
    end;
    begin
      if exists (select 1 from cron.job where jobname = 'binderlab-bokforing') then
        perform cron.unschedule('binderlab-bokforing');
      end if;
      perform cron.schedule('binderlab-bokforing', '39 3,5 * * *', 'select private.bokforing_cron_tick()');
    exception when others then
      raise warning 'Bokföringens schema (pg_cron) kunde inte ändras: %', sqlerrm;
    end;
    begin
      if exists (select 1 from cron.job where jobname = 'binderlab-vecka') then
        perform cron.unschedule('binderlab-vecka');
      end if;
      perform cron.schedule('binderlab-vecka', '9 5,6,7 * * 1', 'select private.vecka_cron_tick()');
    exception when others then
      raise warning 'Veckosammanfattningens schema (pg_cron) kunde inte ändras: %', sqlerrm;
    end;
  end if;
end
$$;
