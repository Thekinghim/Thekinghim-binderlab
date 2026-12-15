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
const run = vi.fn(async (_deps: unknown) => ({
  organizations: [
    { id: "org-1", month: "2026-10", status: "created", version: 1, packageStatus: "final" },
  ],
}));
vi.mock("@/server/bokforing/stored", () => ({ runBokforingForAll: run }));
const close = vi.fn(async () => ({
  closed: [{ id: "org-1", month: "2026-09", trigger: "settlement_paid" }],
  errors: [],
}));
vi.mock("@/server/periods/service", () => ({ closeDoneMonthsForAll: close }));
vi.mock("@/db/client", () => ({
  getServiceDb: () => fakeDb,
  freshServiceDb: async () => fakeDb,
}));
vi.mock("@/server/pdf/render", () => ({
  pdfStatus: () => ({ configured: false }),
  getPdfRenderer: () => ({ renderHtml: async () => new Uint8Array() }),
}));

const { GET } = await import("./route");

const SECRET = "en-lang-hemlighet-1234567890";
const req = (auth?: string, query = "?vanta=1") =>
  new Request(`https://app.example.se/api/cron/bokforing${query}`, {
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/bokforing", () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
    run.mockClear();
    close.mockClear();
    scheduled.length = 0;
    executed.length = 0;
  });

  it("utan CRON_SECRET: 503 och ingen körning", async () => {
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it("fel hemlighet: 401", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req("Bearer fel"));
    expect(res.status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it("rätt hemlighet: tar fram paketen och svarar med status per organisation", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      organizations: [
        { id: "org-1", month: "2026-10", status: "created", version: 1, packageStatus: "final" },
      ],
      closedMonths: {
        closed: [{ id: "org-1", month: "2026-09", trigger: "settlement_paid" }],
        errors: [],
      },
    });
    expect(run).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("stängningen går fel: paketens resultat svaras ändå", async () => {
    process.env.CRON_SECRET = SECRET;
    close.mockRejectedValueOnce(new Error("trasig"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.closedMonths).toEqual({ error: "trasig" });
  });

  it("utan ?vanta=1: 202 direkt, jobbet körs efter svaret och körningen sparas", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`, ""));
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ accepted: true, job: "bokforing" });
    // Anropet från schemat väntar inte på jobbet.
    expect(run).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
    await scheduled[0]!();
    expect(run).toHaveBeenCalledOnce();
    // Månadsstängningen körs i samma jobb efter svaret.
    expect(close).toHaveBeenCalledOnce();
    // Start och klar i private.cron_calls ('bokforing:run').
    expect(executed).toHaveLength(2);
  });

  it("fel hemlighet utan ?vanta=1: 401 och inget körs efter svaret", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel", ""))).status).toBe(401);
    expect(scheduled).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
