-- =============================================================================
-- Städar anslutningar som en frusen eller avbruten funktion har lämnat mitt i en
-- transaktion. Gränsen i rlsSetup (src/db/client.ts) gäller först efter "begin", så en
-- transaktion som fastnar precis i början höll sin plats tills funktionen dödades. Tar
-- platserna slut faller nästa sida ("Sidan kunde inte laddas").
--
-- Bara appens egna anslutningar som väntar på klienten (ClientRead) och har stått helt
-- stilla: en fråga som arbetar, väntar på ett lås eller kopierar data rörs aldrig.
-- Transaktionen rullas tillbaka av Postgres.
-- =============================================================================

create function private.stada_hangda_fragor(stilla interval default interval '60 seconds')
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  select count(*) filter (where pg_catalog.pg_terminate_backend(a.pid))::integer
  from pg_catalog.pg_stat_activity a
  where a.backend_type = 'client backend'
    and a.datname = pg_catalog.current_database()
    and a.usename = session_user
    and a.pid <> pg_catalog.pg_backend_pid()
    and a.xact_start is not null
    and a.wait_event = 'ClientRead'
    and a.state in ('active', 'idle in transaction', 'idle in transaction (aborted)')
    and a.state_change < pg_catalog.clock_timestamp() - stilla
    and a.query !~* '^\s*copy\y'
    and a.application_name !~* '^(psql|pg_dump|pg_restore|supabase)'
$$;

revoke all on function private.stada_hangda_fragor(interval)
  from public, anon, authenticated, service_role;

do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    begin
      perform cron.schedule('binderlab-hangda-fragor', '* * * * *',
        'select private.stada_hangda_fragor()');
    exception when others then
      raise warning 'Städningen av hängda frågor (pg_cron) kunde inte schemaläggas: %', sqlerrm;
    end;
  end if;
end
$$;
