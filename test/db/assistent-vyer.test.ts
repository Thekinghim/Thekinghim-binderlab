/**
 * Vyerna i schemat assistant (20270102000000_assistent_vyer.sql) under RLS: kolumner, lokal
 * tid i organisationens tidszon, inköpspriset som gällde på orderdagen, testköpsflaggan,
 * dagar i automaten, vem som fyllde på och Awish-status. Bara ägare och admin ser rader.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { asUser, rows, type TestUser } from "./helpers";
import { seedV2Fixture, type V2Fixture } from "./assistent-v2-fixture";
import { ASSISTANT_VIEWS } from "@/server/assistant/tools/sql-guard";

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

const select = <T extends Record<string, unknown>>(user: TestUser, query: ReturnType<typeof sql>) =>
  asUser(user, (tx) => rows<T>(tx, query));

describe("vyerna i assistant", () => {
  it("alla vyer finns, är security_invoker och läses av authenticated men inte anon", async () => {
    const views = await select<{ name: string; invoker: boolean; anon: boolean }>(
      fx.owner,
      sql`select c.relname as name,
                 coalesce('security_invoker=true' = any (c.reloptions), false) as invoker,
                 has_table_privilege('anon', c.oid, 'SELECT') as anon
          from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'assistant' order by 1`,
    );
    expect(views.map((v) => v.name).sort()).toEqual([...ASSISTANT_VIEWS].sort());
    expect(views.every((v) => v.invoker && !v.anon)).toBe(true);
  });

  it("orders: lokal tid, veckodag, inköpspris som gällde, testköp och 1 kr", async () => {
    const r = await select<Record<string, unknown>>(
      fx.owner,
      sql`select datum::text, klockslag::text, timme, veckodag, veckodag_namn, automat_kod, butik,
                 titel, belopp_kr::float, inkop_kr::float, kundpris_kr::float, ar_testkop, ar_1kr
          from assistant.orders where organization_id = ${fx.orgId}::uuid
            and datum = '2026-11-28' and automat_kod = 'BL-T01' order by klockslag`,
    );
    expect(r.length).toBeGreaterThan(0);
    // Kl. 10 lokal tid (09:00 UTC i november), lördag.
    expect(r[0]).toMatchObject({
      datum: "2026-11-28",
      timme: 10,
      veckodag: 6,
      veckodag_namn: "lördag",
      butik: "Butik Alfa",
    });
    const a = await select<{ inkop_kr: number; kundpris_kr: number }>(
      fx.owner,
      sql`select inkop_kr::float, kundpris_kr::float from assistant.orders
          where organization_id = ${fx.orgId}::uuid and titel = 'Kortpack A' limit 1`,
    );
    expect(a[0]).toEqual({ inkop_kr: 40, kundpris_kr: 45 });
    const flags = await select<{ test: number; one: number }>(
      fx.owner,
      sql`select count(*) filter (where ar_testkop)::int as test, count(*) filter (where ar_1kr)::int as one
          from assistant.orders where organization_id = ${fx.orgId}::uuid`,
    );
    expect(flags[0]).toEqual({ test: 1, one: 3 });
  });

  it("dag_forsaljning räknar inte testköp", async () => {
    const [r] = await select<{ n: number }>(
      fx.owner,
      sql`select coalesce(sum(antal), 0)::int as n from assistant.dag_forsaljning
          where organization_id = ${fx.orgId}::uuid and datum = '2026-11-26' and automat_kod = 'BL-T01'`,
    );
    const [o] = await select<{ n: number }>(
      fx.owner,
      sql`select count(*)::int as n from assistant.orders
          where organization_id = ${fx.orgId}::uuid and datum = '2026-11-26' and automat_kod = 'BL-T01'`,
    );
    expect(r!.n).toBe(o!.n - 1);
  });

  it("automater har Awish-enhetsnumret och automat_innehall dagar i automaten", async () => {
    const m = await select<{ kod: string; awish_enhetsnummer: string }>(
      fx.owner,
      sql`select kod, awish_enhetsnummer from assistant.automater
          where organization_id = ${fx.orgId}::uuid order by kod`,
    );
    expect(m.map((x) => x.kod)).toEqual(["BL-T01", "BL-T02", "BL-T03", "BL-T04"]);
    expect(m[3]!.awish_enhetsnummer).toBe("90004");
    const c = await select<{ titel: string; i_automaten_sedan: string; dagar_i_automaten: number }>(
      fx.owner,
      sql`select titel, i_automaten_sedan::text, dagar_i_automaten from assistant.automat_innehall
          where organization_id = ${fx.orgId}::uuid and automat_kod = 'BL-T01' order by titel`,
    );
    expect(c.map((x) => x.titel)).toEqual([
      "Kortpack A",
      "Kortpack B",
      "Kortpack C",
      "Mystery pack",
    ]);
    expect(c[0]!.i_automaten_sedan).toBe("2026-10-15");
    expect(c[0]!.dagar_i_automaten).toBeGreaterThanOrEqual(44);
  });

  it("lagerhandelser: vem, roll och Awish-status", async () => {
    const r = await select<{
      automat_kod: string;
      typ: string;
      vem_roll: string;
      awish_status: string;
    }>(
      fx.owner,
      sql`select automat_kod, typ, vem_roll, awish_status from assistant.lagerhandelser
          where organization_id = ${fx.orgId}::uuid and datum = '2026-11-28' order by tid`,
    );
    expect(r).toEqual([
      { automat_kod: "BL-T03", typ: "refill", vem_roll: "refiller", awish_status: "skickad" },
      { automat_kod: "BL-T01", typ: "count", vem_roll: "owner", awish_status: "misslyckad" },
    ]);
  });

  it("titlar visar vad som finns i vårt lager men inte i någon automat", async () => {
    const [r] = await select<{ i_vart_lager: number; i_automater: number }>(
      fx.owner,
      sql`select i_vart_lager, i_automater from assistant.titlar
          where organization_id = ${fx.orgId}::uuid and titel = 'Kortpack Lager'`,
    );
    expect(r).toEqual({ i_vart_lager: 30, i_automater: 0 });
  });

  it.each(["viewer", "refiller"] as const)(
    "%s ser 0 rader i varje vy, även med direkt select",
    async (role) => {
      for (const view of ASSISTANT_VIEWS) {
        const [r] = await select<{ n: number }>(
          fx[role],
          sql.raw(`select count(*)::int as n from assistant.${view}`),
        );
        expect(r!.n, view).toBe(0);
      }
    },
  );

  it("ägaren ser aldrig en annan organisations rader", async () => {
    for (const view of ASSISTANT_VIEWS) {
      const [r] = await select<{ n: number }>(
        fx.owner,
        sql.raw(
          `select count(*)::int as n from assistant.${view} where organization_id <> '${fx.orgId}'`,
        ),
      );
      expect(r!.n, view).toBe(0);
    }
  });
});
