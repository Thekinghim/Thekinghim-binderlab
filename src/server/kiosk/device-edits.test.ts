import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { clockUntrusted, deviceEditTime, faultPayload, rolloutStep, serverChangedSince } =
  await import("./device-edits");
const { mayOverwrite, KIOSK_APK_BUCKET, KIOSK_UPLOADS_BUCKET } = await import("./private-files");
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
    // En 401 utan egen code får inte se ut som fel nyckel.
    expect(defaultErrorCode(401)).toBe("invalid");
  });

  it("en APK skrivs aldrig över; automatens uppladdningar får skrivas om", () => {
    expect(mayOverwrite(KIOSK_APK_BUCKET)).toBe(false);
    expect(mayOverwrite(KIOSK_UPLOADS_BUCKET)).toBe(true);
  });
});

describe("ändrat på automaten: tid och publicerat (B.5)", () => {
  it("tiden är aldrig senare än mottagningen", () => {
    const occurredAt = new Date("2026-12-17T12:00:00Z");
    expect(deviceEditTime({ occurredAt }).toISOString()).toBe(occurredAt.toISOString());
    expect(
      deviceEditTime({ occurredAt, receivedAt: new Date("2026-12-17T11:00:00Z") }).toISOString(),
    ).toBe("2026-12-17T11:00:00.000Z");
    expect(
      deviceEditTime({ occurredAt, receivedAt: new Date("2026-12-17T13:00:00Z") }).toISOString(),
    ).toBe(occurredAt.toISOString());
  });

  it("clockTrusted:false vinner aldrig", () => {
    expect(clockUntrusted({ clockTrusted: false })).toBe(true);
    expect(clockUntrusted({ clockTrusted: true })).toBe(false);
    expect(clockUntrusted({})).toBe(false);
  });

  it("Binderlab vinner bara när en senare publicering bytte värdet", () => {
    const pub = (latest: number | null, base: number | null, publishedAfter = false) => ({
      latest: latest === null ? null : { priceOre: latest },
      base: base === null ? null : { priceOre: base },
      publishedAfter,
    });
    // Inget publicerat efter automatens version.
    expect(serverChangedSince(null, "priceOre", 7500)).toBe(false);
    // Publicerat 6000, basen hade 8900: Binderlab bytte priset.
    expect(serverChangedSince(pub(6000, 8900), "priceOre", 7500)).toBe(true);
    // Publiceringen rörde inte priset: automatens ändring står kvar på automaten.
    expect(serverChangedSince(pub(8900, 8900), "priceOre", 7500)).toBe(false);
    // Samma värde som automaten: ingen konflikt.
    expect(serverChangedSince(pub(7500, 8900), "priceOre", 7500)).toBe(false);
    // Basen okänd: publicerat efter ändringen räknas som Binderlabs.
    expect(serverChangedSince(pub(6000, null, true), "priceOre", 7500)).toBe(true);
    expect(serverChangedSince(pub(6000, null, false), "priceOre", 7500)).toBe(false);
    // Facket finns inte i versionen.
    expect(serverChangedSince(pub(null, 8900), "priceOre", 7500)).toBe(false);
  });
});
