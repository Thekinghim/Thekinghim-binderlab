/**
 * Testmaskin (machines.is_test): larmar aldrig, står aldrig i Kräver åtgärd eller Fyll på,
 * räknas inte som i drift och har ingen vinst eller förlorad vinst. Rena funktioner.
 */

import { describe, expect, it } from "vitest";

import { healthAlerts } from "@/analytics/alerts/rules";
import { fleetStatusLabel, FLEET_STATUS_TONE } from "@/analytics/fleet-status";
import { activeMachinesOn } from "@/analytics/goals/goals";
import { machineHealth } from "@/analytics/health";
import { hemActions } from "@/analytics/home-v2";
import { machineDays } from "@/analytics/home-v2/kpi";
import { isMachineActive, isTestMachineShown } from "@/analytics/todos/common";
import { lifecycleOf, statusOf } from "@/app/(app)/automater/_lib/model";
import type { IsoDate } from "@/domain";

import { buildFleetState, type FleetInput } from "./fleet-model";

const today = "2026-11-21" as IsoDate;
const now = new Date("2026-11-21T10:00:00Z");

const store = {
  id: "s1",
  name: "Testbutiken",
  city: "Påhittstad",
  address: null,
  phone: "000-000 00",
  contactName: "Kim Exempel",
  location: null,
  power: null,
};

const input: FleetInput = {
  today,
  now,
  timeZone: "Europe/Stockholm",
  machines: [
    { id: "m1", code: "XT-001", name: "Vanlig", storeId: "s1", activeFrom: null, activeTo: null },
    {
      id: "t1",
      code: "XT-900",
      name: "Pillmaskinen",
      storeId: "s1",
      activeFrom: null,
      activeTo: null,
      isTest: true,
    },
    {
      id: "t2",
      code: "XT-901",
      name: "Gammal test",
      storeId: null,
      activeFrom: null,
      activeTo: "2026-01-01" as IsoDate,
      isTest: true,
    },
  ],
  stores: new Map([["s1", store]]),
  // Testmaskinen är offline och tom: det får aldrig bli ett larm eller en åtgärd.
  health: new Map([["t1", { status: "offline", since: "2026-11-20T08:00:00Z" }]]),
  power: new Map(),
  fills: new Map([
    ["m1", [{ title_id: "a", units: 8, capacity: 10, channels: 1, empty: 0 }]],
    ["t1", [{ title_id: "a", units: 0, capacity: 10, channels: 1, empty: 1 }]],
  ]),
  stock: [],
  sales: [],
  lastRefill: new Map(),
  startklar: new Set(["t1"]),
  economy: {
    rows: new Map([
      ["m1", { profitPerDayOre: 30_000, vsMedianOre: 0, verdict: "ok", unitsPerDayTenths: 10 }],
      ["t1", { profitPerDayOre: 61_000, vsMedianOre: 0, verdict: "weak", unitsPerDayTenths: 10 }],
    ]),
    medianProfitPerDayOre: 30_000,
  },
};

describe("Testmaskin: i drift", () => {
  it("är aldrig i drift, men syns i listan tills den avvecklas", () => {
    const m = { id: "t", name: "T", activeFrom: null, activeTo: null, isTest: true };
    expect(isMachineActive(m, today)).toBe(false);
    expect(isTestMachineShown(m, today)).toBe(true);
    expect(isTestMachineShown({ ...m, activeTo: "2026-01-01" as IsoDate }, today)).toBe(false);
    expect(isTestMachineShown({ ...m, archived: true }, today)).toBe(false);
    expect(isTestMachineShown({ ...m, isTest: false }, today)).toBe(false);
    expect(isMachineActive({ ...m, isTest: false }, today)).toBe(true);
  });

  it("räknas inte i automatdagar (nyckeltalen) eller målet Automater i drift", () => {
    const machines = [
      { id: "m1", name: "A", activeFrom: null, activeTo: null },
      { id: "t1", name: "T", activeFrom: null, activeTo: null, isTest: true },
    ];
    expect(machineDays(machines, { start: today, end: today })).toBe(1);
    const placements = [
      { machineId: "m1", storeId: "s1", from: "2026-01-01" as IsoDate, to: null },
      { machineId: "t1", storeId: "s1", from: "2026-01-01" as IsoDate, to: null },
    ];
    expect(activeMachinesOn(placements, today)).toEqual(["m1", "t1"]);
    expect(activeMachinesOn(placements, today, { exclude: new Set(["t1"]) })).toEqual(["m1"]);
  });
});

