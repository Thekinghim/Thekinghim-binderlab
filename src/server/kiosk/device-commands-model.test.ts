import { describe, expect, it } from "vitest";

import {
  boundedResult,
  commandArgs,
  commandResultsSchema,
  COMMAND_EXPIRY_MS,
  createDeviceCommandInput,
  transition,
} from "./device-commands-model";

const machineId = "11111111-1111-4111-8111-111111111111";

describe("createDeviceCommandInput", () => {
  it("omstart och test kräver ett ja; test kräver ett fack", () => {
    const base = { machineId, idempotencyKey: "nyckel-123" };
    expect(
      createDeviceCommandInput.safeParse({ ...base, command: { kind: "reboot" } }).success,
    ).toBe(false);
    expect(
      createDeviceCommandInput.safeParse({ ...base, command: { kind: "reboot", confirmed: true } })
        .success,
    ).toBe(true);
    expect(
      createDeviceCommandInput.safeParse({
        ...base,
        command: { kind: "test_vend", confirmed: true },
      }).success,
    ).toBe(false);
    expect(
      createDeviceCommandInput.safeParse({
        ...base,
        command: { kind: "test_vend", slot: "A1", confirmed: true },
      }).success,
    ).toBe(true);
    expect(
      createDeviceCommandInput.safeParse({ ...base, command: { kind: "dispense" } }).success,
    ).toBe(false);
  });

  it("loggarna gäller 24 timmar bakåt om inget annat anges", () => {
    const p = createDeviceCommandInput.parse({
      machineId,
      idempotencyKey: "nyckel-123",
      command: { kind: "upload_logs" },
    });
    expect(commandArgs(p.command, { now: 10 * 3_600_000 * 24, vendLatch: null })).toEqual({
      sinceMs: 9 * 3_600_000 * 24,
    });
  });
});

describe("commandArgs", () => {
  it("återuppta skickar felet som släpps (automaten jämför)", () => {
    expect(
      commandArgs({ kind: "resume_after_fault" }, { now: 0, vendLatch: "MOTOR_TIMEOUT" }),
    ).toEqual({
      expectedFault: "MOTOR_TIMEOUT",
    });
    expect(commandArgs({ kind: "resume_after_fault" }, { now: 0, vendLatch: null })).toEqual({});
    expect(
      commandArgs({ kind: "test_vend", slot: "B2", confirmed: true }, { now: 0, vendLatch: null }),
    ).toEqual({ slot: "B2" });
  });

  it("utgångstiderna enligt kontraktet", () => {
    expect(COMMAND_EXPIRY_MS.sync_now).toBe(10 * 60_000);
    expect(COMMAND_EXPIRY_MS.screenshot).toBe(15 * 60_000);
    expect(COMMAND_EXPIRY_MS.upload_logs).toBe(60 * 60_000);
    expect(COMMAND_EXPIRY_MS.reboot).toBe(2 * 60 * 60_000);
  });
});

describe("transition", () => {
  it("bara framåt", () => {
    expect(transition("queued", "running")).toEqual({ kind: "apply", status: "running" });
    expect(transition("delivered", "deferred")).toEqual({ kind: "apply", status: "deferred" });
    expect(transition("running", "deferred")).toEqual({ kind: "noop" });
    expect(transition("running", "succeeded")).toEqual({ kind: "apply", status: "succeeded" });
  });

  it("avslutat är slutgiltigt; samma svar igen gör ingenting", () => {
    expect(transition("succeeded", "succeeded")).toEqual({ kind: "noop" });
    expect(transition("succeeded", "failed")).toEqual({ kind: "conflict" });
    expect(transition("failed", "running")).toEqual({ kind: "noop" });
  });

  it("ett avslut efter utgång eller avbryt sparas (automaten gjorde något)", () => {
    expect(transition("expired", "succeeded")).toEqual({ kind: "apply", status: "succeeded" });
    expect(transition("cancelled", "failed")).toEqual({ kind: "apply", status: "failed" });
    expect(transition("cancelled", "running")).toEqual({ kind: "noop" });
  });
});

describe("svaren", () => {
  it("högst 50 svar, orsaken som [a-z_]", () => {
    const id = "22222222-2222-4222-8222-222222222222";
    expect(
      commandResultsSchema.safeParse({
        results: [{ id, status: "failed", reasonCode: "Bad Code" }],
      }).success,
    ).toBe(false);
    expect(
      commandResultsSchema.safeParse({
        results: Array.from({ length: 51 }, () => ({ id, status: "running" })),
      }).success,
    ).toBe(false);
    expect(commandResultsSchema.safeParse({ results: [{ id, status: "expired" }] }).success).toBe(
      false,
    );
  });

  it("ett för stort resultat sparas förkortat", () => {
    expect(boundedResult({ a: 1 })).toEqual({ a: 1 });
    expect(boundedResult({ big: "x".repeat(40_000) })).toMatchObject({ truncated: true });
  });
});
