import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { AwishApiError, AWISH_PROBE_METHODS } = await import("./grpc-client");
const { describeError } = await import("./health");
const { createAwishWebClient, isAwishProbeOperation, technicalForLog } =
  await import("./web-client");
const {
  grpcProbe,
  parseAwishTime,
  probeActive,
  redact,
  redactPayload,
  summarizeDeliveryLogs,
  summarizeMachineLogs,
  timeStats,
  webProbe,
  webProbeDue,
} = await import("./probe");

function fakeFetch(status: number, body: string): typeof fetch {
  return (async () =>
    new Response(body, {
      status,
      headers: { "content-type": status === 200 ? "application/json" : "text/html" },
    })) as unknown as typeof fetch;
}

describe("inloggningsfel: Awishs egen text sparas (utan hemligheter)", () => {
  it("HTTP 403 med en HTML-sida: status och början av svaret i felets tekniska fält", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = createAwishWebClient({
      baseUrl: "http://127.0.0.1:1",
      fetch: fakeFetch(403, "<html><title>Attention Required! | Cloudflare</title></html>"),
    });
    const error = await client
      .login({ email: "agare@example.se", password: "hemligt-lösen" })
      .catch((e: unknown) => e);
    spy.mockRestore();
    expect(error).toBeInstanceOf(AwishApiError);
    const e = error as InstanceType<typeof AwishApiError>;
    expect(e.kind).toBe("auth");
    expect(e.message).toBe(
      "Awish nekade inloggningen. Kontrollera e-post och lösenord under Datakällor.",
    );
    expect(e.technical).toContain("Signin HTTP 403");
    expect(e.technical).toContain("Cloudflare");
    const saved = describeError(e).text;
    expect(saved).toContain("HTTP 403");
    expect(saved).toContain("Cloudflare");
    expect(saved).not.toMatch(/hemligt|agare@example/);
  });

  it("GraphQL-fel med token i texten: koden och texten sparas, användaren får den fasta texten", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = createAwishWebClient({
      baseUrl: "http://127.0.0.1:1",
      fetch: fakeFetch(
        200,
        JSON.stringify({
          errors: [
            {
              message: "token signature is invalid for agare@example.se",
              extensions: { code: "UNAUTHENTICATED" },
            },
          ],
        }),
      ),
    });
    const e = (await client
      .login({ email: "agare@example.se", password: "x" })
      .catch((err: unknown) => err)) as InstanceType<typeof AwishApiError>;
    spy.mockRestore();
    expect(e.kind).toBe("auth");
    expect(e.message).toMatch(/Kontrollera e-post och lösenord/);
    expect(e.technical).toContain("code=UNAUTHENTICATED");
    expect(e.technical).toContain("token signature is invalid");
    expect(e.technical).not.toContain("agare@example.se");
    expect(describeError(e).text).toContain("signature is invalid");
  });

  it("technicalForLog döljer e-post och långa värden", () => {
    expect(technicalForLog(`a@b.se ${"x".repeat(50)} ok`)).toBe("[e-post] [dolt] ok");
  });
});

describe("provets tillåtna anrop", () => {
  it("gRPC: aldrig Merchant eller skrivningar", () => {
    for (const m of ["Merchant", "ExecuteShipment", "ReplenishProductInventory", "UpdateProduct"]) {
      expect(AWISH_PROBE_METHODS.has(m)).toBe(false);
    }
    expect(AWISH_PROBE_METHODS.has("Machine")).toBe(true);
  });

  it("webbpanelen: bara provets frågor; okända namn avvisas utan anrop", async () => {
    expect(isAwishProbeOperation("DeliveryLogs")).toBe(true);
    expect(isAwishProbeOperation("UpdateProduct")).toBe(false);
    expect(isAwishProbeOperation("Signin")).toBe(false);
    let calls = 0;
    const client = createAwishWebClient({
      baseUrl: "http://127.0.0.1:1",
      fetch: (async () => {
        calls += 1;
        return new Response("{}");
      }) as unknown as typeof fetch,
    });
    await expect(
      client.probeRead!("RepairDailySales" as unknown as "Machine", {}),
    ).rejects.toBeInstanceOf(AwishApiError);
    expect(calls).toBe(0);
  });
});

