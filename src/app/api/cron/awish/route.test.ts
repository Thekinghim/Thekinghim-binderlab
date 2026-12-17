import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  getServiceDb: () => ({}),
  freshServiceDb: async () => ({}),
}));
const watch = vi.fn(async () => ({ raised: 0, resolved: 0 }));
vi.mock("@/server/monitoring/watch", () => ({ syncWatchAlertsForAll: watch }));
const sync = vi.fn(async () => ({
  sources: [
    {
      dataSourceId: "ds-1",
      organizationId: "org-1",
      ok: true,
      skipped: null,
      message: null,
      importId: null,
      pages: 2,
      fetched: 40,
      summary: null,
      otherSourceDuplicates: 0,
      historyDone: true,
    },
  ],
}));
vi.mock("@/server/awish/sync", () => ({ syncAllAwishSources: sync, TIME_BUDGET_MS: 40_000 }));
const nayaxPoll = vi.fn(async (_deps: unknown) => [] as unknown[]);
const nayaxLoginPoll = vi.fn(async (_deps: unknown) => [] as unknown[]);
vi.mock("@/server/nayax/login-sync", () => ({
  pollAllNayaxLoginSources: nayaxLoginPoll,
}));
vi.mock("@/server/nayax/lynx-sync", () => ({
  pollAllNayaxSources: nayaxPoll,
  NAYAX_POLL_BUDGET_MS: 10_000,
}));
const vndyPoll = vi.fn(async (_deps: unknown) => [] as unknown[]);
vi.mock("@/server/vndy/sync", () => ({
  pollAllVndySources: vndyPoll,
  VNDY_POLL_BUDGET_MS: 8_000,
}));
const vndyRetry = vi.fn(async (_deps: unknown) => ({ tried: 0, cleared: 0 }));
vi.mock("@/server/vndy/push", () => ({ retryPendingVndyPushes: vndyRetry }));
const campaigns = vi.fn(async () => ({ organizations: 1, shown: 2, failed: 0 }));
vi.mock("@/server/campaigns/service", () => ({ publishAllDueCampaigns: campaigns }));
const pushRetry = vi.fn(async (_db: unknown, _o: { deadline: number }) => ({
  organizations: 1,
  tried: 1,
  cleared: 1,
  waiting: 0,
  breaker: 0,
  budget: 0,
  errors: 0,
}));
vi.mock("@/server/awish/web-service", () => ({ retryPendingAwishPushesForAll: pushRetry }));
const offline = vi.fn(async (_db: unknown, _orgs: string[], _o: unknown) => ({
  organizations: [{ organizationId: "org-1" }],
  deliveries: { processed: 1, sent: 1, failed: 0, skipped: 0 },
}));
vi.mock("@/server/awish/offline-alerts", () => ({ runOfflineAlerts: offline }));
// Egen app: automater utan livstecken blir offline före offlinelarmet; händelser räknas in.
const kioskMarked = vi.fn(async (_db: unknown): Promise<string[]> => []);
const kioskOrgs = vi.fn(async (_db: unknown): Promise<string[]> => []);
vi.mock("@/server/kiosk/connectivity", () => ({
  markStaleKioskOffline: kioskMarked,
  kioskOrgIds: kioskOrgs,
}));
const kioskProject = vi.fn(async (_db: unknown, _o: unknown) => ({
  devices: 0,
  projected: 0,
  failed: 0,
}));
vi.mock("@/server/kiosk/events", () => ({ projectPendingKioskEvents: kioskProject }));
const salePush = vi.fn(async (_db: unknown, _o: unknown) => ({
  ranAt: "2026-11-23T10:00:00.000Z",
  organizations: [{ organizationId: "org-1", orders: 2, sent: 1, failed: 0, quiet: 0, late: 0 }],
}));
vi.mock("@/server/sales-push/job", () => ({
  runSaleNotifications: salePush,
  SALE_PUSH_BUDGET_MS: 12_000,
}));
vi.mock("@/server/assistant/reminders", () => ({
  runReminderPushes: vi.fn(async () => ({ sent: 0, reminders: 0 })),
}));

const { GET, maxDuration } = await import("./route");
const { AWISH_CRON_DEADLINE_MS, AWISH_CRON_MARGIN_MS, WATCH_RESERVE_MS } = await import("./budget");