describe("Testmaskin: flottans läge", () => {
  const state = buildFleetState(input);

  it("står inte bland automaterna, i räknarna eller i Kräver åtgärd", () => {
    expect(state.machines.map((m) => m.id)).toEqual(["m1"]);
    expect(Object.values(state.counts).reduce((a, b) => a + b, 0)).toBe(1);
    expect(state.counts.offline).toBe(0);
    const actions = hemActions({ machines: state.machines, economy: true });
    expect(actions.rows.map((r) => r.machineId)).not.toContain("t1");
    expect(JSON.stringify(actions)).not.toMatch(/XT-900|Pillmaskinen/);
  });

  it("listas för sig med den grå etiketten Testmaskin och utan belopp", () => {
    expect(state.testMachines?.map((m) => m.id)).toEqual(["t1"]);
    const t = state.testMachines![0]!;
    expect(t.status).toBe("test");
    expect(t.statusLabel).toBe("Testmaskin");
    expect(t.tone).toBe("neutral");
    expect(t.economy).toBeNull();
    expect(t.offlineSince).toBeNull();
    expect(fleetStatusLabel("test")).toBe("Testmaskin");
    expect(FLEET_STATUS_TONE.test).toBe("neutral");
  });
});

describe("Testmaskin: Ström av nu", () => {
  it("räknas inte under Ström av nu, även när butikens ström är av", () => {
    // 11:00 i Stockholm: strömmen är av 10:30–12:00 för båda automaterna.
    const off = { off: "10:30", on: "12:00", timeZone: "Europe/Stockholm" };
    const s = buildFleetState({
      ...input,
      power: new Map([
        ["m1", off],
        ["t1", off],
      ]),
    });
    expect(s.machines.find((m) => m.id === "m1")?.powerOffNow).toBe(true);
    expect(s.testMachines?.find((m) => m.id === "t1")?.powerOffNow).toBe(false);
  });
});

describe("Testmaskin: larm", () => {
  it("en tyst testmaskin larmar inte (hälsan säger Inte i drift)", () => {
    const orders = [
      {
        id: "o1",
        externalId: "x1",
        machineId: "t1",
        titleId: "a",
        businessDate: "2026-11-01" as IsoDate,
        orderedAt: "2026-11-01T10:00:00Z",
        amountOre: 4_900,
      },
    ];
    const health = machineHealth(
      {
        orders,
        machines: [{ id: "t1", name: "T", activeFrom: null, activeTo: null, isTest: true }],
        signals: [
          {
            id: "s1",
            machineId: "t1",
            source: "awish_grpc",
            kind: "offline",
            at: "2026-11-20T08:00:00Z",
          },
        ],
      },
      now,
    );
    expect(health.map((h) => h.status)).toEqual(["inactive"]);
    expect(healthAlerts(health)).toEqual([]);
  });
});

describe("Testmaskin: Automater (lista och sida)", () => {
  it("livscykeln test och den grå statusen, utan åtgärd", () => {
    const m = { activeFrom: null, activeTo: null, archived: false, isTest: true };
    expect(lifecycleOf(m, today)).toBe("test");
    expect(lifecycleOf({ ...m, activeTo: "2026-01-01" as IsoDate }, today)).toBe("decommissioned");
    const s = statusOf({
      lifecycle: "test",
      activeFrom: null,
      activeTo: null,
      today,
      health: undefined,
      refill: [],
    });
    expect(s).toMatchObject({ status: "neutral", label: "Testmaskin", flagged: false });
    expect(s.health).toBeNull();
  });
});
