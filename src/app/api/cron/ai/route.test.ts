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
vi.mock("@/db/client", () => ({
  getServiceDb: () => fakeDb,
  freshServiceDb: async () => fakeDb,
}));
const run = vi.fn(async () => ({ organizations: [{ id: "org-1", status: "ok", accepted: 3 }] }));
vi.mock("@/server/assistant/advisor/service", () => ({ runAdvisorForAll: run }));
const briefs = vi.fn(async () => ({ organizations: [{ id: "org-1", status: "ok" }] }));
vi.mock("@/server/assistant/brief/service", () => ({ runBriefsForAll: briefs }));

const { GET } = await import("./route");

const SECRET = "en-lang-hemlighet-1234567890";
const req = (auth?: string, query = "?vanta=1") =>
  new Request(`https://app.example.se/api/cron/ai${query}`, {
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/ai", () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
    run.mockClear();
    scheduled.length = 0;
    executed.length = 0;
    briefs.mockClear();
  });

  it("utan CRON_SECRET: 503 och ingen körning", async () => {
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it("fel hemlighet: 401", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req("Bearer fel"));
    expect(res.status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it("rätt hemlighet: kör rådgivaren och svarar med status per organisation", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      organizations: [{ id: "org-1", status: "ok", accepted: 3 }],
      briefs: [{ id: "org-1", status: "ok" }],
    });
    expect(run).toHaveBeenCalledOnce();
    expect(briefs).toHaveBeenCalledOnce();
  });

  it("ett fel i morgonbriefen påverkar inte förslagen", async () => {
    process.env.CRON_SECRET = SECRET;
    briefs.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, briefs: [] });
  });

  it("utan ?vanta=1: 202 direkt, jobbet körs efter svaret och körningen sparas", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`, ""));
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ accepted: true, job: "ai" });
    // Anropet från schemat väntar inte på jobbet.
    expect(run).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
    await scheduled[0]!();
    expect(run).toHaveBeenCalledOnce();
    // Start och klar i private.cron_calls ('ai:run').
    expect(executed).toHaveLength(2);
  });

  it("fel hemlighet utan ?vanta=1: 401 och inget körs efter svaret", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel", ""))).status).toBe(401);
    expect(scheduled).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
