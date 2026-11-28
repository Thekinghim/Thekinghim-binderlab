-- =============================================================================
-- Assistenten v2: samtal, ordagrann historik, minne, åtgärder med bekräftelse och
-- påminnelser (docs/assistent-v2-plan.md, avsnitt 4, 5 och 7).
--
-- 1. assistant_conversations: ett samtal med systemsammanhanget fryst när samtalet
--    börjar (roll, modell, verktygslistans hash, systemblock 2). Skrivs bara av servern
--    via private.start_assistant_conversation (frågorna räknas i insert_assistant_log).
-- 2. assistant_logs.transcript: alla meddelanden som lades till under frågan, oförändrade
--    (thinking med signatur, tool_use, tool_result …). Skickas tillbaka i nästa fråga.
--    private.insert_assistant_log får parametern p_transcript.
-- 3. assistant_memories: organisationens minne (ägare och admin). Läggs i systemprompten
--    när ett samtal börjar.
-- 4. assistant_actions: åtgärder som assistenten föreslår och användaren bekräftar. Bara
--    servern skriver (security definer-funktioner): förslaget sparas med det exakta urvalet
--    och sammanfattningen; bekräftelsen tar raden en gång (proposed → running), kräver
--    samma användare, ägare eller admin nu och att förslaget inte har gått ut.
-- 5. reminders: påminnelser ("påminn mig söndag 20:00 …"). Visas i Att göra och skickas
--    som push i 5-minuterstickets jobb när tiden passerats.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Samtal
-- -----------------------------------------------------------------------------
create table public.assistant_conversations (
  id uuid primary key,
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid references auth.users (id) on delete set null,
  role public.member_role not null,
  model text not null check (char_length(model) between 1 and 100),
  tools_hash text not null check (char_length(tools_hash) between 1 and 100),
  -- Systemblock 2 som det byggdes när samtalet började (fryst, skickas byte för byte).
  system_context text not null check (char_length(system_context) <= 40000),
  title text not null default '' check (char_length(title) <= 200),
  questions integer not null default 0 check (questions >= 0),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

comment on table public.assistant_conversations is
  'Assistentens samtal: systemsammanhanget fryst när samtalet började. Skrivs bara av servern.';

create index assistant_conversations_user_idx
  on public.assistant_conversations (organization_id, user_id, updated_at desc);

alter table public.assistant_conversations alter column organization_id set statistics 0;

create trigger t00_forbid_org_change before update on public.assistant_conversations
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.assistant_conversations
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.assistant_conversations
  for each row execute function private.stamp_update();

alter table public.assistant_conversations enable row level security;
revoke all on table public.assistant_conversations from anon, authenticated;
grant select on table public.assistant_conversations to authenticated;

-- Samma läsregel som assistant_logs: egna samtal, ägare och admin ser organisationens.
create policy assistant_conversations_select on public.assistant_conversations
  for select to authenticated
  using (
    organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
    or (
      user_id = (select auth.uid())
      and (
        (
          role in ('owner', 'admin', 'viewer')
          and organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer')))
        )
        or (
          role = 'refiller'
          and organization_id = any (
            array(select private.orgs_with_role('owner', 'admin', 'refiller', 'viewer'))
          )
        )
      )
    )
  );

-- Startar ett samtal (eller returnerar false om id:t redan används av någon annan).
create function private.start_assistant_conversation(
  p_id uuid,
  p_organization_id uuid,
  p_role public.member_role,
  p_model text,
  p_tools_hash text,
  p_system_context text,
  p_title text
) returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_rows integer;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'Inte inloggad.';
  end if;
  if p_role is null or p_role in ('store', 'machine_refiller') or not exists (
    select 1 from public.memberships m
    where m.organization_id = p_organization_id and m.user_id = v_uid and m.role = p_role
  ) then
    raise exception using errcode = '42501', message = 'Rollen är inte din roll i organisationen.';
  end if;
  insert into public.assistant_conversations
    (id, organization_id, user_id, role, model, tools_hash, system_context, title)
  values
    (p_id, p_organization_id, v_uid, p_role, left(p_model, 100), left(p_tools_hash, 100),
     left(coalesce(p_system_context, ''), 40000), left(coalesce(p_title, ''), 200))
  on conflict (id) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end
$$;

revoke all on function private.start_assistant_conversation(
  uuid, uuid, public.member_role, text, text, text, text
) from public, anon;
grant execute on function private.start_assistant_conversation(
  uuid, uuid, public.member_role, text, text, text, text
) to authenticated;

-- -----------------------------------------------------------------------------
-- 2. Ordagrann historik i loggen
-- -----------------------------------------------------------------------------
alter table public.assistant_logs
  add column transcript jsonb not null default '[]'::jsonb
    check (jsonb_typeof(transcript) = 'array');

comment on column public.assistant_logs.transcript is
  'Meddelandena som lades till under frågan, oförändrade (thinking med signatur, tool_use, tool_result). Skickas tillbaka i nästa fråga i samtalet.';

drop function private.insert_assistant_log(
  uuid, uuid, public.member_role, text, text, text, text, text, jsonb, jsonb, jsonb, text, integer
);

create function private.insert_assistant_log(
  p_organization_id uuid,
  p_conversation_id uuid,
  p_role public.member_role,
  p_question text,
  p_answer text,
  p_status text,
  p_provider text,
  p_model text,
  p_tool_calls jsonb,
  p_verification jsonb,
  p_usage jsonb,
  p_error text,
  p_duration_ms integer,
  p_transcript jsonb default '[]'::jsonb
) returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'Inte inloggad.';
  end if;
  if p_role is null or p_role = 'store' or not exists (
    select 1 from public.memberships m
    where m.organization_id = p_organization_id
      and m.user_id = v_uid
      and m.role = p_role
  ) then
    raise exception using
      errcode = '42501',
      message = 'Rollen på raden är inte din roll i organisationen.';
  end if;

  insert into public.assistant_logs (
    organization_id, conversation_id, user_id, role, question, answer, status,
    provider, model, tool_calls, verification, usage, error, duration_ms, transcript
  ) values (
    p_organization_id, p_conversation_id, v_uid, p_role, p_question,
    coalesce(p_answer, ''), p_status, p_provider, p_model,
    coalesce(p_tool_calls, '[]'::jsonb), coalesce(p_verification, '{}'::jsonb),
    coalesce(p_usage, '{}'::jsonb), p_error, coalesce(p_duration_ms, 0),
    case when jsonb_typeof(p_transcript) = 'array' then p_transcript else '[]'::jsonb end
  )
  returning id into v_id;

  update public.assistant_conversations
     set questions = questions + 1
   where id = p_conversation_id and user_id = v_uid and organization_id = p_organization_id;
  return v_id;
end
$$;

revoke all on function private.insert_assistant_log(
  uuid, uuid, public.member_role, text, text, text, text, text, jsonb, jsonb, jsonb, text, integer,
  jsonb
) from public, anon;
grant execute on function private.insert_assistant_log(
  uuid, uuid, public.member_role, text, text, text, text, text, jsonb, jsonb, jsonb, text, integer,
  jsonb
) to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Minne
-- -----------------------------------------------------------------------------
create table public.assistant_memories (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  text text not null check (char_length(btrim(text)) between 2 and 300),
  kind text not null check (kind in ('namn', 'kostnad', 'preferens', 'fakta')),
  source_log_id uuid,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

comment on table public.assistant_memories is
  'Assistentens minne för organisationen (fakta som ägaren berättat). Ägare och admin.';

create index assistant_memories_org_idx
  on public.assistant_memories (organization_id, created_at desc) where archived_at is null;

alter table public.assistant_memories alter column organization_id set statistics 0;

create trigger t00_forbid_org_change before update on public.assistant_memories
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.assistant_memories
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.assistant_memories
  for each row execute function private.stamp_update();
create trigger t90_audit after insert or update or delete on public.assistant_memories
  for each row execute function private.audit();

alter table public.assistant_memories enable row level security;
revoke all on table public.assistant_memories from anon, authenticated;
grant select, insert, update on table public.assistant_memories to authenticated;

create policy assistant_memories_select on public.assistant_memories
  for select to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

create policy assistant_memories_insert on public.assistant_memories
  for insert to authenticated
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

create policy assistant_memories_update on public.assistant_memories
  for update to authenticated
  using (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))))
  with check (organization_id = any (array(select private.orgs_with_role('owner', 'admin'))));

