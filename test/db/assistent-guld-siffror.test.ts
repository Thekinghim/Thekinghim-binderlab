/**
 * Guldfrågorna med rätt siffror: varje hjälpverktyg (och sql_fraga mot vyerna) körs mot den
 * påhittade fixturen, och förväntat värde räknas oberoende med egen SQL direkt mot
 * public-tabellerna (inte via verktygens kod, domänen eller vyerna).
 *
 * Kortavgiften sätts till 4 % (som i drift) och momsen är 0, så intäkt = betalt belopp och
 * vinst före andel = intäkt − 4 % − inköp. I går (fredag 27 nov.) läggs tre Kortpack A för
 * 59 kr ("black friday") till för fråga 3.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { toolContextFor } from "@/server/assistant/service";
import { machineStatusTool } from "@/server/assistant/tools/business";
import {
  intradayTool,
  paceTool,
  priceSimulationTool,
  storeResultTool,
} from "@/server/assistant/tools/helpers";
import { sqlTool } from "@/server/assistant/tools/sql";
import type { ToolContext } from "@/server/assistant/tools";

import { asPostgres, rows } from "./helpers";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

let fx: V2Fixture;
let ctx: ToolContext;

type R = Record<string, unknown>;
const q = <T extends R = R>(query: ReturnType<typeof sql>) =>
  asPostgres((tx) => rows<T>(tx, query));
const n = (v: unknown) => Number(v);

beforeAll(async () => {
  fx = await seedV2Fixture();
  // Black friday i går: tre extra Kortpack A för 59 kr i BL-T01.
  await q(sql`
    insert into public.orders (organization_id, data_source_id, external_id, raw_title, title_id,
                               ordered_at, amount_ore, payment_method, machine_id, source_hash)
    select ${fx.orgId}::uuid, ds.id, 'BF-' || g, 'Kortpack A', ${fx.titles.A}::uuid,
           '2026-11-27T14:00:00Z'::timestamptz + g * interval '1 minute', 5900, 'card',
           ${fx.machines.T01}::uuid, 'bf-' || ${fx.orgId} || '-' || g
    from public.data_sources ds, generate_series(1, 3) g
    where ds.organization_id = ${fx.orgId}::uuid`);
  await q(sql`update public.organization_settings set card_fee_bp = 400
              where organization_id = ${fx.orgId}::uuid`);
  const viewer = await fx.viewerOf(fx.owner);
  ctx = { ...toolContextFor(viewer, "owner", V2_NOW), demo: false };
});

/** Order utan testköp: summa och antal, med lokal tid (Stockholm). */
async function sums(where: ReturnType<typeof sql>) {
  const [r] = await q<{ n: number; ore: number }>(sql`
    select count(*)::int as n, coalesce(sum(o.amount_ore), 0)::bigint as ore
    from public.orders o
    where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null and ${where}`);
  return { orders: n(r!.n), ore: n(r!.ore) };
}
const beforeClock = sql`(o.ordered_at at time zone 'Europe/Stockholm')::time < '14:30'`;