describe("provets tider och sammanfattningar", () => {
  it("bara före 2026-12-06 och webbdelen högst var 30:e minut", () => {
    expect(probeActive(new Date("2026-12-05T23:59:00Z"))).toBe(true);
    expect(probeActive(new Date("2026-12-06T00:00:00Z"))).toBe(false);
    const now = new Date("2026-12-04T20:00:00Z");
    expect(webProbeDue(now, undefined)).toBe(true);
    expect(webProbeDue(now, "2026-12-04T19:45:00Z")).toBe(false);
    expect(webProbeDue(now, "2026-12-04T19:30:00Z")).toBe(true);
  });

  it("tider med och utan zon", () => {
    expect(parseAwishTime("2026-12-04 21:50:00")).toEqual({
      abs: null,
      naive: Date.parse("2026-12-04T21:50:00Z"),
    });
    expect(parseAwishTime("2026-12-04T14:00:00+08:00")?.abs).toBe(
      Date.parse("2026-12-04T06:00:00Z"),
    );
    expect(parseAwishTime(1_796_000_000)?.abs).toBe(1_796_000_000_000);
    expect(parseAwishTime("x")).toBeNull();
  });

  it("antal rader efter 13:50 UTC med tre tolkningar", () => {
    const s = timeStats([
      { created_at: "2026-12-04 14:00:00" }, // efter som UTC, inte som UTC+1/+8
      { created_at: "2026-12-04 22:00:00" }, // efter i alla tre
      { created_at: "2026-12-04 12:00:00" },
      { updated_at: "2026-12-04T13:00:00Z" },
    ]);
    expect(s.max).toBe("2026-12-04 22:00:00");
    expect(s.newer).toEqual([2, 1, 1]);
  });

  it("rensar hemliga nycklar och långa värden", () => {
    const out = redact({
      app_secret: "s",
      config: { network_sim_iccid: "89", uptime_minutes_today: 5, password: "p" },
      imei: "1",
      note: `Bearer ${"a".repeat(40)}`,
    }) as Record<string, unknown>;
    expect(out).toEqual({ config: { uptime_minutes_today: 5 }, note: "Bearer [dolt]" });
    expect(redactPayload('{"token":"abc","slot":3}')).toBe('{"slot":3}');
    expect(redactPayload("x".repeat(400)).length).toBeLessThanOrEqual(300);
    // JSON som text i ett JSON-värde och hemliga namn med prefix.
    expect(redactPayload('{"payload":"{\\"wifi_password\\":\\"abc\\",\\"slot\\":3}"}')).toBe(
      '{"payload":"{\\"wifi_password [dolt]\\",\\"slot\\":3}"}',
    );
    expect(redact({ sign: "x", key: "k", wifi_ssid: "n", network_rssi: -60 })).toEqual({
      network_rssi: -60,
    });
  });

  it("maskinloggar: metoder efter 13:50 med antal och två exempel per metod", () => {
    const rows = [
      {
        id: 1,
        method: "vend",
        payload: '{"slot":1,"token":"t"}',
        pushed_at: "2026-12-05T01:00:00Z",
      },
      { id: 2, method: "vend", payload: '{"slot":2}', pushed_at: "2026-12-05T02:00:00Z" },
      { id: 3, method: "vend", payload: '{"slot":3}', pushed_at: "2026-12-05T03:00:00Z" },
      { id: 4, method: "heartbeat", payload: "{}", pushed_at: "2026-12-04T10:00:00Z" },
    ];
    const { summary, samples } = summarizeMachineLogs(rows, 4);
    expect(JSON.parse(summary)).toMatchObject({
      total: 4,
      efter: { vend: 3 },
      alla: { vend: 3, heartbeat: 1 },
    });
    const vend = samples.find((s) => s.method === "vend")!;
    expect(vend.r.split(" || ")).toHaveLength(2);
    expect(vend.r).not.toContain('"token"');
  });

  it("leveransloggar: totalt, senaste created_at och några rader", () => {
    const out = JSON.parse(
      summarizeDeliveryLogs(
        [
          {
            created_at: "2026-12-04T15:00:00Z",
            status: "success",
            code: "A1",
            delivery_index: 1,
            trace_id: "54491",
            id: 9,
          },
        ],
        1,
      ),
    ) as Record<string, unknown>;
    expect(out).toMatchObject({ total: 1, max: "2026-12-04T15:00:00Z", nya: [1, 1, 1] });
    expect((out.rader as unknown[])[0]).toEqual({
      status: "success",
      code: "A1",
      delivery_index: 1,
      trace_id: "54491",
      created_at: "2026-12-04T15:00:00Z",
    });
  });
});