-- -----------------------------------------------------------------------------
-- 4. Åtgärder med bekräftelse
-- -----------------------------------------------------------------------------
create table public.assistant_actions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid references auth.users (id) on delete set null,
  conversation_id uuid,
  kind text not null check (kind in (
    'testkop_markera', 'testkop_avmarkera', 'inkopspris', 'kundpris', 'paminnelse'
  )),
  -- Det exakta urvalet som körs vid bekräftelsen (t.ex. order-id:n), löst av servern.
  params jsonb not null check (jsonb_typeof(params) = 'object' and pg_column_size(params) <= 20000),
  -- Det som visas i kortet (byggt ur databasen).
  summary text not null check (char_length(summary) between 1 and 500),
  preview jsonb not null default '[]'::jsonb check (jsonb_typeof(preview) = 'array'),
  status text not null default 'proposed'
    check (status in ('proposed', 'running', 'done', 'failed', 'cancelled')),
  expires_at timestamptz not null,
  decided_at timestamptz,
  result jsonb,
  error text check (error is null or char_length(error) <= 1000),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

comment on table public.assistant_actions is
  'Åtgärder som assistenten föreslår och användaren bekräftar. Skrivs bara av servern.';

create index assistant_actions_user_idx
  on public.assistant_actions (organization_id, user_id, created_at desc);

