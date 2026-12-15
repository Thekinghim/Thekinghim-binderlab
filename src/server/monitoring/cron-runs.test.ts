import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("@/db/client", () => ({ getServiceDb: () => ({}) }));

const { deferredCronResponse, runRecorded } = await import("./cron-runs");

const dialect = new PgDialect();

/** En databas som sparar frågorna (sql och parametrar) och ger ett id. */
function recordingDb(failInsert = false) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const db = {
    execute: async (query: SQL) => {
      const q = dialect.sqlToQuery(query);
      queries.push(q);
      if (failInsert && q.sql.startsWith("insert")) throw new Error("databasen svarar inte");
      return [{ id: 41 }];
    },
  };
  return { db: db as never, queries };
}

const NOW = new Date("2026-12-15T03:37:00.000Z");

describe("runRecorded (körningen sparas i private.cron_calls)", () => {
  it("lyckad körning: start och klar med 200, inget fel", async () => {
    const { db, queries } = recordingDb();
    const result = await runRecorded(
      "bokforing",
      async () => ({ status: 200, body: { ok: true } }),
      () => db,
      () => NOW,
    );
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(queries).toHaveLength(2);
    expect(queries[0]!.sql).toContain("insert into private.cron_calls");
    expect(queries[0]!.params).toContain("bokforing:run");
    expect(queries[1]!.sql).toContain("update private.cron_calls");
    expect(queries[1]!.params).toEqual([NOW.toISOString(), 200, null, 41, "bokforing:run"]);
  });

  it("svaret 500: körningen sparas som misslyckad med svaret som fel", async () => {
    const { db, queries } = recordingDb();
    const result = await runRecorded(
      "ai",
      async () => ({ status: 500, body: { ok: false, organizations: [{ status: "error" }] } }),
      () => db,
      () => NOW,
    );
    expect(result.status).toBe(500);
    const [, finish] = queries;
    expect(finish!.params[1]).toBe(500);
    expect(String(finish!.params[2])).toContain('"status":"error"');
  });

  it("ett kastat fel blir 500 och sparas, och kastas inte vidare", async () => {
    const { db, queries } = recordingDb();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runRecorded(
      "vecka",
      async () => {
        throw new Error("Nyckeln till tjänsten är ogiltig");
      },
      () => db,
      () => NOW,
    );
    spy.mockRestore();
    expect(result.status).toBe(500);
    expect(queries[1]!.params.slice(1, 3)).toEqual([500, "Nyckeln till tjänsten är ogiltig"]);
  });

  it("loggningen får aldrig stoppa jobbet", async () => {
    const { db } = recordingDb(true);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const work = vi.fn(async () => ({ status: 200, body: {} }));
    const result = await runRecorded("kontroll", work, () => db);
    spy.mockRestore();
    expect(work).toHaveBeenCalledOnce();
    expect(result.status).toBe(200);
  });
});

describe("deferredCronResponse", () => {
  it("svarar 202 direkt och lägger jobbet efter svaret", async () => {
    const tasks: (() => Promise<unknown>)[] = [];
    const work = vi.fn(async () => ({ status: 200, body: {} }));
    const res = await deferredCronResponse(
      new Request("https://app.example.se/api/cron/bokforing"),
      "bokforing",
      work,
      (task) => tasks.push(task),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true, job: "bokforing" });
    expect(work).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
  });
});
