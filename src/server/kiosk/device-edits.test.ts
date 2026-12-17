import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { faultPayload, rolloutStep } = await import("./device-edits");
const { EVENT_KINDS } = await import("./events");
const { defaultErrorCode } = await import("./http");

describe("rolloutStep", () => {
  it("bytet går bara framåt", () => {
    expect(rolloutStep("approved", "downloaded")).toBe(true);
    expect(rolloutStep("downloaded", "installing")).toBe(true);
    expect(rolloutStep("installing", "installed")).toBe(true);
    expect(rolloutStep("installed", "downloaded")).toBe(false);
    expect(rolloutStep("installed", "installed")).toBe(false);
    expect(rolloutStep("failed", "installed")).toBe(false);
  });

  it("ett avslut efter Avbryt sparas ändå", () => {
    expect(rolloutStep("cancelled", "installed")).toBe(true);
    expect(rolloutStep("cancelled", "downloaded")).toBe(false);
  });
});

describe("fault (B.6)", () => {
  it("läser ett strukturerat fel och tål okända fält", () => {
    expect(
      faultPayload.parse({
        code: "MOTOR_TIMEOUT",
        severity: "error",
        active: true,
        slot: "A1",
        latch: "vend",
        message: "Motorn svarar inte.",
      }),
    ).toMatchObject({ code: "MOTOR_TIMEOUT", slot: "A1", latch: "vend" });
    expect(
      faultPayload.parse({ code: "DOOR_OPEN", severity: "loud", active: "ja", slot: "zz" }),
    ).toMatchObject({
      severity: "error",
      active: true,
      slot: null,
    });
    expect(faultPayload.safeParse({ message: "fritext utan kod" }).success).toBe(false);
  });
});

describe("händelsetyperna och felkoderna", () => {
  it("de nya typerna finns (features events.*)", () => {
    expect(EVENT_KINDS).toEqual(
      expect.arrayContaining([
        "price_changed",
        "product_changed",
        "ota_downloaded",
        "ota_installing",
        "ota_installed",
        "ota_rolled_back",
        "ota_failed",
      ]),
    );
  });

  it("felkoderna per status (B.9)", () => {
    expect(defaultErrorCode(413)).toBe("too_large");
    expect(defaultErrorCode(429)).toBe("rate_limited");
    expect(defaultErrorCode(409)).toBe("conflict");
    expect(defaultErrorCode(500)).toBe("server_error");
    expect(defaultErrorCode(503)).toBe("disabled");
  });
});
