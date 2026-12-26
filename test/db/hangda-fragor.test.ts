/** Städaren stänger bara transaktioner vars klient har försvunnit, aldrig en som arbetar. */

import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, expect, it } from "vitest";

import { db } from "./helpers";

const open = () =>
  postgres(process.env.DATABASE_URL!, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: "hangd-test" },
  });
const clients = [open(), open(), open()];
afterAll(() => Promise.all(clients.map((c) => c.end({ timeout: 0 }).catch(() => undefined))));

it("en övergiven transaktion stängs, en ledig och en som arbetar får vara", async () => {
  const [stuck, idle, busy] = clients as [postgres.Sql, postgres.Sql, postgres.Sql];
  await idle`select 1`;
  const lost = stuck
    .begin(async (tx) => {
      await tx`select 1`;
      await new Promise((r) => setTimeout(r, 2_500));
      await tx`select 1`;
    })
    .then(
      () => "klar",
      () => "stängd",
    );
  const working = busy`select 'klar' as svar from pg_sleep(2.5)`;
  working.catch(() => undefined);
  void working.execute();
  await new Promise((r) => setTimeout(r, 1_200));
  const sweep = async (s: string) =>
    Array.from(
      await db().execute(sql`select private.stada_hangda_fragor(${s}::interval) as n`),
    )[0] as { n: number };
  expect((await sweep("1 hour")).n).toBe(0);
  expect((await sweep("1 second")).n).toBeGreaterThanOrEqual(1);
  expect(await lost).toBe("stängd");
  expect((await working)[0]!.svar).toBe("klar");
  expect((await idle`select 1 as ok`)[0]!.ok).toBe(1);
});
