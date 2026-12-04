-- =============================================================================
-- Nayax-inloggning (automatiskt): köpen från kortläsaren med ägarens eget användarnamn och
-- lösenord hos Nayax, när en Lynx-token inte räcker (403: användaren saknar Lynx-rollen).
-- Se docs/nayax.md ("Nayax-inloggning").
--
-- Bara tillägg:
-- * public.nayax_save_login (ägare och admin): användarnamn och lösenord i Vault
--   (hemligheten '<org>/nayax-login:<datakälla>'). I config syns bara användarnamnet och
--   läget (config.nayax.login), aldrig lösenordet eller en sessionstoken.
-- * public.nayax_delete_login (ägare och admin): tömmer hemligheterna och tar bort läget.
-- * private.nayax_read_login, private.nayax_read_session, private.nayax_save_session och
--   private.nayax_clear_session: bara servern (systemrollen), aldrig klienterna.
--   Sessionstoken från Nayax ligger i en egen hemlighet ('<org>/nayax-session:<datakälla>').
--
-- Inga nya tabeller och inga ändrade rättigheter för butiker, påfyllare eller läsare.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Spara användarnamn och lösenord (Vault). Samma mönster som public.nayax_save_token.
-- Nya uppgifter nollställer läget (också ett stoppat läge); en spärr hos Nayax
-- (lockedUntil) står kvar när användarnamnet är detsamma.
-- -----------------------------------------------------------------------------
create function public.nayax_save_login(
  p_organization_id uuid,
  p_data_source_id uuid,
  p_username text,
  p_password text
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_session text;
  v_secret_id uuid;
  v_username text := nullif(btrim(coalesce(p_username, '')), '');
  v_password text := coalesce(p_password, '');
  v_old jsonb;
  v_state jsonb;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får spara inloggningen till Nayax.'
      using errcode = '42501';
  end if;
  select ds.config #> '{nayax,login}' into v_old
  from public.data_sources ds
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id
    and ds.provider = 'nayax' and ds.archived_at is null
  for update;
  if not found then
    raise exception 'Datakällan finns inte.' using errcode = 'P0002';
  end if;
  if v_username is null then
    raise exception 'Skriv användarnamnet till Nayax.' using errcode = '22023';
  end if;
  if char_length(v_username) > 200 or v_username ~ '[[:cntrl:]]' then
    raise exception 'Användarnamnet får vara högst 200 tecken utan radbrytningar.'
      using errcode = '22023';
  end if;
  if v_password = '' then
    raise exception 'Skriv lösenordet till Nayax.' using errcode = '22023';
  end if;
  if char_length(v_password) > 200 or v_password ~ '[[:cntrl:]]' then
    raise exception 'Lösenordet får vara högst 200 tecken utan radbrytningar.'
      using errcode = '22023';
  end if;

  v_name := p_organization_id::text || '/nayax-login:' || p_data_source_id::text;
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(
      jsonb_build_object('usr', v_username, 'pwd', v_password)::text,
      v_name,
      'Binderlab: inloggning till Nayax för en datakälla'
    );
  else
    perform vault.update_secret(
      v_secret_id,
      jsonb_build_object('usr', v_username, 'pwd', v_password)::text
    );
  end if;

  -- En gammal sessionstoken hör till de gamla uppgifterna.
  v_session := p_organization_id::text || '/nayax-session:' || p_data_source_id::text;
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_session;
  if v_secret_id is not null then
    perform vault.update_secret(v_secret_id, '{}');
  end if;

  v_state := jsonb_build_object(
    'username', v_username,
    'savedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'halted', false
  );
  if v_old ->> 'username' = v_username and v_old ? 'lockedUntil' then
    v_state := v_state || jsonb_build_object('lockedUntil', v_old -> 'lockedUntil');
  end if;
  if v_old ? 'lastSignInAt' then
    -- Minsta tiden mellan två inloggningar räknas från förra försöket.
    v_state := v_state || jsonb_build_object('lastSignInAt', v_old -> 'lastSignInAt');
  end if;
  if v_old ? 'signInLeaseUntil' then
    -- En inloggning som pågår (t.ex. ett dubbelklick) får inte sällskap av en till.
    v_state := v_state || jsonb_build_object('signInLeaseUntil', v_old -> 'signInLeaseUntil');
  end if;

  update public.data_sources ds
  set config = jsonb_set(
        ds.config,
        '{nayax}',
        coalesce(ds.config -> 'nayax', '{}'::jsonb) || jsonb_build_object('login', v_state)
      )
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id;
  return jsonb_build_object('username', v_username, 'savedAt', v_state ->> 'savedAt');
end
$$;

revoke all on function public.nayax_save_login(uuid, uuid, text, text) from public, anon;
grant execute on function public.nayax_save_login(uuid, uuid, text, text) to authenticated;

-- -----------------------------------------------------------------------------
-- Ta bort inloggningen: hemligheterna töms och läget tas bort.
-- -----------------------------------------------------------------------------
create function public.nayax_delete_login(
  p_organization_id uuid,
  p_data_source_id uuid
) returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_secret_id uuid;
  v_name text;
begin
  if not private.has_role(p_organization_id, 'owner'::public.member_role, 'admin'::public.member_role) then
    raise exception 'Bara ägare och administratörer får ta bort inloggningen till Nayax.'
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
  foreach v_name in array array[
    p_organization_id::text || '/nayax-login:' || p_data_source_id::text,
    p_organization_id::text || '/nayax-session:' || p_data_source_id::text
  ] loop
    select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
    if v_secret_id is not null then
      perform vault.update_secret(v_secret_id, '{}');
    end if;
  end loop;
  update public.data_sources ds
  set config = jsonb_set(ds.config, '{nayax}', coalesce(ds.config -> 'nayax', '{}'::jsonb) - 'login')
  where ds.organization_id = p_organization_id and ds.id = p_data_source_id;
end
$$;

revoke all on function public.nayax_delete_login(uuid, uuid) from public, anon;
grant execute on function public.nayax_delete_login(uuid, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- Servern (systemrollen) läser inloggningen inför en inloggning hos Nayax.
-- -----------------------------------------------------------------------------
create function private.nayax_read_login(p_data_source_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.data_sources ds
  join vault.decrypted_secrets s
    on s.name = ds.organization_id::text || '/nayax-login:' || ds.id::text
  where ds.id = p_data_source_id and ds.provider = 'nayax' and ds.archived_at is null
$$;

revoke all on function private.nayax_read_login(uuid) from public, anon, authenticated, service_role;

-- Sessionstoken från Nayax (efter en lyckad inloggning).
create function private.nayax_read_session(p_data_source_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.data_sources ds
  join vault.decrypted_secrets s
    on s.name = ds.organization_id::text || '/nayax-session:' || ds.id::text
  where ds.id = p_data_source_id and ds.provider = 'nayax' and ds.archived_at is null
$$;

revoke all on function private.nayax_read_session(uuid) from public, anon, authenticated, service_role;

create function private.nayax_save_session(
  p_data_source_id uuid,
  p_token text,
  p_method text,
  p_expires_at timestamptz
) returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text;
  v_secret_id uuid;
  v_value text;
begin
  if p_method not in ('lynx-login', 'moma') then
    raise exception 'Okänt sätt att logga in.' using errcode = '22023';
  end if;
  if coalesce(p_token, '') = '' or char_length(p_token) > 8000 then
    raise exception 'Ogiltig sessionstoken.' using errcode = '22023';
  end if;
  select ds.organization_id::text || '/nayax-session:' || ds.id::text into v_name
  from public.data_sources ds
  where ds.id = p_data_source_id and ds.provider = 'nayax' and ds.archived_at is null;
  if v_name is null then
    raise exception 'Datakällan finns inte.' using errcode = 'P0002';
  end if;
  v_value := jsonb_build_object(
    'token', p_token,
    'method', p_method,
    'expiresAt', case when p_expires_at is null then null
                      else to_char(p_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') end
  )::text;
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(v_value, v_name, 'Binderlab: sessionstoken från Nayax för en datakälla');
  else
    perform vault.update_secret(v_secret_id, v_value);
  end if;
end
$$;

revoke all on function private.nayax_save_session(uuid, text, text, timestamptz)
  from public, anon, authenticated, service_role;

-- Glömmer sessionen. Med p_token bara om den sparade sessionen är just den (en körning med
-- en gammal session får aldrig radera en ny som en annan körning nyss sparade).
create function private.nayax_clear_session(p_data_source_id uuid, p_token text default null)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_secret_id uuid;
begin
  select s.id into v_secret_id
  from public.data_sources ds
  join vault.decrypted_secrets s
    on s.name = ds.organization_id::text || '/nayax-session:' || ds.id::text
  where ds.id = p_data_source_id and ds.provider = 'nayax'
    and (p_token is null or s.decrypted_secret::jsonb ->> 'token' = p_token);
  if v_secret_id is not null then
    perform vault.update_secret(v_secret_id, '{}');
  end if;
end
$$;

revoke all on function private.nayax_clear_session(uuid, text)
  from public, anon, authenticated, service_role;
