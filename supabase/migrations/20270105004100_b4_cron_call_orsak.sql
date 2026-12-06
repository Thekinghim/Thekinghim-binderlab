-- =============================================================================
-- Schemat säger varför det inte anropade (batch 4: larm som når ägaren)
--
-- private.cron_call gav null utan att spara något när adressen eller hemligheten saknades
-- i Vault (eller adressen inte var en https-adress). Då syntes ingenting i
-- private.cron_calls: vakten kunde bara se att jobbet inte körts, inte varför.
--
-- Nu sparas en rad i private.cron_calls med felet (request_id null, answered_at nu, felet i
-- klartext utan hemligheten) när anropet inte kan göras. Vakten läser raderna för 'awish'
-- och larmar efter tre misslyckade i rad ("Den schemalagda hämtningen från Awish går inte
-- igenom", src/analytics/watch/index.ts awishCronLine), och kontrollens rad säger varför.
--
-- Utan pg_net (lokalt och i CI, inget pg_cron) sparas ingenting, som förut: där anropar
-- inget schema något. Samma signatur och samma anrop när allt finns; loggningen ligger i
-- ett eget undantagsblock och stoppar aldrig anropet. Additivt: en ersatt funktion.
-- =============================================================================

create or replace function private.cron_call(p_job text, p_path text, p_timeout_ms integer)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
  v_request bigint;
  v_reason text;
begin
  if to_regnamespace('net') is null then
    return null;
  end if;
  select btrim(s.decrypted_secret) into v_url
  from vault.decrypted_secrets s where s.name = 'binderlab_app_url';
  select btrim(s.decrypted_secret) into v_secret
  from vault.decrypted_secrets s where s.name = 'binderlab_cron_secret';
  v_reason := case
    when v_url is null then
      'Adressen till appen (binderlab_app_url) saknas i Vault.'
    when v_url !~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' then
      'Adressen till appen (binderlab_app_url) i Vault är inte en https-adress utan sökväg.'
    when v_secret is null then
      'Hemligheten (binderlab_cron_secret) saknas i Vault.'
    when char_length(v_secret) < 16 then
      'Hemligheten (binderlab_cron_secret) i Vault är kortare än 16 tecken.'
  end;
  if v_reason is not null then
    -- Loggningen får aldrig stoppa schemat.
    begin
      insert into private.cron_calls (job, request_id, answered_at, error)
      values (p_job, null, now(), v_reason);
    exception when others then
      raise warning 'Anropet till % kunde inte loggas: %', p_job, sqlerrm;
    end;
    return null;
  end if;
  execute 'select net.http_get(url := $1, headers := $2, timeout_milliseconds := $3)'
    into v_request
    using v_url || p_path,
          jsonb_build_object('Authorization', 'Bearer ' || v_secret),
          p_timeout_ms;
  -- Loggningen får aldrig stoppa anropet.
  begin
    perform private.cron_collect();
    insert into private.cron_calls (job, request_id) values (p_job, v_request);
  exception when others then
    raise warning 'Anropet till % kunde inte loggas: %', p_job, sqlerrm;
  end;
  return v_request;
end
$$;

revoke all on function private.cron_call(text, text, integer)
  from public, anon, authenticated, service_role;
