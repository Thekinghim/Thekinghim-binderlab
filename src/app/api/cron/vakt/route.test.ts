import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  getServiceDb: () => ({}),
  freshServiceDb: async () => ({}),
}));
const watch = vi.fn(async () => ({ raised: 1, resolved: 0 }));
vi.mock("@/server/monitoring/watch", () => ({ syncWatchAlertsForAll: watch }));
const deliver = vi.fn(async (_db: unknown, _o: { baseUrl: string }) => ({
  processed: 1,
  sent: 1,
  failed: 0,
  skipped: 0,
}));
vi.mock("@/server/alerts/deliver", () => ({ deliverDue: deliver }));
vi.mock("@/server/request-info", () => ({
  resolveAppBaseUrl: () => "https://app.example.se",
}));
vi.mock("@/lib/env", () => ({ getServerEnv: () => ({}) }));

const { GET } = await import("./route");

const SECRET = "en-lang-hemlighet-1234567890";
const req = (auth?: string) =>
  new Request("https://app.example.se/api/cron/vakt", {
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/vakt (GitHub Actions var 15:e minut, oberoende av pg_cron)", () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
    watch.mockClear();
    deliver.mockClear();
  });

  it("utan CRON_SECRET: 503 och ingenting körs", async () => {
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(watch).not.toHaveBeenCalled();
  });

  it("fel hemlighet: 401", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel-hemlighet-1234567890"))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(watch).not.toHaveBeenCalled();
  });

  it("vakten och sedan utskicken som är på tur", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(watch.mock.invocationCallOrder[0]!).toBeLessThan(deliver.mock.invocationCallOrder[0]!);
    expect(deliver.mock.calls[0]![1].baseUrl).toBe("https://app.example.se");
    expect(await res.json()).toEqual({
      watch: { raised: 1, resolved: 0 },
      deliveries: { sent: 1, failed: 0 },
    });
  });

  it("ett fel i utskicken ger 500 men vaktens larm är redan sparade", async () => {
    process.env.CRON_SECRET = SECRET;
    deliver.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(500);
    expect(watch).toHaveBeenCalledTimes(1);
    expect((await res.json()).deliveries).toBeNull();
  });
});
