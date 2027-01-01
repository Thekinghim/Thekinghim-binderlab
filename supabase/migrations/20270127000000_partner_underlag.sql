-- =============================================================================
-- Underlaget till partnern som PDF (Pengar → Utbetalningar → Hitta period): bolagen som står
-- som avsändare och mottagare. Fritext som ägaren skriver, t.ex. "Bolaget AB (org.nr …)".
-- Samma behörighet som resten av avtalet (ägare och admin). Bara tillägg.
-- =============================================================================

alter table public.partner_agreements
  add column if not exists document_from text
    check (document_from is null or char_length(document_from) <= 300),
  add column if not exists document_to text
    check (document_to is null or char_length(document_to) <= 300);

comment on column public.partner_agreements.document_from is
  'Avsändaren på underlaget till partnern (partnerns bolag), fritext.';
comment on column public.partner_agreements.document_to is
  'Mottagaren på underlaget till partnern (vårt bolag), fritext.';