describe("guldfrågorna: verktygens tal mot egen SQL", () => {
  it("1. dagslage: hittills, samma tid och hela dagen 4 lördagar, per automat, topp, prognos", async () => {
    const out = await intradayTool.run(ctx, {});
    const d = out.data as {
      hittills: { order: number; ore: number };
      jamforelse: Array<R & { datum: string; tillKlOre: number; helaDagenOre: number }>;
      perAutomat: Array<{ automat: string; hittills: { order: number } }>;
      toppTitlar: Array<{ titel: string; order: number }>;
      prognos: { ore: number; lagstOre: number; hogstOre: number };
    };
    const today = await sums(sql`o.business_date = '2026-11-28' and ${beforeClock}`);
    expect(d.hittills).toMatchObject({ order: today.orders, ore: today.ore });

    const dates = ["2026-11-21", "2026-11-14", "2026-11-07", "2026-10-31"];
    expect(d.jamforelse.map((w) => w.datum)).toEqual(dates);
    const shares: number[] = [];
    const whole: Array<{ to: number; all: number }> = [];
    for (const [i, date] of dates.entries()) {
      const to = await sums(sql`o.business_date = ${date}::date and ${beforeClock}`);
      const all = await sums(sql`o.business_date = ${date}::date`);
      expect(d.jamforelse[i]!.tillKlOre).toBe(to.ore);
      expect(d.jamforelse[i]!.helaDagenOre).toBe(all.ore);
      shares.push(to.ore / all.ore);
      whole.push({ to: to.ore, all: all.ore });
    }
    // Andelsmetoden: hittills ÷ medianandelen; intervallet hittills × hela/till per vecka.
    const sorted = [...shares].sort((a, b) => a - b);
    const median = (sorted[1]! + sorted[2]!) / 2;
    expect(d.prognos.ore).toBe(Math.round(today.ore / median));
    const per = whole.map((w) => Math.round((today.ore * w.all) / w.to));
    expect(d.prognos.lagstOre).toBe(Math.min(...per));
    expect(d.prognos.hogstOre).toBe(Math.max(...per));

    const perMachine = await q<{ code: string; n: number }>(sql`
      select m.code, count(*)::int as n from public.orders o join public.machines m on m.id = o.machine_id
      where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
        and o.business_date = '2026-11-28' and ${beforeClock}
      group by 1`);
    for (const m of perMachine) {
      const row = d.perAutomat.find((a) => a.automat.includes(`(${m.code})`));
      expect(row?.hittills.order, m.code).toBe(n(m.n));
    }
    const [top] = await q<{ name: string; n: number }>(sql`
      select t.name, count(*)::int as n from public.orders o join public.titles t on t.id = o.title_id
      where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
        and o.business_date = '2026-11-28' and ${beforeClock}
      group by 1 order by 2 desc, sum(o.amount_ore) desc limit 1`);
    expect(d.toppTitlar[0]).toMatchObject({ titel: top!.name, order: n(top!.n) });
  });

  it("2. dagslage veckor 1: förra lördagen samma tid och hela dagen", async () => {
    const out = await intradayTool.run(ctx, { veckor: 1 });
    const d = out.data as { jamforelse: Array<{ tillKlOre: number; helaDagenOre: number }> };
    const to = await sums(sql`o.business_date = '2026-11-21' and ${beforeClock}`);
    const all = await sums(sql`o.business_date = '2026-11-21'`);
    expect(d.jamforelse).toHaveLength(1);
    expect(d.jamforelse[0]).toMatchObject({ tillKlOre: to.ore, helaDagenOre: all.ore });
  });

  it("3. utan black friday-priset och fler köp av rabatten: sql_fraga mot vyerna", async () => {
    const query =
      "with igar as (select automat_kod, titel, count(*) as antal, sum(belopp_kr) as intakt_kr from orders where datum = '2026-11-27' and not ar_testkop and not ar_1kr group by 1, 2), fore as (select automat_kod, titel, max(pris_kr) as pris_kr from saljpris_dag where datum between '2026-11-13' and '2026-11-20' group by 1, 2) select sum(i.intakt_kr) as intakt_kr, sum(i.antal * coalesce(f.pris_kr, i.intakt_kr / i.antal)) as utan_rabatt_kr from igar i left join fore f using (automat_kod, titel)";
    const out = await sqlTool.run(ctx, { sql: query, syfte: "Igår med och utan rabatt" });
    const row = (out.data as { rader: R[] }).rader[0]!;
    const paid = await sums(sql`o.business_date = '2026-11-27' and o.amount_ore <> 100`);
    const [a] = await q<{ n: number }>(sql`
      select count(*)::int as n from public.orders o
      where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
        and o.business_date = '2026-11-27' and o.title_id = ${fx.titles.A}::uuid`);
    expect(n(row.intakt_kr) * 100).toBe(paid.ore);
    // Utan rabatt: varje Kortpack A för 79 kr (förra veckans pris), de tre för 59 kr + 20 kr.
    expect(n(row.utan_rabatt_kr) * 100).toBe(paid.ore + 3 * 2000);
    expect(n(a!.n)).toBeGreaterThan(3);

    const more =
      "select automat_kod, sum(antal) filter (where datum = '2026-11-27') as igar, sum(antal) filter (where datum = '2026-11-20') as forra_fredagen from dag_forsaljning where datum in ('2026-11-27', '2026-11-20') and titel is not null group by 1 order by 1";
    const out2 = await sqlTool.run(ctx, { sql: more, syfte: "Fler köp med rabatten?" });
    const own = await q<{ code: string; igar: number; forra: number }>(sql`
      select m.code,
             count(*) filter (where o.business_date = '2026-11-27')::int as igar,
             count(*) filter (where o.business_date = '2026-11-20')::int as forra
      from public.orders o join public.machines m on m.id = o.machine_id
      where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null and o.title_id is not null
        and o.business_date in ('2026-11-27', '2026-11-20')
      group by 1 order by 1`);
    expect(
      (out2.data as { rader: R[] }).rader.map((r) => [
        r.automat_kod,
        n(r.igar),
        n(r.forra_fredagen),
      ]),
    ).toEqual(own.map((r) => [r.code, n(r.igar), n(r.forra)]));
  });

  it("4. takt_i_automat BL-T01 sedan start: bara titlar i automaten, pack per vecka, saldo", async () => {
    const out = await paceTool.run(ctx, { automat: "BL-T01" });
    const d = out.data as {
      rader: Array<{ titel: string; dagar: number; salda: number; packPerVecka: string }>;
    };
    const own = await q<{ name: string; n: number }>(sql`
      select t.name, count(o.id)::int as n
      from public.machine_slots ms
      join public.titles t on t.id = ms.title_id
      left join public.orders o on o.organization_id = ms.organization_id and o.machine_id = ms.machine_id
        and o.title_id = ms.title_id and o.test_purchase_at is null and o.business_date >= '2026-10-15'
      where ms.machine_id = ${fx.machines.T01}::uuid and ms.valid_to is null
      group by 1`);
    // Påfylld 15 okt. → 28 nov. = 45 dagar; ingen dag slutsåld (60 pack, under 60 sålda).
    const expected = own
      .map((r) => ({ titel: r.name, salda: n(r.n), tenths: Math.round((n(r.n) * 70) / 45) }))
      .sort((a, b) => a.tenths - b.tenths);
    expect(d.rader.map((r) => r.titel).sort()).toEqual(expected.map((r) => r.titel).sort());
    for (const e of expected) {
      const row = d.rader.find((r) => r.titel === e.titel)!;
      expect(row.dagar).toBe(45);
      expect(row.salda).toBe(e.salda);
      expect(row.packPerVecka).toBe((e.tenths / 10).toFixed(1).replace(".", ","));
    }
    expect(d.rader[0]!.titel).toBe(expected[0]!.titel);
  });

  it("5. takt_i_automat 14 dagar: sålda per automat × titel och vad som kan läggas in", async () => {
    const out = await paceTool.run(ctx, { dagar: 14 });
    const d = out.data as {
      rader: Array<{ automat: string; titel: string; dagar: number; salda: number }>;
      ej_i_automat: Array<{ titel: string; iVartLager: number }>;
    };
    const own = await q<{ code: string; name: string; n: number }>(sql`
      select m.code, t.name, count(o.id)::int as n
      from public.machine_slots ms
      join public.machines m on m.id = ms.machine_id
      join public.titles t on t.id = ms.title_id
      left join public.orders o on o.organization_id = ms.organization_id and o.machine_id = ms.machine_id
        and o.title_id = ms.title_id and o.test_purchase_at is null and o.business_date >= '2026-11-15'
      where ms.organization_id = ${fx.orgId}::uuid and ms.valid_to is null
      group by 1, 2`);
    expect(d.rader).toHaveLength(own.length);
    for (const r of own) {
      const row = d.rader.find((x) => x.automat.includes(`(${r.code})`) && x.titel === r.name);
      expect(row, `${r.code} ${r.name}`).toMatchObject({ dagar: 14, salda: n(r.n) });
    }
    const [wh] = await q<{ q: number }>(sql`
      select sum(e.quantity)::int as q from public.stock_events e
      join public.stock_locations l on l.id = e.location_id
      where e.organization_id = ${fx.orgId}::uuid and l.kind = 'warehouse' and e.title_id = ${fx.titles.Lager}::uuid`);
    expect(d.ej_i_automat).toEqual([
      expect.objectContaining({ titel: "Kortpack Lager", iVartLager: n(wh!.q) }),
    ]);
  });

  it("6. butik_resultat Butik Alfa: intäkt, inköp på orderdagen, butikens andel enligt avtalet", async () => {
    const out = await storeResultTool.run(ctx, {
      butik: "Butik Alfa",
      fran: "2026-11-14",
      till: "2026-11-28",
      jamfor_fran: "2026-10-14",
      jamfor_till: "2026-11-13",
    });
    const d = out.data as Record<"period" | "jamforelse", R>;
    // Egen kalkyl: inköp = priset som gällde på orderdagen; butikens andel 50 % av
    // (intäkt − kortavgift − inköp), där inköpet från 1 nov. är pris mot kund om det finns (Kortpack A 45 kr).
    async function expected(from: string, to: string) {
      const [r] = await q<R>(sql`
        select count(*)::int as n, sum(o.amount_ore)::bigint as rev,
               sum(round(o.amount_ore * 0.04))::bigint as fee,
               sum(pp.unit_cost_ore)::bigint as cost,
               sum(case when o.business_date >= '2026-11-01'
                        then coalesce(pp.customer_price_ore, pp.unit_cost_ore)
                        else pp.unit_cost_ore end)::bigint as share_cost
        from public.orders o
        join public.machine_placements p on p.machine_id = o.machine_id and p.store_id = ${fx.stores.Alfa}::uuid
        join lateral (select x.unit_cost_ore, x.customer_price_ore from public.purchase_prices x
                      where x.title_id = o.title_id and x.valid_from <= o.business_date
                      order by x.valid_from desc limit 1) pp on true
        where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
          and o.business_date between ${from}::date and ${to}::date`);
      const rev = n(r!.rev);
      const cost = n(r!.cost);
      const fee = n(r!.fee);
      const share = (rev - fee - n(r!.share_cost)) / 2;
      return { orders: n(r!.n), rev, cost, fee, share, ours: rev - fee - cost - share };
    }
    for (const [key, from, to] of [
      ["period", "2026-11-14", "2026-11-28"],
      ["jamforelse", "2026-10-14", "2026-11-13"],
    ] as const) {
      const e = await expected(from, to);
      const row = d[key];
      expect(row.order, key).toBe(e.orders);
      expect(row.intaktOre, key).toBe(e.rev);
      expect(row.inkopOre, key).toBe(e.cost);
      expect(
        Math.abs(n(row.vinstForeButikensAndelOre) - (e.rev - e.fee - e.cost)),
        key,
      ).toBeLessThanOrEqual(e.orders);
      expect(Math.abs(n(row.butikensAndelOre) - e.share), key).toBeLessThanOrEqual(e.orders);
      expect(Math.abs(n(row.varDelOre) - e.ours), key).toBeLessThanOrEqual(e.orders);
    }
  });

  it("7. prissimulering Kortpack A med inköp 233 kr och nytt pris 299 kr", async () => {
    const out = await priceSimulationTool.run(ctx, {
      titlar: [{ titel: "Kortpack A", inkop_kr: 233, nytt_pris_kr: 299 }],
    });
    const t = (out.data as { titlar: R[] }).titlar[0]! as R & {
      nu: Record<string, string>;
      efter: Record<string, string>;
    };
    const [mode] = await q<{ p: number; avg: number }>(sql`
      select mode() within group (order by o.amount_ore)::int as p, avg(o.amount_ore)::float8 as avg
      from public.orders o
      where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
        and o.title_id = ${fx.titles.A}::uuid and o.business_date >= '2026-10-30'`);
    expect(n(mode!.p)).toBe(7900);
    const parse = (s: string) =>
      Number(
        s
          .replace(/[^\d,−-]/g, "")
          .replace("−", "-")
          .replace(",", "."),
      );
    // Kortavgift 4 %, moms 0: kvar före andel = 96 % av snittpriset i underlaget (som Inköpspriser,
    // med de tre för 59 kr) − inköp. Med nytt pris räknas varje order om till 299 kr.
    const avgLeft = Math.round(n(mode!.avg) * 0.96 - 23_300) / 100;
    expect(t.nuvarandePris).toMatch(/^79,00\skr$/);
    expect(parse(t.nu.kvarPerPackForeAndel!)).toBe(avgLeft);
    expect(parse(t.efter.kvarPerPackForeAndel!)).toBe(54.04);
    // Butikens andel per order enligt avtalen, oberoende räknad: Butik Alfa (BL-T01) 50 % och
    // Butik Beta (BL-T02, från 1 nov.) 40 % vinstdelning, från 1 nov. med pris mot kund 45 kr
    // som inköp (före dess med inköpet 233 kr: ingen vinst); Gamma och Delta 10 % provision.
    const [share] = await q<{ nu: number; efter: number }>(sql`
      with x as (
        select m.code, o.business_date as d, o.amount_ore::float8 as a from public.orders o
        join public.machines m on m.id = o.machine_id
        where o.organization_id = ${fx.orgId}::uuid and o.test_purchase_at is null
          and o.title_id = ${fx.titles.A}::uuid and o.business_date >= '2026-10-30')
      select avg(s.nu) as nu, avg(s.efter) as efter from x, lateral (select
        case when x.code = 'BL-T01' then 0.5 * greatest(0, 0.96 * x.a - case when x.d >= '2026-11-01' then 4500 else 23300 end)
             when x.code = 'BL-T02' then case when x.d >= '2026-11-01' then 0.4 * greatest(0, 0.96 * x.a - 4500) else 0 end
             else 0.1 * x.a end as nu,
        case when x.code = 'BL-T01' then 0.5 * greatest(0, 28704 - case when x.d >= '2026-11-01' then 4500 else 23300 end)
             when x.code = 'BL-T02' then case when x.d >= '2026-11-01' then 0.4 * (28704 - 4500) else 0 end
             else 0.1 * 29900 end as efter) s`);
    const near = (got: string, want: number) =>
      expect(Math.abs(parse(got) * 100 - want), `${got} mot ${want / 100}`).toBeLessThanOrEqual(2);
    near(t.nu.butikensAndelPerPack!, n(share!.nu));
    near(t.nu.varDelPerPack!, avgLeft * 100 - n(share!.nu));
    near(t.efter.butikensAndelPerPack!, n(share!.efter));
    near(t.efter.varDelPerPack!, 5404 - n(share!.efter));
  });

  it("8. lagerhandelser i dag: vem, roll och om Awish fick det", async () => {
    const out = await sqlTool.run(ctx, {
      sql: "select automat_kod, titel, typ, antal, vem_roll, awish_status from lagerhandelser where datum = '2026-11-28' order by tid",
      syfte: "Påfyllningar i dag",
    });
    const own = await q<R>(sql`
      select m.code, t.name, e.kind::text as kind, e.quantity, mem.role::text as role,
             (select a.kind from public.automation_log a where a.machine_id = m.id
               and a.occurred_at between e.occurred_at and e.occurred_at + interval '30 minutes'
               order by a.occurred_at limit 1) as push
      from public.stock_events e
      join public.stock_locations l on l.id = e.location_id
      join public.machines m on m.id = l.machine_id
      join public.titles t on t.id = e.title_id
      left join public.memberships mem on mem.user_id = e.performed_by and mem.organization_id = e.organization_id
      where e.organization_id = ${fx.orgId}::uuid and e.business_date = '2026-11-28' and e.kind <> 'sale'
      order by e.occurred_at`);
    const status = (k: unknown) =>
      k === "awish_push" ? "skickad" : k === "awish_push_failed" ? "misslyckad" : "ingen";
    expect(
      (out.data as { rader: R[] }).rader.map((r) => [
        r.automat_kod,
        r.titel,
        r.typ,
        n(r.antal),
        r.vem_roll,
        r.awish_status,
      ]),
    ).toEqual(own.map((r) => [r.code, r.name, r.kind, n(r.quantity), r.role, status(r.push)]));
  });

  it("9. automat_status: intern kod och Awish-enhetsnummer", async () => {
    const out = await machineStatusTool.run(ctx, { automat: "BL-T04" });
    const [own] = await q<{ code: string; no: string }>(sql`
      select m.code, sm.external_device_no as no from public.machines m
      join public.source_machines sm on sm.machine_id = m.id
      where m.id = ${fx.machines.T04}::uuid`);
    expect((out.data as { automater: R[] }).automater[0]).toMatchObject({
      kod: own!.code,
      awishEnhetsnummer: own!.no,
    });
  });
});