const SECRET = "en-lang-hemlighet-1234567890";
const req = (auth?: string) =>
  new Request("https://app.example.se/api/cron/awish", {
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/awish", () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
    sync.mockClear();
    campaigns.mockClear();
    pushRetry.mockClear();
    offline.mockClear();
    vndyPoll.mockClear();
    vndyRetry.mockClear();
    salePush.mockClear();
  });

  it("utan CRON_SECRET: 503 och ingen synk", async () => {
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(sync).not.toHaveBeenCalled();
    expect(campaigns).not.toHaveBeenCalled();
  });

  it("fel hemlighet: 401 och ingen synk", async () => {
    process.env.CRON_SECRET = SECRET;
    expect((await GET(req("Bearer fel-hemlighet-1234567890"))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
    expect(sync).not.toHaveBeenCalled();
    expect(campaigns).not.toHaveBeenCalled();
  });

  it("rätt hemlighet: synkar och svarar bara med räknare", async () => {
    process.env.CRON_SECRET = SECRET;
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(1);
    // Planerade kampanjer (redan bekräftade i appen) skickas efter synken.
    expect(campaigns).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({
      ok: true,
      sources: [
        {
          id: "ds-1",
          ok: true,
          skipped: null,
          message: null,
          pages: 2,
          fetched: 40,
          new: 0,
          historyDone: true,
        },
      ],
      campaigns: { shown: 2, failed: 0 },
      nayax: [],
      nayaxLogin: [],
      vndy: [],
      pushRetry: { organizations: 1, tried: 1, cleared: 1 },
      vndyRetry: { tried: 0, cleared: 0 },
      watch: { raised: 0, resolved: 0 },
      salePush: { orders: 2, sent: 1 },
      reminders: { sent: 0, reminders: 0 },
      kiosk: { offline: 0, projected: 0, failed: 0 },
      offlineAlerts: { organizations: 1, sent: 1 },
      timings: {
        nayax: expect.any(Number),
        nayaxLogin: expect.any(Number),
        vndy: expect.any(Number),
        vndyRetry: expect.any(Number),
        awish: expect.any(Number),
        watch: expect.any(Number),
        kioskOffline: expect.any(Number),
        offlineAlerts: expect.any(Number),
        kioskProject: expect.any(Number),
        pushRetry: expect.any(Number),
        salePush: expect.any(Number),
        reminders: expect.any(Number),
        campaigns: expect.any(Number),
        total: expect.any(Number),
      },
    });
    // Vakten körs i varje tick: den larmar om jobben som bara går en gång per dygn.
    expect(watch).toHaveBeenCalledTimes(1);
    // Offlinelarmet utvärderas direkt efter synken för de synkade organisationerna.
    expect(offline).toHaveBeenCalledTimes(1);
    expect(offline.mock.calls[0]?.[1]).toEqual(["org-1"]);
  });

  it("offlinelarmet utvärderas även när orderna i en källa misslyckades (läget är sparat)", async () => {
    process.env.CRON_SECRET = SECRET;
    const ok: Record<string, unknown> = (await sync()).sources[0]!;
    sync.mockResolvedValueOnce({
      sources: [
        { ...ok, dataSourceId: "ds-2", organizationId: "org-2", ok: false, message: "stopp" },
        { ...ok, dataSourceId: "ds-3", organizationId: "org-3", skipped: "paused" },
      ],
    } as never);
    await GET(req(`Bearer ${SECRET}`));
    expect(offline.mock.calls[0]?.[1]).toEqual(["org-2"]);
  });

  it("Egen app: offline före larmet, och organisationerna med en enhet får offlinelarmet", async () => {
    process.env.CRON_SECRET = SECRET;
    offline.mockClear();
    kioskMarked.mockResolvedValueOnce(["org-k"]);
    kioskOrgs.mockResolvedValueOnce(["org-k", "org-1"]);
    kioskProject.mockResolvedValueOnce({ devices: 1, projected: 3, failed: 0 });
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(kioskMarked).toHaveBeenCalled();
    expect(kioskMarked.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      offline.mock.invocationCallOrder[0]!,
    );
    expect(offline.mock.calls[0]?.[1]).toEqual(["org-1", "org-k"]);
    const body = (await res.json()) as { kiosk: unknown };
    expect(body.kiosk).toEqual({ offline: 1, projected: 3, failed: 0 });
  });

  it("Vndy: hämtas i samma körning, och dess organisationer får offlinelarmet", async () => {
    process.env.CRON_SECRET = SECRET;
    vndyPoll.mockResolvedValueOnce([
      {
        organizationId: "org-v",
        dataSourceId: "ds-v",
        ok: true,
        skipped: null,
        machines: 1,
        fetched: 3,
        summary: null,
      },
      {
        organizationId: "org-x",
        dataSourceId: "ds-x",
        ok: true,
        skipped: "no_token",
        machines: 0,
        fetched: 0,
        summary: null,
      },
    ]);
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(vndyPoll).toHaveBeenCalledTimes(1);
    expect(offline.mock.calls[0]?.[1]).toEqual(["org-1", "org-v"]);
    // Vndy-hämtningen som kastar stoppar inte Awish-synken.
    vndyPoll.mockRejectedValueOnce(new Error("nere"));
    const again = await GET(req(`Bearer ${SECRET}`));
    expect(again.status).toBe(200);
    expect((await again.json()).vndy).toBeNull();
  });

  it("slut i automat: bara organisationer där ett fack just blev tomt utvärderas för lagret", async () => {
    process.env.CRON_SECRET = SECRET;
    const ok: Record<string, unknown> = (await sync()).sources[0]!;
    await GET(req(`Bearer ${SECRET}`));
    // Inget nytt slut: ingen extra utvärdering för lagret.
    expect((offline.mock.calls[0]?.[2] as { stockOrgIds: string[] }).stockOrgIds).toEqual([]);
    offline.mockClear();
    sync.mockResolvedValueOnce({
      sources: [
        { ...ok, dataSourceId: "ds-2", organizationId: "org-2", stockDropped: ["m-1"] },
        { ...ok, dataSourceId: "ds-3", organizationId: "org-3", stockDropped: [] },
        { ...ok, dataSourceId: "ds-4", organizationId: "org-4", alertCheckDue: true },
      ],
    } as never);
    await GET(req(`Bearer ${SECRET}`));
    expect((offline.mock.calls[0]?.[2] as { stockOrgIds: string[] }).stockOrgIds).toEqual([
      "org-2",
      "org-4",
    ]);
  });

  it("ett fel i kampanjerna stoppar inte synkens svar", async () => {
    process.env.CRON_SECRET = SECRET;
    campaigns.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect((await res.json()).campaigns).toBeNull();
  });

  it("försäljningsnotisen körs efter synken, och ett fel i den stoppar inte synkens svar", async () => {
    process.env.CRON_SECRET = SECRET;
    salePush.mockRejectedValueOnce(new Error("push-tjänsten kastade"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.salePush).toBeNull();
    expect(body.sources[0].ok).toBe(true);
    // Efter synken (orderna är sparade), och resten av körningen går som vanligt.
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(salePush.mock.invocationCallOrder[0]!);
    expect(campaigns).toHaveBeenCalledTimes(1);
  });

  it("försäljningsnotisen före kampanjerna, med en tidsgräns inom cronens minut", async () => {
    process.env.CRON_SECRET = SECRET;
    const before = Date.now();
    await GET(req(`Bearer ${SECRET}`));
    // Notiserna först: kampanjerna (Awish) får det som är kvar och tas annars nästa körning.
    expect(salePush.mock.invocationCallOrder[0]).toBeLessThan(
      campaigns.mock.invocationCallOrder[0]!,
    );
    const { deadline } = salePush.mock.calls[0]![1] as { deadline: number };
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 12_000);
    // Kampanjerna har en tidsgräns före cronens minut (inget anrop till Awish efter den).
    const { deadlineAt } = (campaigns.mock.calls[0] as unknown as [{ deadlineAt: number }])[0];
    expect(deadlineAt).toBeGreaterThan(before);
    expect(deadlineAt).toBeLessThanOrEqual(before + 57_000 + 1_000);
  });

  it("vakten och utskicken direkt efter synken, före de nya försöken, notiserna och kampanjerna", async () => {
    process.env.CRON_SECRET = SECRET;
    const before = Date.now();
    await GET(req(`Bearer ${SECRET}`));
    expect(pushRetry).toHaveBeenCalledTimes(1);
    const order = (f: { mock: { invocationCallOrder: number[] } }) =>
      f.mock.invocationCallOrder.at(-1)!;
    expect(order(sync)).toBeLessThan(order(watch));
    expect(order(watch)).toBeLessThan(order(offline));
    expect(order(offline)).toBeLessThan(order(pushRetry));
    expect(order(pushRetry)).toBeLessThan(order(salePush));
    expect(order(salePush)).toBeLessThan(order(campaigns));
    const { deadline } = pushRetry.mock.calls[0]![1];
    expect(deadline).toBeGreaterThan(before);
    expect(deadline).toBeLessThanOrEqual(before + AWISH_CRON_DEADLINE_MS + 1_000);
  });

  it("en gemensam tidsgräns: Awish-synken lämnar tid åt vakten och utskicken", async () => {
    process.env.CRON_SECRET = SECRET;
    const before = Date.now();
    await GET(req(`Bearer ${SECRET}`));
    const { timeBudgetMs } = (sync.mock.calls.at(-1) as unknown as [{ timeBudgetMs: number }])[0];
    expect(timeBudgetMs).toBeLessThanOrEqual(AWISH_CRON_DEADLINE_MS - WATCH_RESERVE_MS);
    // Gränsen ligger i god tid före maxDuration (kallstart och pågående anrop).
    expect(AWISH_CRON_DEADLINE_MS + AWISH_CRON_MARGIN_MS).toBe(maxDuration * 1_000);
    // Nayax: egen del av tiden, och anropen avbryts när den är slut.
    const nayaxDeps = nayaxPoll.mock.calls.at(-1)![0] as { deadlineAt: number; signal: unknown };
    expect(nayaxDeps.deadlineAt).toBeLessThanOrEqual(before + 10_000 + 1_000);
    expect(nayaxDeps.signal).toBeInstanceOf(AbortSignal);
  });

  it("synken tar hela tiden: vakten och utskicken körs ändå, det valfria hoppas över", async () => {
    process.env.CRON_SECRET = SECRET;
    const real = Date.now.bind(Date);
    let offset = 0;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + offset);
    sync.mockImplementationOnce((async () => {
      offset += AWISH_CRON_DEADLINE_MS + 1_000;
      return sync.getMockImplementation()!();
    }) as never);
    pushRetry.mockClear();
    salePush.mockClear();
    campaigns.mockClear();
    watch.mockClear();
    try {
      const res = await GET(req(`Bearer ${SECRET}`));
      const body = await res.json();
      expect(watch).toHaveBeenCalledTimes(1);
      expect(offline).toHaveBeenCalledTimes(1);
      expect(pushRetry).not.toHaveBeenCalled();
      expect(salePush).not.toHaveBeenCalled();
      expect(campaigns).not.toHaveBeenCalled();
      expect(body.timings).toMatchObject({ pushRetry: null, salePush: null, campaigns: null });
      expect(body.timings.watch).toEqual(expect.any(Number));
    } finally {
      spy.mockRestore();
    }
  });

  it("ett fel i de nya försöken stoppar inte synkens svar", async () => {
    process.env.CRON_SECRET = SECRET;
    pushRetry.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect((await res.json()).pushRetry).toBeNull();
  });

  it("Nayax hämtas före Awish-synken, och ett fel där stoppar inte synken", async () => {
    process.env.CRON_SECRET = SECRET;
    nayaxPoll.mockClear();
    await GET(req(`Bearer ${SECRET}`));
    expect(nayaxPoll).toHaveBeenCalledTimes(1);
    expect(nayaxPoll.mock.invocationCallOrder[0]!).toBeLessThan(sync.mock.invocationCallOrder[0]!);
    sync.mockClear();
    nayaxPoll.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(1);
    expect((await res.json()).nayax).toBeNull();
  });

  it("Nayax-inloggningen hämtas före Awish-synken, och ett fel där stoppar inte synken", async () => {
    process.env.CRON_SECRET = SECRET;
    nayaxLoginPoll.mockClear();
    sync.mockClear();
    await GET(req(`Bearer ${SECRET}`));
    expect(nayaxLoginPoll).toHaveBeenCalledTimes(1);
    expect(nayaxLoginPoll.mock.invocationCallOrder[0]!).toBeLessThan(
      sync.mock.invocationCallOrder[0]!,
    );
    sync.mockClear();
    nayaxLoginPoll.mockRejectedValueOnce(new Error("nere"));
    const res = await GET(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(sync).toHaveBeenCalledTimes(1);
    expect((await res.json()).nayaxLogin).toBeNull();
  });
});
