-- =============================================================================
-- Kameralänk per automat: sidan där ägaren ser kameran vid automaten (kameratillverkarens
-- egen webbsida, med egen inloggning). Bara adressen sparas, aldrig bild, konto eller lösenord.
--
-- Knappen "Se kameran" på automatens sida visas bara för ägare och admin. RLS och rättigheter
-- oförändrade (tabellens befintliga policyer gäller). Bara tillägg.
-- =============================================================================

alter table public.machines
  add column if not exists camera_url text
    constraint machines_camera_url_check
      check (camera_url ~ '^https://[^[:space:]]+$' and char_length(camera_url) <= 500);

comment on column public.machines.camera_url is
  'Webbsidan där kameran vid automaten visas (https). null = ingen kamera.';
