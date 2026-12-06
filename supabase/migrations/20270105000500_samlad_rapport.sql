-- =============================================================================
-- Samlad butiksrapport: en rapport till en butiksägare (public.store_owners) för alla dess
-- valda butiker, med en sektion per butik och ett fakturablock. Se src/reports/store-group.ts
-- och src/server/reports/service.ts.
--
-- Bara tillägg:
-- * reports.store_owner_id: butiksägaren som en samlad rapport gäller (bara den typen).
--   Versioner av samma rapport (arkivets "ersatt") är samma typ, period och ägare.
-- * report_recipients.store_owner_id: butiksägaren som en mottagare av typen store_group
--   hör till (bara den typen; mottagaren skapas av appen från ägarens e-post).
--
-- Butiksportalen ändras inte: portal_reports, portal_report och lagringsregeln för PDF:en
-- visar bara store_statement för butikens egen butik, så en samlad rapport syns aldrig där.
-- Inga ändrade rättigheter: RLS på reports och report_recipients gäller som förut (ägare och
-- admin skriver, läsaren läser).
-- =============================================================================

alter table public.reports add column store_owner_id uuid;
alter table public.reports
  add constraint reports_store_owner_fk foreign key (organization_id, store_owner_id)
    references public.store_owners (organization_id, id) on delete restrict;
alter table public.reports
  add constraint reports_store_owner_kind_check check (
    (kind = 'store_group_statement') = (store_owner_id is not null)
  );
create index reports_store_owner_idx on public.reports (organization_id, store_owner_id)
  where store_owner_id is not null;

comment on column public.reports.store_owner_id is
  'Butiksägaren som en samlad butiksrapport (store_group_statement) gäller; annars null.';

alter table public.report_recipients add column store_owner_id uuid;
alter table public.report_recipients
  add constraint report_recipients_store_owner_fk foreign key (organization_id, store_owner_id)
    references public.store_owners (organization_id, id) on delete restrict;
alter table public.report_recipients
  add constraint report_recipients_store_owner_kind_check check (
    (kind = 'store_group') = (store_owner_id is not null)
  );

comment on column public.report_recipients.store_owner_id is
  'Butiksägaren som en mottagare av typen store_group hör till; annars null.';
