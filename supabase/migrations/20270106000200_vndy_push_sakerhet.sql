-- =============================================================================
-- Vndy: säkrare sändning av antal (src/server/vndy/push.ts, docs/vndy-api.md)
--
-- Sändningen till Vndy är påslagen som standard. Tre tillägg så att en påfyllning aldrig
-- läggs till två gånger och aldrig försvinner:
--
-- * public.vndy_pushes.planned_seq: den högsta händelsen (stock_events.seq) i automatens lager
--   när planen lästes. Planen låser automatens lagerplats (for update), så ingen ny händelse
--   kan sparas där medan planen läses: en ändring i appen med ett högre seq är inte skickad
--   (hålls kvar mot Vndys antal och skickas i nästa sändning), även om sändningen sparades
--   senare. Null för äldre rader (då gäller created_at som förut).
-- * private.vndy_push_locks: en sändning i taget per automat (ett lån med en sluttid, så att
--   en avbruten sändning inte låser automaten för alltid). Bara servern.
-- * public.vndy_push_pending(org): automater vars senaste sändning till Vndy inte gått fram
--   (Fyll på: "Försök igen"), för ägare, admin och påfyllare. Inga kronor. Som
--   public.awish_push_pending.
-- =============================================================================

alter table public.vndy_pushes add column if not exists planned_seq bigint;

comment on column public.vndy_pushes.planned_seq is
  'Högsta stock_events.seq i automatens lager när planen lästes. Ändringar med högre seq är inte skickade.';

create table if not exists private.vndy_push_locks (
  organization_id uuid not null,
  machine_id uuid not null,
  holder uuid not null,
  locked_until timestamptz not null,
  primary key (organization_id, machine_id)
);

comment on table private.vndy_push_locks is
  'En sändning till Vndy i taget per automat (lånet gäller till locked_until). Bara servern.';

revoke all on table private.vndy_push_locks from public, anon, authenticated, service_role;

create or replace function public.vndy_push_pending(p_organization_id uuid)
returns table (machine_id uuid, failed_at timestamptz)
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
    select p.machine_id, p.created_at
    from (
      select distinct on (q.machine_id) q.machine_id, q.data_source_id, q.status, q.error_kind,
             q.created_at
      from public.vndy_pushes q
      where q.organization_id = p_organization_id
      order by q.machine_id, q.created_at desc, q.id desc
    ) p
    join public.machines m
      on m.organization_id = p_organization_id and m.id = p.machine_id
    where p.status = 'failed' and m.archived_at is null
      -- "Sparat, skickas strax" (error_kind 'pending'): sändningen pågår normalt just nu.
      and not (p.error_kind = 'pending' and p.created_at > now() - interval '5 minutes')
      -- Bara automater som fortfarande är kopplade till Vndy-källan.
      and exists (
        select 1 from public.source_machines sm
        join public.data_sources ds
          on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
        where sm.organization_id = p_organization_id and sm.machine_id = p.machine_id
          and sm.data_source_id = p.data_source_id
          and ds.provider = 'vndy' and ds.archived_at is null);
end
$$;

comment on function public.vndy_push_pending(uuid) is
  'Automater vars senaste sändning till Vndy inte gick fram (Fyll på: "Försök igen"). Ägare, admin, påfyllare (42501 annars).';

revoke all on function public.vndy_push_pending(uuid) from public, anon;
grant execute on function public.vndy_push_pending(uuid) to authenticated;
