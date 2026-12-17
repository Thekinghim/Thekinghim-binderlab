import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createRateLimiter } from "@/server/rate-limit";

import {
  authenticateDevice,
  BAD_SIGNATURE_MESSAGE,
  REPLAY_MESSAGE,
  UNCONFIRMED_MESSAGE,
  UNKNOWN_DEVICE_MESSAGE,
  type KioskAuthStore,
  type KioskDeviceRow,
} from "./auth";
import { KioskHttpError } from "./http";
import { clockShiftMs, contiguousSeq } from "./events";
import { createFakeDevice, type FakeDevice } from "./testing/fake-device";

const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const NOW = 1_765_900_000_000;

function deviceRow(fake: FakeDevice, over: Partial<KioskDeviceRow> = {}): KioskDeviceRow {
  return {
    id: DEVICE_ID,
    organizationId: "33333333-3333-4333-8333-333333333333",
    machineId: "44444444-4444-4444-8444-444444444444",
    dataSourceId: "55555555-5555-4555-8555-555555555555",
    sourceMachineId: "66666666-6666-4666-8666-666666666666",
    publicKey: Buffer.from(fake.publicKeyB64, "base64"),
    confirmedAt: new Date(NOW - 60_000),
    revokedAt: null,
    orgArchived: false,
    orgDemo: false,
    machineArchived: false,
    machineCode: "T-01",
    machineName: "Testautomat",
    lastSeq: 0,
    appliedRevision: null,
    ...over,
  };
}

function setup(rowOver: Partial<KioskDeviceRow> | null = {}, clock = () => NOW) {
  const nonces = new Set<string>();
  let row: KioskDeviceRow | null = null;
  const store: KioskAuthStore = {
    loadDevice: async (id) => (row && id === row.id ? row : null),
    consumeNonce: async (d, n) => {
      const k = `${d}:${n}`;
      if (nonces.has(k)) return false;
      nonces.add(k);
      return true;
    },
  };
  const limiter = createRateLimiter({ limit: 1000, windowMs: 60_000 });
  const handler = async (req: Request) => {
    try {
      const body = new Uint8Array(await req.arrayBuffer());
      const requireConfirmed = new URL(req.url).pathname.endsWith("/events");
      const a = await authenticateDevice(
        req,
        body,
        { requireConfirmed },
        {
          store,
          limiter,
          now: () => NOW,
        },
      );
      return Response.json({ device: a.device.id });
    } catch (error) {
      if (error instanceof KioskHttpError) {
        return Response.json({ error: error.message, ...error.extra }, { status: error.status });
      }
      throw error;
    }
  };
  const fake = createFakeDevice({ handler, clock, ip: "198.51.100.7" });
  fake.deviceId = DEVICE_ID;
  if (rowOver !== null) row = deviceRow(fake, rowOver);
  return { fake, nonces };
}

describe("authenticateDevice", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("godtar en riktigt signerad förfrågan", async () => {
    const { fake } = setup();
    const r = await fake.heartbeat();
    expect(r.status).toBe(200);
    expect(r.body.device).toBe(DEVICE_ID);
  });

  it("avvisar en ändrad kropp eller sökväg", async () => {
    const { fake } = setup();
    const body = await fake.request(
      "POST",
      "/api/automat/v1/heartbeat",
      { a: 1 },
      {
        tamper: (r) => {
          r.body = JSON.stringify({ a: 2 });
        },
      },
    );
    expect(body.status).toBe(401);
    expect(body.body.error).toBe(BAD_SIGNATURE_MESSAGE);
    const path = await fake.request(
      "POST",
      "/api/automat/v1/heartbeat",
      {},
      {
        tamper: (r) => {
          r.url = r.url.replace("heartbeat", "events");
        },
      },
    );
    expect(path.status).toBe(401);
  });

  it("avvisar en uppspelad nonce", async () => {
    const { fake } = setup();
    expect(
      (
        await fake.request(
          "POST",
          "/api/automat/v1/heartbeat",
          {},
          { nonce: "samma-nonce-1234567" },
        )
      ).status,
    ).toBe(200);
    const again = await fake.request(
      "POST",
      "/api/automat/v1/heartbeat",
      {},
      { nonce: "samma-nonce-1234567" },
    );
    expect(again.status).toBe(401);
    expect(again.body.error).toBe(REPLAY_MESSAGE);
  });

  it("svarar serverTime vid fel klocka, och enheten rättar sig", async () => {
    const { fake } = setup({}, () => NOW - 3_600_000);
    const first = await fake.heartbeat();
    expect(first.status).toBe(401);
    expect(first.body.serverTime).toBe(NOW);
    expect((await fake.heartbeat()).status).toBe(200);
  });

  it("ger samma svar för okänd, spärrad, demo och arkiverad", async () => {
    const cases: Array<Partial<KioskDeviceRow> | null> = [
      null,
      { revokedAt: new Date(NOW - 1000) },
      { orgDemo: true },
      { orgArchived: true },
      { machineArchived: true },
    ];
    for (const c of cases) {
      const { fake } = setup(c);
      const r = await fake.heartbeat();
      expect(r.status).toBe(401);
      expect(r.body.error).toBe(UNKNOWN_DEVICE_MESSAGE);
    }
  });

  it("släpper en obekräftad enhet till hjärtslaget men inte till händelserna", async () => {
    const { fake } = setup({ confirmedAt: null });
    expect((await fake.heartbeat()).status).toBe(200);
    const ev = await fake.send([fake.event("count", { slot: "A1", quantity: 3 })]);
    expect(ev.status).toBe(403);
    expect(ev.body.error).toBe(UNCONFIRMED_MESSAGE);
  });

  it("kräver rubrikerna", async () => {
    const { fake } = setup();
    const r = await fake.request(
      "POST",
      "/api/automat/v1/heartbeat",
      {},
      {
        tamper: (x) => {
          delete x.headers["x-automat-signature"];
        },
      },
    );
    expect(r.status).toBe(400);
  });
});

describe("händelsernas seq och klocka", () => {
  it("contiguousSeq stannar vid första luckan", () => {
    expect(contiguousSeq(0, [1, 2, 3])).toBe(3);
    expect(contiguousSeq(0, [1, 2, 4])).toBe(2);
    expect(contiguousSeq(5, [3, 4, 6, 7])).toBe(7);
    expect(contiguousSeq(5, [7])).toBe(5);
    expect(contiguousSeq(0, [])).toBe(0);
  });

  it("clockShiftMs flyttar bara över 2 minuter", () => {
    expect(clockShiftMs(NOW, NOW - 60_000)).toBe(0);
    expect(clockShiftMs(NOW, NOW - 600_000)).toBe(600_000);
    expect(clockShiftMs(NOW, NOW + 600_000)).toBe(-600_000);
  });
});