alter table public.assistant_actions alter column organization_id set statistics 0;

create trigger t00_forbid_org_change before update on public.assistant_actions
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.assistant_actions
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.assistant_actions
  for each row execute function private.stamp_update();
create trigger t90_audit after insert or update or delete on public.assistant_actions
  for each row execute function private.audit();

alter table public.assistant_actions enable row level security;
revoke all on table public.assistant_actions from anon, authenticated;
grant select on table public.assistant_actions to authenticated;

create policy assistant_actions_select on public.assistant_actions
  for select to authenticated
  using (
    organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
    and (
      user_id = (select auth.uid())
      or organization_id = any (array(select private.orgs_with_role('owner')))
    )
  );

create function private.propose_assistant_action(
  p_organization_id uuid,
  p_conversation_id uuid,
  p_kind text,
  p_params jsonb,
  p_summary text,
  p_preview jsonb,
  p_ttl_minutes integer
) returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null or not exists (
    select 1 from public.memberships m
    where m.organization_id = p_organization_id and m.user_id = v_uid
      and m.role in ('owner', 'admin')
  ) then
    raise exception using errcode = '42501', message = 'Bara ägare och admin får åtgärder.';
  end if;
  if exists (
    select 1 from public.organizations o where o.id = p_organization_id and o.is_demo
  ) then
    raise exception using errcode = '42501', message = 'Inga åtgärder i demon.';
  end if;
  insert into public.assistant_actions
    (organization_id, user_id, conversation_id, kind, params, summary, preview, expires_at)
  values
    (p_organization_id, v_uid, p_conversation_id, p_kind, p_params, left(p_summary, 500),
     coalesce(p_preview, '[]'::jsonb),
     now() + make_interval(mins => least(greatest(coalesce(p_ttl_minutes, 30), 1), 120)))
  returning id into v_id;
  return v_id;
end
$$;

