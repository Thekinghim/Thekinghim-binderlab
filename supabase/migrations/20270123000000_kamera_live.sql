-- =============================================================================
-- Livebild från kameran vid automaten, inne i Binderlab.
--
-- * public.machines.camera_serial: vilken kamera i kontot som hör till automaten.
-- * private.kamera_secret_read / private.kamera_secret_save: bara servern (systemrollen), aldrig
--   klienterna. Hemligheterna ligger krypterade i Vault, per organisation:
--     '<org>/kamera-login'    kontots e-post och lösenord
--     '<org>/kamera-session'  inloggningen hos kameratjänsten (så att den återanvänds)
--     '<org>/kamera-svar'     svaret på en säkerhetskontroll medan en inloggning pågår
--
-- Behörigheten (ägare och admin) kontrolleras i src/server/kamera. Bara tillägg.
-- =============================================================================

alter table public.machines
  add column if not exists camera_serial text
    constraint machines_camera_serial_check check (camera_serial ~ '^[A-Za-z0-9_-]{6,40}$');

comment on column public.machines.camera_serial is
  'Kameran vid automaten (serienumret i kamerakontot). null = ingen livebild.';

create function private.kamera_secret_read(p_organization_id uuid, p_kind text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from vault.decrypted_secrets s
  where p_kind in ('login', 'session', 'svar')
    and s.name = p_organization_id::text || '/kamera-' || p_kind
$$;

revoke all on function private.kamera_secret_read(uuid, text)
  from public, anon, authenticated, service_role;

create function private.kamera_secret_save(p_organization_id uuid, p_kind text, p_value jsonb)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_name text := p_organization_id::text || '/kamera-' || p_kind;
  v_secret_id uuid;
begin
  if p_kind is null or p_kind not in ('login', 'session', 'svar') then
    raise exception 'Okänd uppgift för kameran.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.organizations o where o.id = p_organization_id) then
    raise exception 'Organisationen finns inte.' using errcode = 'P0002';
  end if;
  -- En i taget per hemlighet, så att två samtidiga sparningar inte skapar samma namn.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_name, 0));
  select s.id into v_secret_id from vault.decrypted_secrets s where s.name = v_name;
  if v_secret_id is null then
    perform vault.create_secret(
      coalesce(p_value, '{}'::jsonb)::text, v_name, 'Binderlab: kameran vid automaten'
    );
  else
    perform vault.update_secret(v_secret_id, coalesce(p_value, '{}'::jsonb)::text);
  end if;
end
$$;

revoke all on function private.kamera_secret_save(uuid, text, jsonb)
  from public, anon, authenticated, service_role;
