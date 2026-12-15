/**
 * Nattens stängning av klara månader (closeDoneMonthsForAll i src/server/periods/service.ts),
 * mot testdatabasen. "I dag" är 19 nov. 2026.
 *
 * - en månad som blev klar utan att appen stängde den (betald innan stängningen fanns)
 *   stängs av jobbet, med samma villkor som i appen: en ensam betald avräkning räcker inte
 * - skickad bokföring stänger, den innevarande månaden och månader äldre än tolv månader rörs inte
 * - en månad som ägaren öppnat igen stängs inte av jobbet
 * - stängningen görs i ägarens namn och ögonblicksbilden säger att jobbet stängde
 * - gränsen på tolv månader: den äldsta månaden i fönstret stängs, månaden före rörs inte
 * - en organisation utan ägare: ingenting stängs och inget fel
 * - ett fel i stängningen (close_period) kommer fram som det är, inte som 25P02 från
 *   återställningen av claims i den avbrutna transaktionen
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {} }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_noStore: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));

import {
  closeDoneMonthsForAll,
  closeMonthIfDoneAsJobTx,
  reopenMonthFor,
} from "@/server/periods/service";
import { ensureSettlementsFor } from "@/server/settlements/service";

import { asPostgres, db, one, pgError, rows, uniqueSuffix } from "./helpers";
import { seedMoneyFixture, settlementId, type MoneyFixture } from "./pengar-fixture";

const NOW = new Date("2026-11-19T10:00:00Z");

let f: MoneyFixture;
let octVinsten: string;
let octProvision: string;

const closed = async () =>
  asPostgres((tx) =>
    rows<{ month: string; closed_by: string | null; app: unknown }>(
      tx,
      sql`select to_char(month, 'YYYY-MM') as month, closed_by::text as closed_by,
                 snapshot->'app' as app
          from public.period_closes
          where organization_id = ${f.orgId} and reopened_at is null order by month`,
    ),
  );

/** Betald direkt i databasen, förbi appen (som oktober betalades innan stängningen fanns). */
const paidBehindApp = (id: string) =>
  asPostgres((tx) =>
    tx.execute(sql`update public.store_settlements set paid_on = '2026-11-16' where id = ${id}`),
  );

const sentBehindApp = (month: string, orgId = f.orgId) =>
  asPostgres((tx) =>
    tx.execute(sql`insert into public.bookkeeping_months (organization_id, month, sent_at, snapshot)
      values (${orgId}, ${`${month}-01`}::date, now(), '{}'::jsonb)`),
  );

const runJob = () => closeDoneMonthsForAll({ db: db(), now: NOW, organizationIds: [f.orgId] });

beforeAll(async () => {
  f = await seedMoneyFixture("Nattstängning");
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const run = await ensureSettlementsFor(f.owner, NOW);
  expect(run?.created).toBe(2);
  octVinsten = await settlementId(f.orgId, f.stores.vinsten, "2026-10");
  octProvision = await settlementId(f.orgId, f.stores.provision, "2026-10");
}, 120_000);

afterAll(() => {
  vi.useRealTimers();
});

describe("nattens körning stänger klara månader", () => {
  it("ingenting betalt: ingenting stängs", async () => {
    expect(await runJob()).toEqual({ closed: [], errors: [] });
    expect(await closed()).toEqual([]);
  });

  it("en betald av två räcker inte", async () => {
    await paidBehindApp(octVinsten);
    expect((await runJob()).closed).toEqual([]);
    expect(await closed()).toEqual([]);
  });

  it("alla betalda: oktober stängs, i ägarens namn och märkt som jobbet", async () => {
    await paidBehindApp(octProvision);
    const r = await runJob();
    expect(r).toEqual({
      closed: [{ id: f.orgId, month: "2026-10", trigger: "settlement_paid" }],
      errors: [],
    });
    expect(await closed()).toEqual([
      {
        month: "2026-10",
        closed_by: f.ownerUser.id,
        app: { trigger: "settlement_paid", by: "job" },
      },
    ]);
    // En gång till: inget nytt.
    expect((await runJob()).closed).toEqual([]);
  });

  it("skickad bokföring stänger; den innevarande och äldre än tolv månader rörs inte", async () => {
    await sentBehindApp("2026-09");
    await sentBehindApp("2026-11");
    await sentBehindApp("2025-10");
    const r = await runJob();
    expect(r.closed).toEqual([{ id: f.orgId, month: "2026-09", trigger: "bookkeeping_sent" }]);
    expect((await closed()).map((c) => c.month)).toEqual(["2026-09", "2026-10"]);
  });

  it("en månad som ägaren öppnat igen stängs inte av jobbet", async () => {
    await reopenMonthFor(f.owner, "2026-10", "Fel inköpspris i oktober");
    expect((await runJob()).closed).toEqual([]);
    expect((await closed()).map((c) => c.month)).toEqual(["2026-09"]);
  });
});

describe("gränser och fel", () => {
  it("tolv månader: den äldsta månaden i fönstret stängs, månaden före rörs inte", async () => {
    // I dag 19 nov. 2026: fönstret börjar i nov. 2025. Okt. 2025 är skickad sedan förut.
    await sentBehindApp("2025-11");
    const r = await runJob();
    expect(r).toEqual({
      closed: [{ id: f.orgId, month: "2025-11", trigger: "bookkeeping_sent" }],
      errors: [],
    });
    expect((await closed()).map((c) => c.month)).toEqual(["2025-11", "2026-09"]);
  });

  it("en organisation utan ägare: ingenting stängs och inget fel", async () => {
    const orgId = (
      await asPostgres((tx) =>
        one<{ id: string }>(
          tx,
          sql`insert into public.organizations (name, slug)
              values ('Utan ägare', ${`utan-agare-${uniqueSuffix()}`}) returning id::text as id`,
        ),
      )
    ).id;
    await sentBehindApp("2026-09", orgId);
    expect(await closeDoneMonthsForAll({ db: db(), now: NOW, organizationIds: [orgId] })).toEqual({
      closed: [],
      errors: [],
    });
    expect(
      await db().transaction((tx) =>
        closeMonthIfDoneAsJobTx(tx, {
          organizationId: orgId,
          month: "2026-09",
          trigger: "bookkeeping_sent",
          today: "2026-11-19",
        }),
      ),
    ).toBe(false);
    const left = await asPostgres((tx) =>
      rows(tx, sql`select 1 from public.period_closes where organization_id = ${orgId}::uuid`),
    );
    expect(left).toEqual([]);
  });

  it("ett fel i close_period kommer fram som det är, inte som 25P02", async () => {
    // Databasens innevarande månad, med ett "i dag" långt fram: appens kontroll släpper
    // igenom månaden men close_period vägrar (22023, bara passerade månader).
    const { month } = await asPostgres((tx) =>
      one<{ month: string }>(
        tx,
        sql`select to_char(now() at time zone o.timezone, 'YYYY-MM') as month
            from public.organizations o where o.id = ${f.orgId}::uuid`,
      ),
    );
    let caught: unknown;
    try {
      await db().transaction((tx) =>
        closeMonthIfDoneAsJobTx(tx, {
          organizationId: f.orgId,
          month,
          trigger: "bookkeeping_sent",
          today: "2099-01-01",
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect(pgError(caught)).toEqual({
      code: "22023",
      message: "Bara passerade månader kan stängas.",
    });
  });
});
