/**
 * Beskedet efter Klar i Fyll på: det gäller automaterna som just fylldes på. En annan automat
 * som väntade sedan förut och försöktes igen i samma körning ändrar inte beskedet, men står
 * kvar bland de som inte gick fram.
 */
import { describe, expect, it } from "vitest";

import { MANUAL_MESSAGE, refillAwishStatus, staffAwishOf, summariseAwishPush } from "./push-status";
import type { MachinePushResult, WebPushResult } from "./web-service";

const machine = (
  machineId: string,
  status: MachinePushResult["status"],
  slotsUpdated = 0,
): MachinePushResult => ({
  machineId,
  machineCode: machineId,
  status,
  slotsUpdated,
  titlesWithoutSlot: [],
  ...(status === "error" ? { error: "Awish svarar inte" } : {}),
});
const done = (...machines: MachinePushResult[]): WebPushResult => ({ status: "done", machines });

describe("summariseAwishPush", () => {
  it("push avstängd: inget besked", () => {
    expect(summariseAwishPush({ status: "off", reason: "disabled", machines: [] })).toBeUndefined();
  });

  it("den påfyllda automaten gick fram, en annan väntar fortfarande: 'skickat', inte 'gick inte'", () => {
    const out = summariseAwishPush(done(machine("a", "pushed", 2), machine("b", "error")), ["a"]);
    expect(out).toMatchObject({ state: "sent", kind: "sent", slots: 2 });
    expect(out?.message).toBe("Sparat och skickat till Awish (2 fack).");
    // Raden på den andra automaten ligger kvar.
    expect(out?.failedMachineIds).toEqual(["b"]);
  });

  it("ett fel som redan slutar med punkt ger ingen dubbel punkt", () => {
    const failed = {
      ...machine("a", "error"),
      error: "Awish svarar inte just nu. Försök igen om en stund.",
    };
    const out = summariseAwishPush(done(failed), ["a"]);
    expect(out?.message).toBe(
      "Sparat i Binderlab. Till Awish gick det inte: Awish svarar inte just nu. Försök igen om en stund. Appen försöker igen själv.",
    );
  });

  it("den påfyllda automaten gick inte fram: felet, och alla som väntar", () => {
    const out = summariseAwishPush(done(machine("a", "error"), machine("b", "error")), ["a"]);
    expect(out).toMatchObject({ state: "partial", kind: "partial" });
    expect(out?.message).toContain("Till Awish gick det inte: Awish svarar inte.");
    expect(out?.message).toContain("Appen försöker igen själv.");
    expect(out?.failedMachineIds).toEqual(["a", "b"]);
  });

  it("fack från en automat som väntade räknas inte in i den påfylldas antal", () => {
    const out = summariseAwishPush(done(machine("a", "nothing"), machine("b", "pushed", 3)), ["a"]);
    expect(out).toMatchObject({ state: "sent", kind: "alreadyRight" });
    expect(out?.failedMachineIds).toBeUndefined();
  });

  it("utan urval gäller beskedet alla automater i körningen (Försök igen)", () => {
    const out = summariseAwishPush(done(machine("a", "pushed", 1), machine("b", "error")));
    expect(out).toMatchObject({ state: "partial", failedMachineIds: ["b"] });
  });

  it("Awish tog inte emot allt: beskedet säger vad, inte 'Sparat och skickat'", () => {
    const partly: MachinePushResult = {
      ...machine("a", "pushed", 1),
      machineCode: "BL-002",
      notSent: [{ titleName: "Mystery pack", left: 4, reason: "capacity" }],
    };
    const out = summariseAwishPush(done(partly), ["a"]);
    expect(out).toMatchObject({ state: "partial", kind: "notSent" });
    expect(out?.message).toBe(
      "Sparat i Binderlab. 1 fack skickades till Awish. Awish tog inte emot allt: 4 Mystery pack fick inte plats i BL-002. Räkna om facket här, så skickar appen rätt antal.",
    );
    // Automaten väntar: raden på den ligger kvar i Fyll på, med vad som inte gick.
    expect(out?.failedMachineIds).toEqual(["a"]);
    expect(out?.notSent?.[0]).toMatchObject({ machineId: "a", machine: "BL-002" });
  });

  it("mystery-facket var inte tomt: inget skickades, och det sägs (förr: 'Awish hade redan rätt antal')", () => {
    const held: MachinePushResult = {
      ...machine("a", "nothing"),
      machineCode: "BL-002",
      notSent: [{ titleName: "Mystery pack", left: 14, reason: "mystery_not_empty" }],
    };
    expect(summariseAwishPush(done(held), ["a"])?.message).toBe(
      "Sparat i Binderlab. Awish tog inte emot allt: 14 Mystery pack skickades inte till BL-002: mystery-facket är inte tomt. Räkna om facket här, så skickar appen rätt antal.",
    );
  });

  it("automaterna där Awish fick nya antal (för påminnelsen om omstart)", () => {
    const partial = {
      ...machine("a", "pushed", 2),
      notSent: [{ titleName: "Testtitel", left: 1, reason: "capacity" as const }],
    };
    const out = summariseAwishPush(done(partial, machine("b", "pushed", 1)), ["a"]);
    expect(out).toMatchObject({ kind: "notSent", failedMachineIds: ["a"] });
    expect(out?.updatedMachineIds).toEqual(["a"]);
    const all = summariseAwishPush(done(machine("a", "nothing"), machine("b", "pushed", 3)));
    expect(all?.updatedMachineIds).toEqual(["b"]);
    expect(
      summariseAwishPush(done(machine("a", "nothing")), ["a"])?.updatedMachineIds,
    ).toBeUndefined();
  });
});

