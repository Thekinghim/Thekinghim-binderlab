-- =============================================================================
-- Gränsräknare i databasen (gäller alla serverinstanser).
--
-- Förut räknades gränserna för inloggning, assistent, sökning, provlarm, felanmälan och
-- signering i varje serverinstans minne (createRateLimiter). På Vercel kör flera instanser
-- samtidigt, så den som sprider sina försök över instanserna fick fler försök än gränsen.
-- Nu räknas de här, i en tabell som alla instanser delar. Inbjudningar och rapportutskick
-- får samtidigt en gräns (src/server/rate-limit-db.ts).
--
-- 1. private.rate_limit_buckets: ett fast fönster per nyckel (räknare, gräns, när fönstret
--    tar slut). Nyckeln bär sitt område och sin identitet, t.ex. 'login:pair:<ip>:<e-post>'.
--    Ingen roll utom ägaren (servern) läser eller skriver.
--
-- 2. private.rate_limit_consume(keys, limits, costs, windows_ms) → ms kvar till nytt
--    försök (0 = tillåtet). Kontrollerar och räknar alla nycklar i ett steg: är någon
--    nyckel spärrad räknas ingen. Raderna låses i nyckelordning, så två samtidiga anrop
--    räknas efter varandra och kan inte låsa varandra.
--
-- 3. private.rate_limit_reset(key): nollställer en nyckel (efter lyckad inloggning).
--
-- 4. private.rate_limit_purge(): tar bort fönster som gått ut (larmjobbet, en gång per dygn).
-- =============================================================================

create table private.rate_limit_buckets (
  key text primary key check (char_length(key) between 1 and 512),
  count integer not null check (count >= 0),
  "limit" integer not null check ("limit" >= 1),
  reset_at timestamptz not null
);

comment on table private.rate_limit_buckets is
  'Gränsräknare som alla serverinstanser delar: ett fast fönster per nyckel. Bara servern läser och skriver (rate_limit_consume).';
comment on column private.rate_limit_buckets.key is 'Område och identitet, t.ex. login:pair:<ip>:<e-post>.';
comment on column private.rate_limit_buckets."limit" is
  'Den lägsta gräns som nyckeln räknats mot i fönstret (en lägre gräns kan inte höjas av ett senare anrop).';
comment on column private.rate_limit_buckets.reset_at is 'När fönstret tar slut och räknaren börjar om.';

create index rate_limit_buckets_reset_idx on private.rate_limit_buckets (reset_at);

alter table private.rate_limit_buckets enable row level security;
revoke all on table private.rate_limit_buckets from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. rate_limit_consume
-- -----------------------------------------------------------------------------
create function private.rate_limit_consume(
  p_keys text[],
  p_limits integer[],
  p_costs integer[],
  p_windows_ms integer[]
)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_n int := coalesce(array_length(p_keys, 1), 0);
  v_retry bigint := 0;
  v_blocked boolean := false;
  r record;
begin
  if v_n = 0 then
    return 0;
  end if;
  if array_length(p_limits, 1) is distinct from v_n
     or array_length(p_costs, 1) is distinct from v_n
     or array_length(p_windows_ms, 1) is distinct from v_n then
    raise exception using errcode = '22023', message = 'rate_limit_consume: listorna har olika längd.';
  end if;

  -- Raderna finns innan de låses (samma ordning för alla anrop: inga dödlägen).
  insert into private.rate_limit_buckets (key, count, "limit", reset_at)
  select k.key, 0, greatest(k.lim, 1), v_now + make_interval(secs => k.win / 1000.0)
  from unnest(p_keys, p_limits, p_windows_ms) as k(key, lim, win)
  order by k.key
  on conflict (key) do nothing;

  -- Lås och börja om fönster som gått ut.
  for r in
    select b.key, b.reset_at
    from private.rate_limit_buckets b
    where b.key = any (p_keys)
    order by b.key
    for update
  loop
    if r.reset_at <= v_now then
      update private.rate_limit_buckets b
      set count = 0,
          "limit" = k.lim,
          reset_at = v_now + make_interval(secs => k.win / 1000.0)
      from (
        select x.key, max(greatest(x.lim, 1)) as lim, max(x.win) as win
        from unnest(p_keys, p_limits, p_windows_ms) as x(key, lim, win)
        group by x.key
      ) k
      where b.key = r.key and k.key = r.key;
    end if;
  end loop;

  -- Kontroll: någon nyckel som inte rymmer kostnaden?
  select coalesce(bool_or(b.count + k.cost > least(b."limit", k.lim)), false),
         coalesce(max(case when b.count + k.cost > least(b."limit", k.lim)
                           then ceil(extract(epoch from (b.reset_at - v_now)) * 1000)::bigint end), 0)
  into v_blocked, v_retry
  from (
    select x.key, min(greatest(x.lim, 1)) as lim, sum(greatest(x.cost, 1))::int as cost
    from unnest(p_keys, p_limits, p_costs) as x(key, lim, cost)
    group by x.key
  ) k
  join private.rate_limit_buckets b on b.key = k.key;

  if v_blocked then
    return greatest(v_retry, 1);
  end if;

  update private.rate_limit_buckets b
  set count = b.count + k.cost,
      "limit" = least(b."limit", k.lim)
  from (
    select x.key, min(greatest(x.lim, 1)) as lim, sum(greatest(x.cost, 1))::int as cost
    from unnest(p_keys, p_limits, p_costs) as x(key, lim, cost)
    group by x.key
  ) k
  where b.key = k.key;

  return 0;
end
$$;

comment on function private.rate_limit_consume(text[], integer[], integer[], integer[]) is
  'Kontrollerar och räknar ett försök för alla nycklar i ett steg. 0 = tillåtet, annars ms tills det spärrade fönstret tar slut.';

-- -----------------------------------------------------------------------------
-- 3. rate_limit_reset
-- -----------------------------------------------------------------------------
create function private.rate_limit_reset(p_key text)
returns void
language sql
set search_path = ''
as $$
  delete from private.rate_limit_buckets where key = p_key;
$$;

-- -----------------------------------------------------------------------------
-- 4. rate_limit_purge
-- -----------------------------------------------------------------------------
create function private.rate_limit_purge()
returns integer
language sql
set search_path = ''
as $$
  with gone as (
    delete from private.rate_limit_buckets where reset_at <= clock_timestamp() returning 1
  )
  select count(*)::int from gone;
$$;

revoke all on function private.rate_limit_consume(text[], integer[], integer[], integer[]) from public, anon, authenticated;
revoke all on function private.rate_limit_reset(text) from public, anon, authenticated;
revoke all on function private.rate_limit_purge() from public, anon, authenticated;
