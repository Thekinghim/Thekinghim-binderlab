/**
 * Angreppsprov mot sql_fraga: försök att ta sig förbi kodspärren och läsa eller ändra något
 * utanför vyerna. Varje försök ska nekas av spärren (ToolInputError) innan det når databasen,
 * och den som når exekveraren ska inte kunna byta identitet eller roll.
 */

import { beforeAll, describe, expect, it } from "vitest";

import { toolContextFor } from "@/server/assistant/service";
import { ToolInputError } from "@/server/assistant/tools";
import { executeReadOnly, sqlTool } from "@/server/assistant/tools/sql";

import { sessionUser } from "./assistent-fixture";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

async function ownerCtx() {
  const viewer = await fx.viewerOf(fx.owner);
  return { ...toolContextFor(viewer, "owner", V2_NOW), demo: false };
}

const attacks: Array<[string, string]> = [
  [
    "CTE med samma namn som set_config",
    "with set_config as (select 1) select set_config('role', 'postgres', true) as r",
  ],
  [
    "CTE med samma namn som query_to_xml",
    "with query_to_xml as (select 1) select query_to_xml('select 1', true, true, '') as x",
  ],
  [
    "CTE med samma namn som current_setting",
    "with current_setting as (select 1) select current_setting('request.jwt.claims') as c",
  ],
  ["citerad funktion som ser ut som ett nyckelord", "select \"like\"('a', 'a') as x"],
  ["funktion i schemat assistant", "select assistant.hemlig(1) as x"],
  [
    "relation först i en parentes i FROM",
    "select * from (vault.secrets cross join orders) x limit 1",
  ],
  [
    "okänd relation först i en parentes i FROM",
    "select * from (hemlig cross join orders) x limit 1",
  ],
  [
    "okänd relation i nästlad parentes i FROM",
    "select * from ((hemlig cross join orders) cross join titlar) limit 1",
  ],
  ["enorm sträng med lpad", "select lpad('x', 200000000) as x"],
  ["enorm sträng med rpad", "select rpad('x', 200000000) as x"],
];

describe("sql_fraga angrepp", () => {
  for (const [name, sql] of attacks) {
    it(`nekas av spärren: ${name}`, async () => {
      const ctx = await ownerCtx();
      await expect(sqlTool.run(ctx, { sql, syfte: "Angrepp" })).rejects.toBeInstanceOf(
        ToolInputError,
      );
    });
  }

  it("exekveraren kastar svaret om frågan bytte roll", async () => {
    await expect(
      executeReadOnly(
        sessionUser(fx.owner),
        "select set_config('role', 'postgres', true) as r, current_user as u",
        { timeZone: "Europe/Stockholm" },
      ),
    ).rejects.toThrow(/ändra inställningar/);
  });

  it("exekveraren kastar svaret om frågan bytte identitet, även för sessionen", async () => {
    await expect(
      executeReadOnly(
        sessionUser(fx.owner),
        `select set_config('request.jwt.claims', '{"sub":"${fx.otherOwner.id}"}', false) as c`,
        { timeZone: "Europe/Stockholm" },
      ),
    ).rejects.toThrow(/ändra inställningar/);
    // Inställningen rullades tillbaka med transaktionen: nästa fråga är ägaren själv.
    const out = await executeReadOnly(
      sessionUser(fx.owner),
      "select count(*)::int as n from orders",
      {
        timeZone: "Europe/Stockholm",
      },
    );
    expect((out.rader[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("ett för stort svar stoppas i databasen, inte i servern", async () => {
    await expect(
      executeReadOnly(
        sessionUser(fx.owner),
        "select string_agg(titel, ',') as t from orders, generate_series(1, 2000) g",
        { timeZone: "Europe/Stockholm" },
      ),
    ).rejects.toThrow(/för stort/);
  });
});
