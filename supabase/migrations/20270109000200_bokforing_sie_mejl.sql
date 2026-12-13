-- =============================================================================
-- Bokföring: månadens SIE-fil mejlas av sig själv till en importtjänst för Fortnox.
--
-- Ägaren skaffar en SIE-import ur Fortnox integrationsmarknad (tjänsten ger en egen
-- e-postadress; varje SIE-fil som mejlas dit blir ett verifikat i Fortnox) och lägger in
-- adressen under Ekonomi → Bokföring. Det schemalagda jobbet (/api/cron/bokforing) mejlar
-- sedan filen när månaden är slut och paketet är klart (src/server/bokforing/sie-mail.ts).
--
-- * bookkeeping_settings.sie_mail_to:   adressen hos importtjänsten, null = av.
-- * bookkeeping_settings.sie_mail_from: första månaden som mejlas (månadens första dag).
--   Äldre månader mejlas aldrig, så att det som redan är bokfört inte bokförs igen.
-- * bookkeeping_packages.sie_mail_state: null = inte mejlad, 'sending' = utskicket pågår
--   eller avbröts (oklart om filen kom fram: skickas inte igen av sig själv), 'sent' =
--   mejlad, 'failed' = leverantören nekade (provas igen nästa körning).
--   sie_mail_at, sie_mail_to och sie_mail_error säger när, vart och varför.
--   En månad mejlas en gång: jobbet tar raden med ett villkor på sie_mail_state innan
--   mejlet skickas. Bara servern (systemrollen) skriver, som resten av tabellen.
--
-- Additiv: nya kolumner, inget befintligt ändras. Ändringar loggas av t90_audit.
-- =============================================================================

alter table public.bookkeeping_settings
  add column sie_mail_to text
    check (sie_mail_to is null
           or (char_length(sie_mail_to) <= 254 and sie_mail_to ~ '^[^@[:space:]<>,;]+@[^@[:space:]<>,;]+$')),
  add column sie_mail_from date
    check (sie_mail_from is null or extract(day from sie_mail_from) = 1),
  add constraint bookkeeping_settings_sie_mail_pair
    check ((sie_mail_to is null) = (sie_mail_from is null));

comment on column public.bookkeeping_settings.sie_mail_to is
  'Bokföring: e-postadressen hos SIE-importen för Fortnox. Null = SIE-filen mejlas inte.';
comment on column public.bookkeeping_settings.sie_mail_from is
  'Bokföring: första månaden vars SIE-fil mejlas (månadens första dag).';

grant insert (sie_mail_to, sie_mail_from) on table public.bookkeeping_settings to authenticated;
grant update (sie_mail_to, sie_mail_from) on table public.bookkeeping_settings to authenticated;

alter table public.bookkeeping_packages
  add column sie_mail_state text
    check (sie_mail_state is null or sie_mail_state in ('sending', 'sent', 'failed')),
  add column sie_mail_at timestamptz,
  add column sie_mail_to text check (sie_mail_to is null or char_length(sie_mail_to) <= 254),
  add column sie_mail_error text
    check (sie_mail_error is null or char_length(sie_mail_error) <= 300);

comment on column public.bookkeeping_packages.sie_mail_state is
  'SIE-filen till Fortnox: null = inte mejlad, sending = pågår eller avbröts, sent = mejlad, failed = nekad (provas igen).';
