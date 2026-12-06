-- =============================================================================
-- Varje påfyllning når Awish, eller säger tydligt att den inte gjorde det (batch 1).
--
-- 1. automation_log får kolumnen title_id och tre nya sorter:
--    - 'awish_undo': Ångra efter Klar i Fyll på (eller i butikens Fyll på) när Awish redan
--      kan ha fått det påfyllda antalet. En rad per automat och titel, units = ångrade pack.
--      En sändning till Awish kan bara HÖJA ett fack, så Awish visar fortfarande de ångrade
--      packen. Nästa läsning av facken drar då inte packen ur vårt lager en gång till och
--      skriver inte tillbaka Awishs högre antal (src/server/awish/stock.ts).
--    - 'awish_undo_cleared': Awish visar inte längre de ångrade packen (någon rättade facket
--      i Awish, eller sändningen gick aldrig fram). Ångringen väntar inte längre.
--    - 'awish_push_manual': påfyllningen sparades, men inget skickar antalet till Awish
--      (automaten är inte kopplad i Awish, eller sändningen är avstängd). Ägaren behöver
--      skriva antalet i Awish själv.
-- 2. public.awish_undo_pending(org): ångringar som Awish ännu inte visar, för Fyll på
--    (raden "Awish visar fortfarande 8 – rätta facket i Awish"). Ägare, admin, påfyllare.
--
-- Additivt: en ny kolumn (null för alla gamla rader), en bredare kontroll och en ny funktion.
-- "Väntar"-logiken, Värde och dagliga kontrollen läser bara sina egna sorter och ändras inte.
-- =============================================================================

alter table public.automation_log add column title_id uuid;

alter table public.automation_log
  add constraint automation_log_title_fk foreign key (organization_id, title_id)
  references public.titles (organization_id, id) on delete set null (title_id);

alter table public.automation_log drop constraint automation_log_kind_check;
alter table public.automation_log add constraint automation_log_kind_check
  check (kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared', 'awish_push_retry',
                  'awish_undo', 'awish_undo_cleared', 'awish_push_manual'));

create index automation_log_undo_idx
  on public.automation_log (organization_id, machine_id, title_id, occurred_at desc)
  where kind in ('awish_undo', 'awish_undo_cleared');

comment on column public.automation_log.title_id is
  'Titeln för awish_undo och awish_undo_cleared (null för övriga sorter).';

comment on table public.automation_log is
  'Arbete som Binderlab gjort automatiskt (awish_push), sändningar till Awish som inte gick fram (awish_push_failed, awish_push_cleared), automatiska nya försök (awish_push_retry), ångrade påfyllningar som Awish ännu visar (awish_undo, awish_undo_cleared) och påfyllningar som Awish inte får automatiskt (awish_push_manual). Skrivs av servern, append-only.';

create function public.awish_undo_pending(p_organization_id uuid)
returns table (machine_id uuid, title_id uuid, units integer, undone_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or not private.has_role(p_organization_id, 'owner', 'admin', 'refiller') then
    raise exception using errcode = '42501', message = 'Du har inte behörighet till det här.';
  end if;
  return query
    select a.machine_id, a.title_id, sum(a.units)::integer, max(a.occurred_at)
    from public.automation_log a
    join public.machines m
      on m.organization_id = p_organization_id and m.id = a.machine_id
    where a.organization_id = p_organization_id
      and a.kind = 'awish_undo'
      and a.title_id is not null
      and m.archived_at is null
      and not exists (
        select 1 from public.automation_log c
        where c.organization_id = a.organization_id
          and c.machine_id = a.machine_id
          and c.title_id = a.title_id
          and c.kind = 'awish_undo_cleared'
          and c.occurred_at >= a.occurred_at
      )
    group by a.machine_id, a.title_id
    having sum(a.units) > 0;
end
$$;

comment on function public.awish_undo_pending(uuid) is
  'Ångrade påfyllningar som Awish ännu visar, per automat och titel (Fyll på). Ägare, admin, påfyllare (42501 annars).';

revoke all on function public.awish_undo_pending(uuid) from public, anon;
grant execute on function public.awish_undo_pending(uuid) to authenticated;