-- Tar förslaget en gång: proposed → running. Samma användare, ägare/admin nu, inte utgånget.
-- Returnerar raden som körs, eller ingen rad (redan tagen, utgången, avbruten, fel person).
create function private.claim_assistant_action(p_id uuid)
returns table (id uuid, organization_id uuid, kind text, params jsonb, summary text)
language plpgsql security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'Inte inloggad.';
  end if;
  return query
  update public.assistant_actions a
     set status = 'running', decided_at = now()
   where a.id = p_id
     and a.status = 'proposed'
     and a.user_id = v_uid
     and a.expires_at > now()
     and exists (
       select 1 from public.memberships m
       where m.organization_id = a.organization_id and m.user_id = v_uid
         and m.role in ('owner', 'admin')
     )
  returning a.id, a.organization_id, a.kind, a.params, a.summary;
end
$$;

create function private.finish_assistant_action(
  p_id uuid,
  p_ok boolean,
  p_result jsonb,
  p_error text
) returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.assistant_actions a
     set status = case when p_ok then 'done' else 'failed' end,
         result = p_result,
         error = left(p_error, 1000)
   where a.id = p_id and a.status = 'running' and a.user_id = (select auth.uid());
end
$$;

create function private.cancel_assistant_action(p_id uuid) returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  update public.assistant_actions a
     set status = 'cancelled', decided_at = now()
   where a.id = p_id and a.status = 'proposed' and a.user_id = (select auth.uid());
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end
$$;

revoke all on function private.propose_assistant_action(uuid, uuid, text, jsonb, text, jsonb, integer)
  from public, anon;
grant execute on function private.propose_assistant_action(uuid, uuid, text, jsonb, text, jsonb, integer)
  to authenticated;
revoke all on function private.claim_assistant_action(uuid) from public, anon;
grant execute on function private.claim_assistant_action(uuid) to authenticated;
revoke all on function private.finish_assistant_action(uuid, boolean, jsonb, text) from public, anon;
grant execute on function private.finish_assistant_action(uuid, boolean, jsonb, text) to authenticated;
revoke all on function private.cancel_assistant_action(uuid) from public, anon;
grant execute on function private.cancel_assistant_action(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. Påminnelser
-- -----------------------------------------------------------------------------
create table public.reminders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete restrict,
  user_id uuid not null references auth.users (id) on delete cascade,
  text text not null check (char_length(btrim(text)) between 2 and 300),
  due_at timestamptz not null,
  done_at timestamptz,
  notified_at timestamptz,
  source text not null default 'manual' check (source in ('manual', 'assistant')),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (organization_id, id)
);

comment on table public.reminders is
  'Påminnelser (Att göra och push när tiden passerats). Egna rader; ägare och admin ser organisationens.';

create index reminders_due_idx on public.reminders (due_at)
  where done_at is null and notified_at is null;
create index reminders_user_idx on public.reminders (organization_id, user_id, due_at);

alter table public.reminders alter column organization_id set statistics 0;

create trigger t00_forbid_org_change before update on public.reminders
  for each row execute function private.forbid_org_change();
create trigger t20_stamp_insert before insert on public.reminders
  for each row execute function private.stamp_insert();
create trigger t20_stamp_update before update on public.reminders
  for each row execute function private.stamp_update();
create trigger t90_audit after insert or update or delete on public.reminders
  for each row execute function private.audit();

alter table public.reminders enable row level security;
revoke all on table public.reminders from anon, authenticated;
grant select, insert, update, delete on table public.reminders to authenticated;

create policy reminders_select on public.reminders
  for select to authenticated
  using (
    organization_id = any (array(select private.orgs_with_role('owner', 'admin')))
    or (
      user_id = (select auth.uid())
      and organization_id = any (array(select private.orgs_with_role('viewer')))
    )
  );

create policy reminders_insert on public.reminders
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer')))
  );

create policy reminders_update on public.reminders
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer')))
  )
  with check (
    user_id = (select auth.uid())
    and organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer')))
  );

create policy reminders_delete on public.reminders
  for delete to authenticated
  using (
    user_id = (select auth.uid())
    and organization_id = any (array(select private.orgs_with_role('owner', 'admin', 'viewer')))
  );
