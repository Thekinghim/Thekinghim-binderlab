import { describe, expect, it } from "vitest";

import {
  healthOf,
  heartbeatSchema,
  SERVER_FEATURES,
  UPDATE_WINDOW,
  updateWindowFor,
} from "./heartbeat-model";

const old = {
  appVersion: "1.0.0",
  mode: "REAL",
  latch: { vend: null, payment: null },
  lastFault: null,
  outboxLen: 0,
  lastSeq: 4,
  appliedRevision: 2,
  uptimeS: 60,
};

describe("heartbeatSchema", () => {
  it("ett livstecken från en äldre app (utan de nya fälten) godtas och ger ingen hälsa", () => {
    const p = heartbeatSchema.parse(old);
    expect(p.versionCode).toBeUndefined();
    expect(healthOf(p)).toBeNull();
  });

  it("de nya fälten sparas; ett ogiltigt värde blir null i stället för 400", () => {
    const p = heartbeatSchema.parse({
      ...old,
      versionCode: 12,
      versionName: "0.3.0",
      temperatureC: 6.5,
      screen: "okänd-skärm",
      wifiRssi: 12,
      otaState: {
        state: "waiting_window",
        releaseId: "33333333-3333-4333-8333-333333333333",
        versionCode: 13,
      },
      capabilities: ["sync_now", "ota"],
    });
    expect(p.versionCode).toBe(12);
    expect(p.screen).toBeNull();
    expect(p.wifiRssi).toBeNull();
    expect(healthOf(p)).toMatchObject({
      temperatureC: 6.5,
      screen: null,
      otaState: { state: "waiting_window", versionCode: 13 },
      capabilities: ["sync_now", "ota"],
      uptimeS: 60,
    });
  });

  it("de gamla fälten är fortfarande strikta", () => {
    expect(heartbeatSchema.safeParse({ ...old, mode: "TEST" }).success).toBe(false);
  });
});

describe("svaret", () => {
  it("nattfönstret är 03–05 svensk tid", () => {
    expect(UPDATE_WINDOW).toEqual({ from: "03:00", to: "05:00", tz: "Europe/Stockholm" });
    expect(updateWindowFor(false)).toBe(UPDATE_WINDOW);
    expect(updateWindowFor(true)).toEqual({ from: "00:00", to: "23:59", tz: "Europe/Stockholm" });
  });

  it("listar funktionerna i kontraktet", () => {
    expect([...SERVER_FEATURES].sort()).toEqual(
      [
        "commands.v1",
        "errors.code",
        "events.ota",
        "events.price_changed",
        "media.sha256",
        "ping.v1",
        "release.v1",
      ].sort(),
    );
  });
});