describe("refillAwishStatus: Awish uppdateras inte automatiskt (manual)", () => {
  it("automaten är inte kopplad i Awish: manual, inte 'skickas automatiskt'", () => {
    const s = refillAwishStatus(done(machine("m1", "no_awish_machine")), ["m1"]);
    expect(s).toMatchObject({ state: "manual", kind: "manual", manualMachineIds: ["m1"] });
    expect(s?.message).toBe(MANUAL_MESSAGE);
  });

  it("sändningen är avstängd eller saknar inloggning: manual", () => {
    for (const reason of ["disabled", "no_credentials"] as const) {
      expect(refillAwishStatus({ status: "off", reason, machines: [] }, ["m1"])).toMatchObject({
        state: "manual",
        manualMachineIds: ["m1"],
      });
    }
  });

  it("ingen Awish alls i organisationen: inget besked", () => {
    expect(
      refillAwishStatus({ status: "off", reason: "no_source", machines: [] }, ["m1"]),
    ).toBeUndefined();
  });

  it("skickat: samma besked som förut", () => {
    expect(refillAwishStatus(done(machine("m1", "pushed", 2)), ["m1"])).toMatchObject({
      state: "sent",
      kind: "sent",
      slots: 2,
    });
  });
});

describe("staffAwishOf: personalen får inte höra 'skickas automatiskt' i onödan", () => {
  it("inte kopplad eller avstängd: manual", () => {
    expect(staffAwishOf(refillAwishStatus(done(machine("m1", "no_awish_machine")), ["m1"]))).toBe(
      "manual",
    );
    expect(
      staffAwishOf(refillAwishStatus({ status: "off", reason: "disabled", machines: [] }, ["m1"])),
    ).toBe("manual");
  });

  it("skickat, fel och ingen Awish", () => {
    expect(staffAwishOf(refillAwishStatus(done(machine("m1", "pushed", 1)), ["m1"]))).toBe(
      "pushed",
    );
    expect(staffAwishOf(refillAwishStatus(done(machine("m1", "error")), ["m1"]))).toBe("pending");
    expect(staffAwishOf(undefined)).toBe("off");
  });
});
