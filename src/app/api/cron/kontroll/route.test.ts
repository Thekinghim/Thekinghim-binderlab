import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// `after` (next/server): jobben samlas här och körs i testet, som efter svaret.
const scheduled: (() => Promise<unknown>)[] = [];
vi.mock("next/server", () => ({
  after: (task: () => Promise<unknown>) => {
    scheduled.push(task);
  },
}));
// Körningen sparas i private.cron_calls (cron-runs.ts): här en databas som tar emot allt.
const executed: unknown[] = [];
const fakeDb = {
  execute: async (query: unknown) => {
    executed.push(query);
    return [{ id: 1 }];
  },
};
const run = vi.fn(async (_db: unknown) => ({
  ranAt: "2026-11-07T04:37:00.000Z",
  organizations: [
    { organizationId: "org-1", status: "failed", failed: 2, durationMs: 1200 },
    { organizationId: "org-2", status: "skipped", reason: "already_ran" },
  ],
}));
vi.mock("@/server/self-check/job", () => ({ runScheduledSelfChecks: run }));
vi.mock("@/db/client", () => ({
  getServiceDb: () => fakeDb,
  freshServiceDb: async () => fakeDb,
}));
const watch = vi.fn(async () => ({ raised: 0, resolved: 0 }));
vi.mock("@/server/monitoring/watch", () => ({ syncWatchAlertsForAll: watch }));
vi.mock("@/server/monitoring/cron-monitor", () => ({
  CRON_JOBS: { kontroll: { slug: "binderlab-kontroll" } },
  withCronMonitor: async (_job: unknown, fn: () => Promise<unknown>) => fn(),
}));

const { GET } = await import("./route");

const SECRET = "en-lang-hemlighet-1234567890";
const req = (auth?: string, query = "?vanta=1") =>
  new Request(`https://app.example.se/api/cron/kontroll${query}`, {
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/kontroll", () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
    run.mockClear();
    scheduled.length = 0;
    executed.length = 0;
  });

  it("utan CRON_SECRET: 503 och ingen körning", async () => {
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("för kort CRON_SECRET: 503", async () => {
    process.env.CRON_SECRET = "kort";
    expect((await GET(req("Bearer kort"))).status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("fel eller ingen hemlighet: 401", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel"))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it("rätt hemlighet: kör kontrollen och svarar med utfallet per organisation", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ranAt: "2026-11-07T04:37:00.000Z",
      ran: 1,
      failed: 1,
      errors: 0,
      organizations: [
        { organizationId: "org-1", status: "failed", failed: 2, durationMs: 1200 },
        { organizationId: "org-2", status: "skipped", reason: "already_ran" },
      ],
    });
    expect(run).toHaveBeenCalledOnce();
  });

  it("alla körda gick inte att köra: 500", async () => {
    process.env.CRON_SECRET = SECRET;
    run.mockResolvedValueOnce({
      ranAt: "2026-11-07T04:37:00.000Z",
      organizations: [{ organizationId: "org-1", status: "error", error: "x" } as never],
    });
    expect((await GET(req(`Bearer ${SECRET}`))).status).toBe(500);
  });

  it("utan ?vanta=1: 202 direkt, jobbet körs efter svaret och körningen sparas", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`, ""));
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ accepted: true, job: "kontroll" });
    // Anropet från schemat väntar inte på jobbet.
    expect(run).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
    await scheduled[0]!();
    expect(run).toHaveBeenCalledOnce();
    // Start och klar i private.cron_calls ('kontroll:run').
    expect(executed).toHaveLength(2);
  });

  it("fel hemlighet utan ?vanta=1: 401 och inget körs efter svaret", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel", ""))).status).toBe(401);
    expect(scheduled).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
