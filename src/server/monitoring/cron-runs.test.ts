import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: () => {} }));
const client = vi.hoisted(() => ({
  freshServiceDb: vi.fn(),
  getServiceDb: vi.fn(),
}));
vi.mock("@/db/client", () => client);

const { cronFailureSummary, deferredCronResponse, runRecorded } = await import("./cron-runs");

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

  it("svaret 500: bara en sammanfattning sparas, aldrig organisationernas id eller fel", async () => {
    const { db, queries } = recordingDb();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = {
      ok: false,
      organizations: [
        { organizationId: "org-hemlig-1", status: "error", error: "Nyckeln för org 1 är fel" },
        { organizationId: "org-hemlig-2", status: "error", error: "Tidsgräns hos org 2" },
        { organizationId: "org-hemlig-3", status: "ok" },
        { organizationId: "org-hemlig-4", status: "skipped" },
      ],
    };
    const result = await runRecorded(
      "ai",
      async () => ({ status: 500, body }),
      () => db,
      () => NOW,
    );
    // Hela svaret finns kvar i serverns logg (och i svaret till den som väntar med ?vanta=1).
    expect(JSON.stringify(spy.mock.calls)).toContain("org-hemlig-1");
    spy.mockRestore();
    expect(result).toEqual({ status: 500, body });
    const [, finish] = queries;
    expect(finish!.params[1]).toBe(500);
    const saved = String(finish!.params[2]);
    expect(saved).toBe("2 av 3 organisationer misslyckades. Se serverns logg.");
    expect(saved).not.toContain("org-hemlig");
    expect(saved).not.toContain("Nyckeln");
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

describe("runRecorded (anslutningen kontrolleras först)", () => {
  it("freshServiceDb före startraden, och samma anslutning för start och slut", async () => {
    const steps: string[] = [];
    const { db, queries } = recordingDb();
    const logged = {
      execute: async (query: SQL) => {
        steps.push(dialect.sqlToQuery(query).sql.split(" ")[0]!);
        return (db as { execute: (q: SQL) => Promise<unknown> }).execute(query);
      },
    };
    client.freshServiceDb.mockReset().mockImplementation(async () => {
      steps.push("fresh");
      return logged;
    });
    client.getServiceDb.mockReset();
    const result = await runRecorded("kontroll", async () => {
      steps.push("work");
      return { status: 200, body: {} };
    });
    expect(result.status).toBe(200);
    expect(steps).toEqual(["fresh", "insert", "work", "update"]);
    expect(client.freshServiceDb).toHaveBeenCalledOnce();
    // Den delade (kanske döda) anslutningen används aldrig för raderna.
    expect(client.getServiceDb).not.toHaveBeenCalled();
    expect(queries).toHaveLength(2);
  });

  it("svarar databasen inte körs jobbet inte, och misslyckandet sparas om det går", async () => {
    const { db, queries } = recordingDb();
    client.freshServiceDb.mockReset().mockRejectedValue(new Error("Databasen svarar inte."));
    client.getServiceDb.mockReset().mockReturnValue(db);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const work = vi.fn(async () => ({ status: 200, body: {} }));
    const result = await runRecorded("bokforing", work, undefined, () => NOW);
    spy.mockRestore();
    expect(work).not.toHaveBeenCalled();
    expect(result.status).toBe(500);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.sql).toContain("insert into private.cron_calls");
    expect(queries[0]!.params.slice(0, 1)).toEqual(["bokforing:run"]);
    expect(queries[0]!.params).toContain(500);
    expect(String(queries[0]!.params.at(-1))).toContain("Databasen svarade inte");
  });

  it("också sparandet av misslyckandet får inte hänga jobbet", async () => {
    vi.useFakeTimers();
    try {
      client.freshServiceDb.mockReset().mockRejectedValue(new Error("Databasen svarar inte."));
      client.getServiceDb.mockReset().mockReturnValue({ execute: () => new Promise(() => {}) });
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const pending = runRecorded("vecka", async () => ({ status: 200, body: {} }));
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      spy.mockRestore();
      expect(result.status).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cronFailureSummary", () => {
  it("räknar veckans fel per organisation och har ett allmänt besked utan organisationer", () => {
    expect(
      cronFailureSummary({
        status: 500,
        body: {
          organizations: [
            { status: "ran", errors: 2 },
            { status: "ran", errors: 0 },
          ],
        },
      }),
    ).toBe("1 av 2 organisationer misslyckades. Se serverns logg.");
    expect(cronFailureSummary({ status: 503, body: { error: "x" } })).toBe(
      "Jobbet svarade 503. Se serverns logg.",
    );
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
