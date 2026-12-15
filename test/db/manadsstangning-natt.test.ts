/**
 * Nattens stängning av klara månader (closeDoneMonthsForAll i src/server/periods/service.ts),
 * mot testdatabasen. "I dag" är 19 nov. 2026.
 *
 * - en månad som blev klar utan att appen stängde den (betald innan stängningen fanns)
 *   stängs av jobbet, med samma villkor som i appen: en ensam betald avräkning räcker inte
 * - skickad bokföring stänger, den innevarande månaden och månader äldre än tolv månader rörs inte
 * - en månad som ägaren öppnat igen stängs inte av jobbet
 * - stängningen görs i ägarens namn och ögonblicksbilden säger att jobbet stängde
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

import { closeDoneMonthsForAll, reopenMonthFor } from "@/server/periods/service";
import { ensureSettlementsFor } from "@/server/settlements/service";

import { asPostgres, db, rows } from "./helpers";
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

const sentBehindApp = (month: string) =>
  asPostgres((tx) =>
    tx.execute(sql`insert into public.bookkeeping_months (organization_id, month, sent_at, snapshot)
      values (${f.orgId}, ${`${month}-01`}::date, now(), '{}'::jsonb)`),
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
