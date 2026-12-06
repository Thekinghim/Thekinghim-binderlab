/**
 * Ett tillfälligt databasfel (tidsgräns i poolen, bruten anslutning) är inget avvisat
 * inskick: påfyllningen kommer tillbaka som "retry" och ligger kvar i kön. Bara kända fel
 * från databasen (för lite i lagret, stängd månad, behörighet) är "rejected".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const execute = vi.fn();
vi.mock("@/server/access", () => ({
  requireRoleFor: vi.fn(async () => "owner"),
  withUserDbFor: vi.fn(async (_user: unknown, fn: (tx: unknown) => unknown) => fn({ execute })),
}));

const { saveRefillItems } = await import("./field-refills");

const user = { userId: "00000000-0000-4000-8000-000000000001", email: "test@example.com" };
const org = "00000000-0000-4000-8000-000000000002";
const item = {
  clientId: "00000000-0000-4000-8000-000000000003",
  machineId: "00000000-0000-4000-8000-000000000004",
  titleId: "00000000-0000-4000-8000-000000000005",
  quantity: 3,
  fromWarehouse: true,
  occurredAt: "2026-12-06T10:00:00.000Z",
};

beforeEach(() => execute.mockReset());

describe("saveRefillItems: tillfälliga fel försöks igen", () => {
  it("tidsgräns i poolen: retry, inte rejected", async () => {
    execute.mockRejectedValueOnce(new Error("CONNECT_TIMEOUT 127.0.0.1:5432"));
    const out = await saveRefillItems(user, org, [item]);
    expect(out.results).toEqual([
      { clientId: item.clientId, status: "retry", error: expect.any(String) },
    ]);
    expect(out.savedMachineIds).toEqual([]);
  });

  it("statement timeout (57014) och bruten anslutning (08006): retry", async () => {
    for (const code of ["57014", "08006", "40001"]) {
      execute.mockRejectedValueOnce(Object.assign(new Error("tillfälligt"), { code }));
      const out = await saveRefillItems(user, org, [item]);
      expect(out.results[0]?.status, code).toBe("retry");
    }
  });

  it("för lite i vårt lager (22023): rejected med databasens text", async () => {
    execute.mockRejectedValueOnce(
      Object.assign(new Error("x"), { code: "22023", message: "Bara 2 pack i lagret." }),
    );
    const out = await saveRefillItems(user, org, [item]);
    expect(out.results).toEqual([
      { clientId: item.clientId, status: "rejected", error: "Bara 2 pack i lagret." },
    ]);
  });

  it("sparat: saved", async () => {
    execute.mockResolvedValueOnce([{ stock_event_id: "e", duplicate: false }]);
    const out = await saveRefillItems(user, org, [item]);
    expect(out.results).toEqual([{ clientId: item.clientId, status: "saved" }]);
    expect(out.savedMachineIds).toEqual([item.machineId]);
  });
});
