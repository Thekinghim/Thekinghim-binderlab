/**
 * Dagens försäljning för widgeten: per automat (även automater utan köp i dag), samma tid
 * i går och samma veckodag förra veckan. Räknade köp = inte testköp (test_purchase_at is
 * null; ersatta preliminära köp och testmaskinens köp är redan testköp). Med moms, som
 * kunderna betalade. Affärsdagen och klockslaget i organisationens tidszon.
 *
 * Körs av servern (inte under RLS) efter att nyckeln och rollen kontrollerats (./auth.ts).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db } from "@/db/client";
import { businessToday } from "@/server/data/core/loaders";

import { buildWidgetToday, type WidgetMachineRow, type WidgetToday } from "./model";

type Row = Record<string, unknown>;

async function rows<T extends Row>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

function isoMinusDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : new Date(v as string | Date).toISOString();

export async function loadWidgetToday(
  db: Db,
  organizationId: string,
  now: Date,
): Promise<WidgetToday> {
  const [org] = await rows<{ timezone: string }>(
    db,
    sql`select timezone from public.organizations where id = ${organizationId}::uuid`,
  );
  const timeZone = org?.timezone || "Europe/Stockholm";
  const today = businessToday(now, timeZone);
  const yesterday = isoMinusDays(today, 1);
  const lastWeek = isoMinusDays(today, 7);
  const nowIso = now.toISOString();

  const machineRows = await rows<{
    code: string;
    name: string;
    store: string | null;
    ore: string | number;
    n: string | number;
    last_at: string | Date | null;
  }>(
    db,
    sql`with sold as (
          select o.machine_id, sum(o.amount_ore)::bigint as ore, count(*)::int as n,
                 max(o.ordered_at) as last_at
            from public.orders o
           where o.organization_id = ${organizationId}::uuid
             and o.business_date = ${today}::date
             and o.test_purchase_at is null
           group by o.machine_id
        ),
        shown as (
          select m.id from public.machines m
           where m.organization_id = ${organizationId}::uuid
             and m.archived_at is null and not m.is_test and not m.is_example
             and (m.active_from is null or m.active_from <= ${today}::date)
             and (m.active_to is null or m.active_to >= ${today}::date)
          union
          select machine_id from sold where machine_id is not null
        )
        select coalesce(m.code, '') as code, coalesce(m.name, 'Utan automat') as name,
               st.name as store, coalesce(s.ore, 0) as ore, coalesce(s.n, 0) as n, s.last_at
          from shown x
          join public.machines m on m.id = x.id
          left join sold s on s.machine_id = x.id
          left join lateral (
            select mp.store_id from public.machine_placements mp
             where mp.organization_id = ${organizationId}::uuid and mp.machine_id = m.id
               and mp.valid_from <= ${today}::date
               and (mp.valid_to is null or mp.valid_to >= ${today}::date)
             order by mp.valid_from desc limit 1
          ) pl on true
          left join public.stores st on st.id = pl.store_id
        union all
        select '' as code, 'Utan automat' as name, null as store, s.ore, s.n, s.last_at
          from sold s where s.machine_id is null`,
  );

  // Samma klockslag i organisationens tidszon, i går och samma veckodag förra veckan.
  const [cmp] = await rows<{ y: string | number; w: string | number }>(
    db,
    sql`select
          coalesce(sum(o.amount_ore) filter (where o.business_date = ${yesterday}::date), 0) as y,
          coalesce(sum(o.amount_ore) filter (where o.business_date = ${lastWeek}::date), 0) as w
          from public.orders o
         where o.organization_id = ${organizationId}::uuid
           and o.business_date in (${yesterday}::date, ${lastWeek}::date)
           and o.test_purchase_at is null
           and (o.ordered_at at time zone ${timeZone})::time
               <= (${nowIso}::timestamptz at time zone ${timeZone})::time`,
  );

  const hourRows = await rows<{ h: string | number; ore: string | number }>(
    db,
    sql`select extract(hour from (o.ordered_at at time zone ${timeZone}))::int as h,
               sum(o.amount_ore)::bigint as ore
          from public.orders o
         where o.organization_id = ${organizationId}::uuid
           and o.business_date = ${today}::date
           and o.test_purchase_at is null
         group by 1`,
  );
  const hourOre = Array.from({ length: 24 }, () => 0);
  for (const r of hourRows) {
    const h = Number(r.h);
    if (h >= 0 && h < 24) hourOre[h] = (hourOre[h] ?? 0) + Number(r.ore);
  }

  const [sync] = await rows<{ at: string | Date | null }>(
    db,
    sql`select max(last_synced_at) as at from public.data_sources
         where organization_id = ${organizationId}::uuid and archived_at is null
           and status = 'active'`,
  );

  const machines: WidgetMachineRow[] = machineRows.map((r) => ({
    code: r.code,
    name: r.name,
    store: r.store,
    ore: Number(r.ore),
    count: Number(r.n),
    lastAt: iso(r.last_at),
  }));
  return buildWidgetToday(
    {
      date: today,
      timeZone,
      machines,
      yesterdayOre: Number(cmp?.y ?? 0),
      lastWeekOre: Number(cmp?.w ?? 0),
      syncedAt: iso(sync?.at ?? null),
      hourOre,
    },
    now,
  );
}