describe("provet kastar aldrig", () => {
  it("gRPC: bara tillåtna anrop, ett fel per post", async () => {
    const methods = new Set<string>();
    const api = {
      async probeRaw(method: string, req: Record<string, unknown>) {
        methods.add(method);
        if (method === "Order" && Number(req.id) > 100) {
          throw new AwishApiError("server", "Awish hittade inte posten.", 5);
        }
        if (method === "Machine") {
          return {
            data: { id: req.id, is_online: true, imei: "x", config: { uptime_minutes_today: 7 } },
          };
        }
        return { data: [] };
      },
    };
    const out = await grpcProbe({ api, topOrderId: 100, left: () => 10_000 });
    expect([...methods].every((m) => AWISH_PROBE_METHODS.has(m))).toBe(true);
    const m = out.find((e) => e.q === "Machine 10219")!;
    expect(m.r).toContain('"uptime_minutes_today":7');
    expect(m.r).not.toContain("imei");
    expect(out.find((e) => e.q.startsWith("Order +50"))!.r).toMatch(/^fel server\/5/);
    expect(out.every((e) => e.r.length <= 400)).toBe(true);
  });

  it("webbpanelen: nekad inloggning sparas med Awishs text och brytaren anropas", async () => {
    const failed: unknown[] = [];
    const res = await webProbe({
      open: async () => {
        throw new AwishApiError(
          "auth",
          "Awish nekade inloggningen.",
          null,
          "Signin HTTP 401 locked",
        );
      },
      onSigninFailed: async (e) => {
        failed.push(e);
      },
      now: new Date("2026-12-04T20:00:00Z"),
      left: () => 5_000,
    });
    expect(res.attempted).toBe(true);
    expect(res.entries).toEqual([
      { q: "web Signin", r: expect.stringContaining("HTTP 401 locked") },
    ]);
    expect(failed).toHaveLength(1);
  });

  it("webbpanelen: utan inloggning görs inget", async () => {
    const res = await webProbe({
      open: async () => null,
      now: new Date("2026-12-04T20:00:00Z"),
      left: () => 5_000,
    });
    expect(res.attempted).toBe(false);
  });

  it("webbpanelen: alla frågor med samma klient och vanliga JSON-variabler", async () => {
    const ops: Array<[string, Record<string, unknown>]> = [];
    const client = {
      async probeRead(op: string, vars: Record<string, unknown>) {
        ops.push([op, vars]);
        if (op === "DeliveryLogs") return { deliveryLogs: { total: 0, data: [] } };
        if (op === "MachineLogs") return { machineLogs: { total: 0, data: [] } };
        throw new AwishApiError(
          "auth",
          "Awish-kontot saknar behörighet för den åtgärden.",
          null,
          "code=FORBIDDEN x",
        );
      },
    };
    let opened = 0;
    const res = await webProbe({
      open: async () => {
        opened += 1;
        return client as never;
      },
      now: new Date("2026-12-04T20:00:00Z"),
      left: () => 5_000,
    });
    expect(opened).toBe(1);
    expect(new Set(ops.map((o) => o[0]))).toEqual(
      new Set([
        "DeliveryLogs",
        "MachineLogs",
        "Restocks",
        "OrdersLite",
        "CurrentDailySale",
        "Machine",
      ]),
    );
    const dl = ops.find((o) => o[0] === "DeliveryLogs")![1];
    expect(dl).toEqual({
      input: {
        machine_ids: [10219, 10234, 10235, 10236],
        status: null,
        started_at: "2026-12-04",
        ended_at: "2026-12-05",
        per_page: 50,
        current_page: 1,
      },
    });
    expect(res.entries.find((e) => e.q === "web restocks")!.r).toContain("code=FORBIDDEN");
  });
});
